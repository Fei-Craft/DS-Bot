import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('subagents follow their Bot’s skill selection at startup, creation and settings changes', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-subagent-skills-'))
  const ctx = new Context()
  let plugin
  t.after(async () => {
    await plugin?.dispose()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1, dshSkills: ['draft'] } },
    rooms: { room: { id: 'room', name: 'Writing', named: true, admin: 'chief', members: ['chief'], sessions: { chief: 'room-member' } } },
  }))
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Jsonl, { root: join(home, 'sessions') })
  await ctx.plugin(SkillRegistry)
  await mountAgentLoopTestHarness(ctx)
  for (const name of ['draft', 'proofread']) {
    ctx.skills.register({ name, description: name, source: 'runtime', content: name })
  }
  const create = (id, parent) => ctx.agents.create({
    sessionId: SessionId(id),
    ...(parent && { meta: { parentSession: SessionId(parent), origin: 'subagent' } }),
  })
  const expectSkills = async (agent, expected) => {
    const skills = await ctx.skills.list({ scope: agent })
    for (const flag of ['modelInvocable', 'userInvocable']) {
      assert.deepEqual(skills.filter(skill => skill.invocation[flag]).map(skill => skill.name).sort(),
        expected, `${agent.session.id}: ${flag}`)
    }
  }
  const chief = (await create('chief')).agent
  const resident = (await create('resident', 'chief')).agent
  const roomMember = (await create('room-member')).agent
  const groupChild = await create('group-child', 'room-member')
  const groupGrandchild = (await create('group-grandchild', 'group-child')).agent
  await ctx.sessions.flush(groupChild.agent.session)
  await groupChild.dispose()
  assert.equal(ctx.sessions.get(SessionId('group-child')), undefined)
  assert.equal((await ctx.sessionPersistence.stat(SessionId('group-child')))?.header.parentSession, 'room-member')

  plugin = fakeContext({ services: {
    skills: ctx.skills, agents: ctx.agents, sessions: ctx.sessions, sessionPersistence: ctx.sessionPersistence,
  } })
  const rt = createRuntime(plugin, { home, github: false, diagnosticsFile: false })
  await rt.load()
  await rt.scheduleCapabilitiesReconcile()
  await expectSkills(resident, ['draft'])
  await expectSkills(groupGrandchild, ['draft'])

  const onCreated = plugin.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')
  ctx.on('agent/created', onCreated)
  const nested = (await create('nested', 'resident')).agent
  const unrelated = (await create('ordinary')).agent
  const unrelatedChild = (await create('ordinary-child', 'ordinary')).agent
  await expectSkills(nested, ['draft'])
  await rt.capabilitySave({ kind: 'skill', name: 'team-note', description: 'Team note', content: 'Team instructions' }, { ui: true })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'team-note', attached: true })
  const edit = dshSkills => rt.updateBot('chief', { dshSkills })
  await edit(['proofread'])
  await expectSkills(chief, ['proofread', 'team-note'])
  await expectSkills(roomMember, ['proofread', 'team-note'])
  for (const agent of [resident, nested, groupGrandchild]) await expectSkills(agent, ['proofread'])
  await expectSkills(unrelatedChild, ['draft', 'proofread'])
  await expectSkills(unrelated, ['draft', 'proofread'])
  assert.equal(ctx.agents.get(SessionId('group-child')), undefined)
  await edit([])
  await expectSkills(groupGrandchild, [])
  await edit(null)
  await expectSkills(nested, ['draft', 'proofread'])
})

test('aborted agent/created during subagent parent lookup skips skill selection without hanging on stat', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-subagent-abort-'))
  const ctx = new Context()
  let plugin
  t.after(async () => {
    await plugin?.dispose()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', createdAt: 1, dshSkills: ['draft'] } },
    rooms: {},
  }))
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Jsonl, { root: join(home, 'sessions') })
  await ctx.plugin(SkillRegistry)
  await mountAgentLoopTestHarness(ctx)
  for (const name of ['draft', 'proofread']) {
    ctx.skills.register({ name, description: name, source: 'runtime', content: name })
  }
  const create = (id, parent) => ctx.agents.create({
    sessionId: SessionId(id),
    ...(parent && { meta: { parentSession: SessionId(parent), origin: 'subagent' } }),
  })
  const expectSkills = async (agent, expected) => {
    const skills = await ctx.skills.list({ scope: agent })
    for (const flag of ['modelInvocable', 'userInvocable']) {
      assert.deepEqual(skills.filter(skill => skill.invocation[flag]).map(skill => skill.name).sort(),
        expected, `${agent.session.id}: ${flag}`)
    }
  }

  await create('chief')
  const coldParent = await create('cold-parent', 'chief')
  await ctx.sessions.flush(coldParent.agent.session)
  await coldParent.dispose()
  assert.equal(ctx.sessions.get(SessionId('cold-parent')), undefined)
  const persistedParent = await ctx.sessionPersistence.stat(SessionId('cold-parent'))
  assert.equal(persistedParent?.header.parentSession, 'chief')

  const gates = []
  const sessionPersistence = {
    stat(id) {
      const next = gates.shift()
      if (next && id === SessionId('cold-parent')) {
        next.entered.resolve()
        return next.gate.promise
      }
      return ctx.sessionPersistence.stat(id)
    },
  }
  plugin = fakeContext({ services: {
    skills: ctx.skills, agents: ctx.agents, sessions: ctx.sessions, sessionPersistence,
  } })
  const rt = createRuntime(plugin, { home, github: false, diagnosticsFile: false })
  await rt.load()
  await rt.scheduleCapabilitiesReconcile()
  const onCreated = plugin.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

  // 1. Aborting while sessionPersistence.stat is pending exits promptly and never mounts the mask.
  const abandoned = (await create('abandoned-subagent', 'cold-parent')).agent
  const firstGate = { entered: Promise.withResolvers(), gate: Promise.withResolvers() }
  gates.push(firstGate)
  const controller = new AbortController()
  const pending = onCreated({ agent: abandoned, signal: controller.signal })
  await firstGate.entered.promise
  controller.abort(new Error('cancelled activation'))
  await pending
  firstGate.gate.resolve(persistedParent)
  await new Promise(resolve => setImmediate(resolve))
  await expectSkills(abandoned, ['draft', 'proofread'])

  // 2. A late rejection from the abandoned stat call does not trigger an unhandled rejection or mount.
  const abandonedReject = (await create('abandoned-reject', 'cold-parent')).agent
  const rejectGate = { entered: Promise.withResolvers(), gate: Promise.withResolvers() }
  gates.push(rejectGate)
  const rejectController = new AbortController()
  const pendingReject = onCreated({ agent: abandonedReject, signal: rejectController.signal })
  await rejectGate.entered.promise
  rejectController.abort(new Error('cancelled activation'))
  await pendingReject
  rejectGate.gate.reject(new Error('late stat failure'))
  await new Promise(resolve => setImmediate(resolve))
  await expectSkills(abandonedReject, ['draft', 'proofread'])

  // 3. Even a minimal signal without addEventListener is re-checked after stat resolves.
  const abandonedMinimal = (await create('abandoned-minimal', 'cold-parent')).agent
  const minimalGate = { entered: Promise.withResolvers(), gate: Promise.withResolvers() }
  gates.push(minimalGate)
  const minimalSignal = {
    aborted: false,
    throwIfAborted() {
      if (this.aborted) throw new Error('minimal abort')
    },
  }
  const pendingMinimal = onCreated({ agent: abandonedMinimal, signal: minimalSignal })
  await minimalGate.entered.promise
  minimalSignal.aborted = true
  minimalGate.gate.resolve(persistedParent)
  await pendingMinimal
  await expectSkills(abandonedMinimal, ['draft', 'proofread'])

  // 4. A subsequent non-aborted subagent resolves the cold parent normally and inherits the mask.
  const recovered = (await create('recovered-subagent', 'cold-parent')).agent
  await onCreated({ agent: recovered, signal: new AbortController().signal })
  await expectSkills(recovered, ['draft'])
})
