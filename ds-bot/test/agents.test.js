import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { CATALOG_PACK_TOOLS, GROUP_ONLY_TOOLS, TEAM_TOOLS } from '../src/host/constants.js'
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
  rt = createRuntime(ctx, { home, ...config })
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

test('creating from a Bot adds a fresh DSH Agent session with its own saved instructions', async (t) => {
  const team = structuredClone(TEAM)
  Object.assign(team.bots.m1, { instructions: 'Follow the project style.', model: 'test/model', effort: 'high', permission: 'workspace-write' })
  const { call, stop, created, ctx, home } = start(team)
  t.after(stop)
  const restored = []
  ctx.workspaceRegistry.unarchiveSession = async (id) => { restored.push(id) }
  ctx.sessionController.fork = () => assert.fail('creating from a Bot must never fork its chat')
  await call('state', {})
  const configuredModels = []
  const configuredPermissions = []
  rt.desiredModel = async bot => bot.model
  rt.desiredEffort = async bot => bot.effort
  rt.selectSessionModel = async (id, model) => { configuredModels.push([id, model]) }
  rt.applyPermission = async (bot, id) => { configuredPermissions.push([id, bot.permission]) }
  const session = (await call('agent-session-from-bot', { botId: 'm1' })).value
  const view = (await call('state', {})).value
  const [agent] = view.agents
  assert.equal(created.length, 1)
  assert.equal(created[0].workspaceId, view.workspaceId)
  assert.deepEqual(configuredModels, [[session.sessionId, { provider: 'test', model: 'model', reasoningEffort: 'high' }]])
  assert.deepEqual(configuredPermissions, [[session.sessionId, 'workspace-write']])
  assert.deepEqual(agent.sessions, [session.sessionId])
  assert.deepEqual(agent.sourceNames, { [session.sessionId]: 'Chief' })
  assert.equal(agent.sources, undefined)
  assert.equal(view.bots[0].sessionId, 'm1')
  assert.equal(rt.isBotSession(session.sessionId), false)
  const context = { agent: { id: session.sessionId } }
  assert.equal(ctx.sections.get('bot-team-rules').text(context), '')
  assert.match(ctx.sections.get('bot-identity').text(context), /Follow the project style/)
  assert.match(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    .agents[agent.id].sources[session.sessionId].instructions, /Follow the project style/)
  assert.equal((await call('agent-archive', { agentId: agent.id, sessionId: session.sessionId })).ok, true)
  const archived = (await call('state', {})).value.agents[0]
  assert.deepEqual(archived.sessions, [])
  assert.equal(archived.archived[session.sessionId], '')
  assert.equal((await call('agent-restore', { agentId: agent.id, sessionId: session.sessionId })).ok, true)
  assert.deepEqual(restored, [session.sessionId])
  assert.deepEqual((await call('state', {})).value.agents[0].sessions, [session.sessionId])
})

test('creating from a Bot can select a native engine without copying its chat', async (t) => {
  const team = structuredClone(TEAM)
  Object.assign(team.bots.m1, { instructions: 'Follow the project style.', model: 'local-codex-cli/gpt-5.1-codex', effort: 'high' })
  const { call, stop, created, ctx } = start(team)
  t.after(stop)
  await call('state', {})
  const codex = 'local-codex-cli'
  const claude = 'local-claude-code'
  const profile = 'local-codex-cli@work'
  const custom = 'local-acp-demo'
  const other = 'local-gemini-cli'
  const engineName = rt.engineNameOf
  rt.engineNameOf = ref => ({ [`${profile}/default`]: 'Codex CLI (Work)', [`${custom}/default`]: 'Custom ACP' })[ref] ?? engineName(ref)
  rt.isLocalAgentAvailable = engine => engine === codex
  ctx.sessionController.fork = () => assert.fail('creating from a Bot must never fork its chat')
  const configuredModels = []
  rt.desiredModel = async bot => bot.model
  rt.desiredEffort = async bot => bot.effort
  rt.selectSessionModel = async (id, model) => { configuredModels.push([id, model]) }

  const create = (engine) => call('agent-session-from-bot', { botId: 'm1', engine })
  assert.equal((await create('invalid')).error.message, 'Unknown session engine')
  assert.match((await create(claude)).error.message, /Claude Code is not available/)
  assert.equal(created.length, 0)
  const codexId = (await create(codex)).value.sessionId
  rt.isLocalAgentAvailable = () => true
  const claudeId = (await create(claude)).value.sessionId
  const dshId = (await create('dsh')).value.sessionId
  const profileId = (await create(profile)).value.sessionId
  const customId = (await create(custom)).value.sessionId
  const otherId = (await create(other)).value.sessionId
  assert.deepEqual(configuredModels, [
    [codexId, { provider: codex, model: 'gpt-5.1-codex', reasoningEffort: 'high' }],
    [claudeId, { provider: claude, model: 'default' }],
    [profileId, { provider: profile, model: 'default' }],
    [customId, { provider: custom, model: 'default' }],
    [otherId, { provider: other, model: 'default' }],
  ])
  for (const [id, engine] of [[codexId, codex], [claudeId, claude], [dshId, undefined], [profileId, profile], [customId, custom], [otherId, other]]) {
    assert.equal(rt.agentSessionSource(id).localEngine, engine)
    assert.match(ctx.sections.get('bot-identity').text({ agent: { id } }), /Follow the project style/)
    assert.equal(rt.isBotSession(id), false)
  }
  assert.equal(created.length, 6)
  assert.equal(rt.botOf('m1').model, 'local-codex-cli/gpt-5.1-codex')
  const groups = (await call('state', {})).value.agents
  assert.deepEqual(groups.map(group => [group.name, group.engine, group.sessions]), [
    ['Codex CLI', codex, [codexId]],
    ['Claude Code', claude, [claudeId]],
    ['DSH Agent', undefined, [dshId]],
    ['Codex CLI (Work)', profile, [profileId]],
    ['Custom ACP', custom, [customId]],
    ['Gemini CLI', other, [otherId]],
  ])
  const { value: blank } = await call('agent-session', { agentId: groups[0].id })
  assert.deepEqual(configuredModels.at(-1), [blank.sessionId, { provider: codex, model: 'default' }])
  assert.equal(rt.agentSessionEngine(blank.sessionId), codex)
  assert.equal(rt.agentSessionSource(blank.sessionId), undefined)
  assert.deepEqual(rt.agentOf(blank.sessionId).sessions, [codexId, blank.sessionId])
})

test('new sessions copy the chosen same-group model, effort and permission without opening its history', async (t) => {
  const team = structuredClone(TEAM)
  const engine = 'local-codex-cli'
  team.agents = {
    codex: { id: 'codex', engine, name: 'Codex CLI', sessions: ['chosen', 'latest'], createdAt: 1 },
    dsh: { id: 'dsh', name: 'DSH Agent', sessions: ['other'], createdAt: 2 },
  }
  const { call, stop, ctx, created } = start(team)
  t.after(stop)
  await call('state', {})
  rt.isLocalAgentAvailable = () => true
  const reads = []
  rt.observeSession = async (id, read) => {
    reads.push(id)
    return read({ projections: { values: {
      modelSelection: { next: { provider: engine, model: id, reasoningEffort: 'high' } },
      permissions: { currentValue: 'workspace-write' },
    } } })
  }
  ctx.sessionController.fork = () => assert.fail('a new session must not fork its source')
  const models = []
  const permissions = []
  rt.selectSessionModel = async (id, model) => { models.push([id, model]) }
  rt.applyPermission = async ({ permission }, id) => { permissions.push([id, permission]) }

  const chosen = (await call('agent-session', { agentId: 'codex', sourceSessionId: 'chosen' })).value.sessionId
  const fallback = (await call('agent-session', { agentId: 'codex', sourceSessionId: 'other' })).value.sessionId
  assert.deepEqual(reads, ['chosen', chosen])
  assert.deepEqual(models, [
    [chosen, { provider: engine, model: 'chosen', reasoningEffort: 'high' }],
    [fallback, { provider: engine, model: chosen, reasoningEffort: 'high' }],
  ])
  assert.deepEqual(permissions, [[chosen, 'workspace-write'], [fallback, 'workspace-write']])
  assert.equal(created.length, 2)
  assert.equal(rt.agentSessionSource(chosen), undefined)

  const explicit = await call('agent-session', { agentId: 'dsh', sourceSessionId: 'other', agentPreset: 'custom' })
  assert.equal(explicit.ok, true)
  assert.equal(created.at(-1).agentPreset, 'custom')
  assert.deepEqual(reads, ['chosen', chosen])
})

test('the first draft send validates input before creating a session and reuses the target on retry', async (t) => {
  const { call, stop, rt, created } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const sent = []
  rt.sendUser = async ({ sessionId, content }) => {
    sent.push([sessionId, content])
    if (sent.length === 1) throw new Error('Try again')
  }
  const target = { botId: 'm1', engine: 'dsh', requestId: '1d4e5fc4-a860-4134-8f0f-0aa636df62c7' }
  const before = created.length
  assert.equal((await call('agent-session-send', { ...target, text: '  ' })).error.code, 'bot/invalid')
  assert.equal((await call('agent-session-send', { ...target, files: ['invalid'] })).error.code, 'bot/stale')
  assert.equal(created.length, before)
  assert.equal((await call('agent-session-send', { ...target, text: 'Hello' })).ok, false)
  const result = await call('agent-session-send', { ...target, text: 'Hello' })
  assert.equal(result.ok, true)
  assert.equal(created.length, before + 1)
  assert.deepEqual(sent, Array(2).fill([result.value.sessionId, [{ type: 'text', text: 'Hello' }]]))
})

test('loading a mixed legacy group moves active and archived CLI sessions without changing their IDs', async (t) => {
  const team = structuredClone(TEAM)
  team.agents = {
    legacy: {
      id: 'legacy', name: 'DSH Agent', pinned: true, createdAt: 1,
      sessions: ['dsh-chat', 'codex-chat'], archived: { 'claude-chat': 'Claude history', 'dsh-old': 'DSH history' },
      sources: {
        'dsh-chat': { name: 'Chief', instructions: 'DSH instructions' },
        'codex-chat': { name: 'Chief', instructions: 'Codex instructions', localEngine: 'local-codex-cli' },
        'claude-chat': { name: 'Chief', instructions: 'Claude instructions', localEngine: 'local-claude-code' },
      },
    },
  }
  const { call, stop, ctx, home, created } = start(team)
  t.after(stop)
  const restored = []
  ctx.workspaceRegistry.archivedSessionIds = ['claude-chat', 'dsh-old']
  ctx.workspaceRegistry.unarchiveSession = async id => { restored.push(id) }
  const [dsh, codex, claude] = (await call('state', {})).value.agents
  assert.equal(dsh.id, 'legacy')
  assert.equal(dsh.pinned, true)
  assert.deepEqual(dsh.sessions, ['dsh-chat'])
  assert.deepEqual(dsh.archived, { 'dsh-old': 'DSH history' })
  assert.deepEqual(codex.sessions, ['codex-chat'])
  assert.deepEqual(claude.archived, { 'claude-chat': 'Claude history' })
  assert.equal(rt.agentSessionSource('codex-chat').instructions, 'Codex instructions')
  assert.equal(rt.agentSessionEngine('claude-chat'), 'local-claude-code')
  assert.equal(rt.agentOf('claude-chat'), undefined)
  assert.equal(rt.migrateAgentGroups(), false)
  assert.deepEqual(created, [])
  const result = await call('engine-archived-unarchive', { sessionId: 'claude-chat' })
  assert.deepEqual(result.value, { sessionId: 'claude-chat', restored: true, adoptedAgentId: claude.id })
  assert.deepEqual(restored, ['claude-chat'])
  assert.equal(rt.agentOf('claude-chat').id, claude.id)
  assert.match(ctx.sections.get('bot-identity').text({ agent: { id: 'claude-chat' } }), /Claude instructions/)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).agents
  assert.deepEqual(saved[codex.id].sessions, ['codex-chat'])
  assert.deepEqual(saved[claude.id].sessions, ['claude-chat'])
})

test('removing a CLI group hides it but retains its archived sessions and source instructions across restart', async (t) => {
  const team = structuredClone(TEAM)
  team.bots.m1.instructions = 'Follow the project style.'
  const engine = 'local-codex-cli'
  const env = start(team)
  let again
  t.after(async () => { await env.stop(); await again?.stop() })
  await env.call('state', {})
  rt.isLocalAgentAvailable = () => true
  rt.selectSessionModel = async () => {}
  const { sessionId } = (await env.call('agent-session-from-bot', { botId: 'm1', engine })).value
  const [group] = (await env.call('state', {})).value.agents
  assert.equal((await env.call('remove-agent', { agentId: group.id })).ok, true)
  assert.deepEqual((await env.call('state', {})).value.agents, [])
  again = start(JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')))
  again.ctx.workspaceRegistry.archivedSessionIds = [sessionId]
  again.ctx.workspaceRegistry.unarchiveSession = async id => assert.equal(id, sessionId)
  assert.deepEqual((await again.call('state', {})).value.agents, [])
  const restored = await again.call('engine-archived-unarchive', { sessionId })
  assert.equal(restored.value.adoptedAgentId, group.id)
  const [restoredGroup] = (await again.call('state', {})).value.agents
  assert.equal(restoredGroup.engine, engine)
  assert.deepEqual(restoredGroup.sessions, [sessionId])
  assert.match(again.ctx.sections.get('bot-identity').text({ agent: { id: sessionId } }), /Follow the project style/)
})

test('restoring an unowned CLI session uses its saved route, which a DSH session cannot inherit', async (t) => {
  const team = structuredClone(TEAM)
  team.agents = { dsh: { id: 'dsh', name: 'DSH Agent', sessions: ['legacy'], createdAt: 1 } }
  const { call, stop, ctx, rt } = start(team)
  t.after(stop)
  await call('state', {})
  const provider = 'local-codex-cli@work'
  rt.observeSession = async (id, read) => ['legacy', 'external'].includes(id)
    ? read({ projections: { values: { modelSelection: { next: { provider, model: 'codex-model' } } } } })
    : undefined
  rt.selectSessionModel = async () => assert.fail('the saved CLI model must not be copied or changed')
  ctx.workspaceRegistry.archivedSessionIds = ['external']
  ctx.workspaceRegistry.unarchiveSession = async () => {}
  const wrong = await call('agent-adopt', { agentId: 'dsh', sessionId: 'external' })
  assert.match(wrong.error.message, /different engine/)
  const restored = await call('engine-archived-unarchive', { sessionId: 'external' })
  assert.equal(restored.ok, true)
  assert.equal(rt.agentOf('external').id, restored.value.adoptedAgentId)
  assert.equal(rt.agentSessionEngine('external'), provider)
  assert.equal((await call('agent-session', { agentId: 'dsh', sourceSessionId: 'legacy' })).ok, true)
  assert.deepEqual(rt.agentOf('external').sessions, ['external'])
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
  const updates = []
  rt.publishFeed = (event, data) => { if (event === 'agent-turn') updates.push(data) }
  rt.resolveAgent = async sessionId => ({ cancel: reason => cancels.push([sessionId, reason.kind]) })
  const emit = async event => { for (const listener of ctx.listeners.get('session/event') ?? []) await listener({ id: agent.sessions[0] }, event) }
  await emit({ type: 'turn/start', time: 5, data: { turn: 1 } })
  assert.equal((await call('state', {})).value.work.agents[agent.id].since, 5)
  assert.equal((await call('stop-agent', { agentId: agent.id })).value, true)
  assert.deepEqual(cancels, [[agent.sessions[0], 'user']])
  const reply = turn => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: 'a reply' }] } } })
  await emit(reply(1))
  await emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.deepEqual(rt.agentWorkView(), {})
  await emit({ type: 'turn/start', data: { turn: 2 } })
  await emit(reply(2))
  await emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.deepEqual(updates, [
    { sessionId: agent.sessions[0], running: true },
    { sessionId: agent.sessions[0], running: false, replied: false },
    { sessionId: agent.sessions[0], running: true },
    { sessionId: agent.sessions[0], running: false, replied: true },
  ])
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

test('permanent deletion waits for an in-progress group update', async (t) => {
  const { call, stop, ctx, rt } = start(TEAM)
  t.after(stop)
  await call('state', {})
  const agent = await rt.addAgent()
  const [sessionId] = agent.sessions
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  ctx.workspaceRegistry.archiveSession = async () => {
    entered.resolve()
    await resume.promise
  }
  const removal = rt.removeAgent(agent.id)
  await entered.promise
  const deletion = ctx.emitAsync('session-manager/session-deleted', { sessionId })
  try {
    await flush()
    assert.deepEqual(agent.sessions, [sessionId])
  } finally {
    resume.resolve()
    await Promise.all([removal, deletion])
  }
  assert.equal(rt.archivedAgentOf(sessionId), undefined)
  assert.equal(rt.agentById(agent.id), undefined)
})

test('a failed save keeps the reference and its Agent index for a retry', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { call, stop, home, ctx, rt } = start(TEAM)
  t.after(async () => { chmodSync(home, 0o700); await stop() })
  await call('state', {})
  const agent = (await call('add-agent')).value
  const second = (await call('agent-session', { agentId: agent.id })).value
  assert.equal(rt.agentOf(second.sessionId)?.id, agent.id)
  // A write that cannot land, as when the disk is full or the team moved to another
  // host. The save rebuilds the Agent index before it writes, so the failure leaves
  // the Session unindexed unless the listener rebuilds it with the reference.
  chmodSync(home, 0o500)
  try {
    await assert.rejects(
      ctx.emitAsync('session-manager/session-deleted', { sessionId: second.sessionId }),
      /EACCES|EPERM|permission denied/i,
    )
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

test('a read-only host ignores unrelated delete notices and refuses owned ones', async (t) => {
  // Another dsh host holds state.lock before this host even starts or loads state.json.
  const { call, stop, ctx, rt } = start(
    { ...TEAM, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s1'], createdAt: 1 } } },
    { lock: { pid: process.ppid, host: hostname(), token: 'other' } },
  )
  t.after(stop)
  // Deleting an unrelated non-Agent Session must not throw a read-only error.
  await ctx.emitAsync('session-manager/session-deleted', { sessionId: 'not-in-any-agent' })
  assert.equal(typeof rt.readOnly(), 'string')
  // Deleting an owned Agent Session still refuses to write and leaves the reference intact.
  await assert.rejects(
    ctx.emitAsync('session-manager/session-deleted', { sessionId: 's1' }),
    /another dsh|read-only/i,
  )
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

test('remove-agent archives every Session and hides the group', async (t) => {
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
  const { stop } = start(TEAM, { config: { browser: true } })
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
  assert.equal((await call('agent-adopt', { agentId: 'none', sessionId: 'fresh2' })).error.message, 'Unknown session group')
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
  // (keeping create_group), delete_group, group_relay, and catalog pack tools.
  const prunedForGrouplessMain = new Set(['read_browser', 'read_document', 'group_relay', 'delete_group', ...GROUP_ONLY_TOOLS, ...CATALOG_PACK_TOOLS])
  assert.deepEqual(scoped.filter(entry => entry.sessionId === 'm1').map(entry => entry.name).sort(),
    [...TEAM_TOOLS].filter(name => !prunedForGrouplessMain.has(name)).sort())
  assert.equal(restricted.length, 0)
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
  assert.equal(restricted.length, 0)
  assert.equal(scoped.some(entry => entry.sessionId === agent.sessions[0]), false)
})
