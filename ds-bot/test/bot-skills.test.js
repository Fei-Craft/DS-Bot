import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as FileSkills from '@deepseek-ai/dsh-skill-filesystem'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { API_ACTOR } from '../src/host/roster.js'

function writeSkill(root, name) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBODY OF ${name}\n`)
}

async function gesture(ctx, agent, name) {
  const message = createUserMessage({ content: [{ type: 'text', text: `/${name}` }], source: { kind: 'user' } })
  const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    modelSelection: { provider: 'mock', model: 'mock' }, messages: [message], turn: 1, step: 1,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [message] }))
  assert.equal(result.kind, 'enter')
  return result.messages.some(item => item.source.kind === 'skill-invocation' && item.source.name === name)
}

test('Bot settings restrict both real DSH invocation paths across current and new sessions', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-inherited-skills-'))
  const dir = name => join(home, name)
  const cwd = dir('direct')
  const groupCwd = dir('group')
  const pendingRoomCwd = dir('pending-room')
  const nextCwd = mkdtempSync(join(tmpdir(), 'ds-bot-next-workdir-'))
  t.after(() => rmSync(nextCwd, { recursive: true, force: true }))
  const selected = Array.from({ length: 7 }, (_, i) => `skill-${i}`)
  for (const name of [...selected, 'hidden', 'overlap']) writeSkill(dir('user/skills'), name)
  const references = dir('user/skills/skill-0/references')
  mkdirSync(references)
  writeFileSync(join(references, 'guide.md'), 'Original guide')
  writeSkill(join(pendingRoomCwd, '.dsh/skills'), 'before-first-turn')
  writeSkill(join(groupCwd, '.dsh/skills'), 'project-only')
  writeSkill(join(cwd, '.dsh/skills'), 'old-project')
  writeSkill(join(nextCwd, '.dsh/skills'), 'next-project')
  const bot = (id, extra = {}) => ({ id, name: id, sessionId: id, createdAt: 1, workDir: cwd, ...extra })
  writeFileSync(dir('state.json'), JSON.stringify({
    version: 1, mainBotIds: ['chief'], bots: { chief: bot('chief'), peer: bot('peer') },
    rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'member' }, admin: 'chief', workDir: groupCwd },
      pending: { id: 'pending', members: ['chief'], sessions: {}, workDir: pendingRoomCwd } },
  }))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(FileSkills, { dshHome: dir('user'), agentsHome: dir('empty-agents'), bundledSkillDir: dir('empty-bundled'), watch: false })
  await ctx.plugin(ToolSkill)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin({ name: 'bundled-skill', inject: ['skills'], apply(c) {
    c.skills.registerProvider(() => ({
      name: 'ds-bot-manual',
      list: async () => [{ name: 'manual', description: 'manual', provider: 'ds-bot-manual', source: 'bundled', rank: 550, locator: 'manual', invocation: { userInvocable: true, modelInvocable: true } }],
      get: async item => ({ ...item, content: 'HELP' }),
    }))
  } })
  const parent = createScope(ctx, {})
  parent.ctx.get('skills').register({ name: 'preset-only', description: 'preset skill', source: 'runtime', content: 'PRESET' })
  const agents = new Map()
  const services = {
    skills: ctx.skills, agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    workingDirectory: ctx.workingDirectory,
  }
  const fake = fakeContext({ services })
  fake.workspaceRegistry = { get: () => undefined }
  fake.sessionTitle = { rename: async () => {} }
  const rt = createRuntime(fake, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async id => agents.get(id)
  t.after(async () => {
    fake.dispose()
    await rt.scheduleCapabilitiesReconcile()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const created = fake.listeners.get('agent/created').find(f => f.name === 'prepareCapabilities')
  async function create(id) {
    const agent = await ctx.agentLoop.create(SessionId(id), {}, { cwd: id === 'member' ? groupCwd : cwd })
    if (id === 'member') bindScopeParent(agent, scopeOf(parent.ctx))
    agents.set(id, agent)
    await created({ agent })
    return agent
  }
  const direct = await create('chief')
  const peer = await create('peer')
  const tool = (agent, name) => ctx.tools.get('skill', agent).execute({ name }, { agent, signal: new AbortController().signal })
  const names = async (agent, folder = cwd) => (await ctx.skills.list({ scope: agent, cwd: folder })).filter(s => s.invocation.modelInvocable).map(s => s.name)
  const edit = async dshSkills => {
    const result = await rt.channelCall('update-bot', { id: 'chief', dshSkills })
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  assert.match((await tool(direct, 'hidden')).content, /BODY OF hidden/)
  await assert.rejects(rt.updateBot('chief', { dshSkills: [] }, 'chief'), /Only the user/)
  await assert.rejects(rt.updateBot('chief', { dshSkills: [] }, API_ACTOR), /Only the user/)
  await assert.rejects(rt.updateBot('chief', { dshSkills: ['../bad'], role: 'changed' }), /lowercase/)
  assert.notEqual(rt.botOf('chief').role, 'changed')
  await edit([...selected, 'missing', selected[0]])
  assert.deepEqual(JSON.parse(readFileSync(dir('state.json'))).bots.chief.dshSkills, ['missing', ...selected])
  assert.deepEqual(await names(direct), ['manual', ...selected])
  assert.ok((await names(peer)).includes('hidden'))
  const original = await tool(direct, 'skill-0')
  assert.match(original.content, /BODY OF skill-0/)
  assert.equal(original.resourceBase.kind, 'directory')
  assert.equal(readFileSync(join(original.resourceBase.path, 'references/guide.md'), 'utf8'), 'Original guide')
  await assert.rejects(tool(direct, 'hidden'), /not available for model invocation/)
  assert.equal(await gesture(ctx, direct, 'hidden'), false)
  assert.equal(await gesture(ctx, direct, 'skill-0'), true)
  const cold = await rt.sessionControlsEndpoint('skills', { sessionId: 'member' })
  assert.deepEqual(cold.skills.map(s => s.name), ['manual', ...selected])
  const member = await create('member')
  assert.deepEqual(await names(member, groupCwd), ['manual', ...selected])
  assert.deepEqual(
    rt.channelRoutes().find(entry => entry.endpoint === 'bot-skill-catalog'),
    { endpoint: 'bot-skill-catalog', domain: 'bot-skills', kind: 'registered', readOnly: true },
  )
  const catalog = await rt.channelCall('bot-skill-catalog', { botId: 'chief' })
  assert.equal(catalog.ok, true, JSON.stringify(catalog))
  const available = catalog.value.map(s => s.name)
  assert.ok(available.includes('before-first-turn'))
  assert.deepEqual(rt.state.rooms.pending.sessions, {})
  assert.ok(available.includes('preset-only'))
  assert.ok(available.includes('project-only'))
  assert.ok(available.includes('hidden'))
  assert.ok(!available.includes('manual'))
  // The old DM keeps its cwd and preset until it can move to the next part.
  const nextPreset = createScope(ctx, {})
  nextPreset.ctx.get('skills').register({ name: 'next-preset-only', description: 'next preset skill', source: 'runtime', content: 'NEXT' })
  services.agentPresets = {
    list: () => [{ id: 'next' }],
    acquireScope: async id => ({ key: id === 'next' ? scopeOf(nextPreset.ctx) : undefined }),
  }
  rt.followFolder = async () => {}
  rt.applyBotPreset = async () => {}
  const moved = await rt.channelCall('update-bot', { id: 'chief', workDir: nextCwd, agentPreset: 'next' })
  assert.equal(moved.ok, true, JSON.stringify(moved))
  const afterMove = await rt.channelCall('bot-skill-catalog', { botId: 'chief' })
  assert.equal(afterMove.ok, true, JSON.stringify(afterMove))
  const afterMoveNames = afterMove.value.map(skill => skill.name)
  for (const name of ['next-project', 'next-preset-only', 'old-project', 'project-only', 'preset-only']) assert.ok(afterMoveNames.includes(name), name)
  assert.equal(new Set(afterMoveNames).size, afterMoveNames.length)
  await t.test('a user skill keeps its companion files when the Bot changes project', async () => {
    assert.deepEqual(JSON.parse(readFileSync(dir('state.json'))).bots.chief.dshSkills, ['missing', ...selected])
    assert.deepEqual(await names(direct, nextCwd), ['manual', ...selected])
    writeFileSync(join(references, 'guide.md'), 'Updated guide')
    const skill = await ctx.skills.get('skill-0', { scope: direct, cwd: nextCwd })
    assert.deepEqual(skill.resourceBase, original.resourceBase)
    assert.equal(readFileSync(join(skill.resourceBase.path, 'references/guide.md'), 'utf8'), 'Updated guide')

    const chief = rt.botOf('chief')
    const previousSessionId = chief.sessionId
    const nextPartId = 'chief-next'
    chief.sessionId = nextPartId
    await rt.save()
    const nextPart = await ctx.agentLoop.create(SessionId(nextPartId), {}, { cwd: nextCwd })
    bindScopeParent(nextPart, scopeOf(nextPreset.ctx))
    agents.set(nextPartId, nextPart)
    try {
      await created({ agent: nextPart })
      const loaded = await tool(nextPart, 'skill-0')
      assert.match(loaded.content, /BODY OF skill-0/)
      assert.deepEqual(loaded.resourceBase, original.resourceBase)
      assert.equal(readFileSync(join(loaded.resourceBase.path, 'references/guide.md'), 'utf8'), 'Updated guide')
      await assert.rejects(tool(nextPart, 'next-project'), /not available for model invocation/)
      assert.equal(await gesture(ctx, nextPart, 'next-project'), false)
      assert.equal(await gesture(ctx, nextPart, 'skill-0'), true)
    } finally {
      agents.delete(nextPartId)
      chief.sessionId = previousSessionId
      await rt.save()
    }
  })
  await edit([])
  assert.deepEqual(await names(direct), ['manual'])
  const added = ctx.skills.register({ name: 'added', description: 'added later', source: 'runtime', content: 'ADDED' })
  assert.deepEqual(await names(member, groupCwd), ['manual'])
  await assert.rejects(tool(direct, 'added'), /not available for model invocation/)
  await rt.capabilitySave({ kind: 'skill', name: 'overlap', description: 'team skill', content: 'TEAM BODY' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'overlap', attached: true, mode: 'catalog' })
  assert.ok(!(await names(direct)).includes('overlap'))
  await rt.usePack('chief', 'overlap')
  assert.match((await tool(direct, 'overlap')).content, /TEAM BODY/)
  assert.ok(!(await names(member, groupCwd)).includes('overlap'))
  await rt.dropPack('chief', 'overlap')
  const turnEnd = fake.listeners.get('session/event').find(f => f.name === 'finishFeaturePacks')
  await turnEnd(direct.session, { type: 'turn/end' })
  await rt.reconcileCapabilities()
  assert.ok(!(await names(direct)).includes('overlap'))
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'overlap', attached: true })
  assert.match((await tool(member, 'overlap')).content, /TEAM BODY/)
  added()
  await edit(null)
  assert.equal(Object.hasOwn(rt.botOf('chief'), 'dshSkills'), false)
  assert.ok((await names(direct)).includes('hidden'))
  assert.ok((await names(member, groupCwd)).includes('project-only'))

  await t.test('the settings catalog survives removal of a retained session directory', async () => {
    const directPreset = createScope(ctx, {})
    directPreset.ctx.get('skills').register({ name: 'direct-preset', description: 'direct preset skill', source: 'runtime', content: 'DIRECT' })
    bindScopeParent(direct, scopeOf(directPreset.ctx))
    rmSync(cwd, { recursive: true })
    await assert.rejects(ctx.workingDirectory.ensure(direct), { code: 'WORKING_DIRECTORY_UNAVAILABLE' })
    const catalog = await rt.channelCall('bot-skill-catalog', { botId: 'chief' })
    assert.equal(catalog.ok, true, JSON.stringify(catalog))
    const names = catalog.value.map(skill => skill.name)
    for (const name of ['next-project', 'next-preset-only', 'direct-preset', 'project-only', 'preset-only']) assert.ok(names.includes(name), name)
    assert.ok(!names.includes('old-project'))

    const controller = new AbortController()
    const stop = ctx.on('working-directory/access', async (_event, next) => {
      try { return await next() } catch (error) {
        controller.abort()
        throw error
      }
    })
    try {
      await assert.rejects(rt.botSkillCatalog('chief', controller.signal), error => error === controller.signal.reason)
    } finally { stop() }

    const denied = new Error('access denied')
    const stopDenial = ctx.on('working-directory/access', () => { throw denied })
    try {
      await assert.rejects(rt.botSkillCatalog('chief'), error => error === denied)
    } finally { stopDenial() }
  })
})

test('cold session catalog deduplicates null agentPreset and falls back when a recorded preset is missing', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-cold-preset-skills-'))
  const dir = name => join(home, name)
  const cwd = dir('direct')
  const staleCwd = dir('stale-task')
  const groupCwd = dir('group')
  writeSkill(dir('user/skills'), 'user-skill')
  writeSkill(join(cwd, '.dsh/skills'), 'direct-project')
  writeSkill(join(staleCwd, '.dsh/skills'), 'stale-project')
  writeSkill(join(groupCwd, '.dsh/skills'), 'group-project')
  writeFileSync(dir('state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: {
        id: 'chief',
        name: 'chief',
        sessionId: 'chief',
        createdAt: 1,
        workDir: cwd,
        agentPreset: 'healthy',
      },
    },
    rooms: {
      roomNull: { id: 'roomNull', members: ['chief'], sessions: { chief: 'null-group' }, admin: 'chief', workDir: cwd },
      roomStale: { id: 'roomStale', members: ['chief'], sessions: { chief: 'stale-group' }, admin: 'chief', workDir: groupCwd },
    },
  }))

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(FileSkills, { dshHome: dir('user'), agentsHome: dir('empty-agents'), bundledSkillDir: dir('empty-bundled'), watch: false })
  const healthyPreset = createScope(ctx, {})
  healthyPreset.ctx.get('skills').register({ name: 'healthy-preset-skill', description: 'Healthy preset skill', source: 'runtime', content: 'HEALTHY' })

  const acquired = []
  const observations = {
    chief: { header: { cwd }, projections: { values: { workingDirectory: cwd, agentPreset: null } } },
    'null-group': { header: { cwd }, projections: { values: { workingDirectory: cwd, agentPreset: null } } },
    'stale-group': { header: { cwd: staleCwd }, projections: { values: { workingDirectory: staleCwd, agentPreset: 'deleted-preset' } } },
  }
  const services = {
    skills: ctx.skills,
    agents: { list: () => [], get: () => undefined },
    workingDirectory: ctx.workingDirectory,
    sessionQuery: {
      observeSession: async id => {
        const entry = observations[id]
        if (!entry) throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { ...entry, [Symbol.dispose]() {} }
      },
    },
    agentPresets: {
      list: () => [{ id: 'healthy' }],
      acquireScope: async id => {
        acquired.push(id)
        if (id === 'healthy') return { key: scopeOf(healthyPreset.ctx), [Symbol.asyncDispose]: async () => {} }
        throw new Error(`unknown preset ${id}`)
      },
    },
  }
  const fake = fakeContext({ services })
  fake.workspaceRegistry = { get: () => undefined }
  const rt = createRuntime(fake, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => { throw Object.assign(new Error('session not found'), { code: 'session/not-found' }) }
  t.after(async () => {
    fake.dispose()
    await rt.scheduleCapabilitiesReconcile()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const catalog = await rt.botSkillCatalog('chief')
  const names = catalog.map(skill => skill.name)
  assert.deepEqual(names, ['direct-project', 'group-project', 'healthy-preset-skill', 'stale-project', 'user-skill'])
  // `folders` reads (cwd, 'healthy') and (groupCwd, 'healthy'); cold sessions 'chief' and 'null-group'
  // return agentPreset: null which normalizes to defaultPreset ('healthy') and hits the dedupe cache.
  assert.deepEqual(acquired, ['healthy', 'healthy', 'deleted-preset'])

  // Cold slash skills on a session with a stale recorded preset fall back to global + project + team skills.
  await rt.capabilityEndpoint('capability-save', { kind: 'skill', name: 'team-note', description: 'Team note', content: 'NOTE' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'team-note', mode: 'always', attached: true })
  const staleSlash = await rt.sessionControlsEndpoint('skills', { sessionId: 'stale-group' })
  assert.deepEqual(staleSlash.skills.map(skill => skill.name), ['stale-project', 'team-note', 'user-skill'])

  // Cold slash skills on a session with agentPreset: null inherit the Bot's current healthy preset.
  const nullPresetSlash = await rt.sessionControlsEndpoint('skills', { sessionId: 'chief' })
  assert.deepEqual(nullPresetSlash.skills.map(skill => skill.name), ['direct-project', 'healthy-preset-skill', 'team-note', 'user-skill'])

  // Abort signals during a failing acquireScope are rethrown rather than swallowed.
  const controller = new AbortController()
  const baseAcquire = services.agentPresets.acquireScope
  services.agentPresets.acquireScope = async id => {
    if (id === 'deleted-preset') {
      controller.abort(new Error('cancelled'))
      throw new Error('preset failed after abort')
    }
    return baseAcquire(id)
  }
  await assert.rejects(rt.botSkillCatalog('chief', controller.signal), error => error === controller.signal.reason)
})
