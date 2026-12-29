import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry, isModelInvocable, isUserInvocable } from '@deepseek-ai/dsh-skill'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { mountManagedSkill } from '../src/host/plugins/managed-skill.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

async function setup(t, { scripts = false, userOnly = false, secondBot = false } = {}) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-skill-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'source')
  const root = join(home, 'installed')
  const dir = join(path, 'skills', 'notes')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  const policy = userOnly ? 'disable-model-invocation: true' : 'user-invocable: false'
  await writeFile(join(dir, 'SKILL.md'), `---\nname: notes\ndescription: Notes\n${policy}\nallowed-tools: Bash\n---\nRead references/guide.md`)
  if (userOnly) await writeFile(join(dir, 'references', 'data.bin'), Buffer.from([0, 255, 128]))
  await writeFile(join(dir, 'references', 'guide.md'), 'original')
  if (scripts) {
    await mkdir(join(dir, 'scripts'))
    await writeFile(join(dir, 'scripts', 'run.js'), 'throw Error()')
  }
  const store = createManagedInstallStore({ root, assertWritable() {} })
  const record = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const { key, shortName } = record.components[0]
  const request = {
    subject: { kind: 'bot', id: 'reader' }, component: key, revision: record.fingerprint,
    operation: 'skill.read', target: key, purpose: 'review', generation: record.generation + 1,
  }
  const grants = [request]
  if (secondBot) grants.push({ ...request, subject: { kind: 'bot', id: 'writer' } })
  const installed = await store.setGrants({ sourceId: record.sourceId, expectedGeneration: record.generation, grants })
  const session = { intent: 'execute', channel: 'local', privacy: 'allowed', group: 'inherit', memberAllowed: true,
    hardAllowed: true, readOnly: false, recipient: null }
  const facts = { session, current: { ...structuredClone(request), enabled: true, terminated: false }, grant: installed.grants[0] }
  const host = new Context()
  await host.plugin(SkillRegistry).await()
  const scope = {}, other = {}, child = {}
  let agent, childAgent
  await host.inject({ skills: null }, ctx => {
    agent = createScope(ctx, scope)
    createScope(ctx, other)
    childAgent = createScope(ctx, child, { parent: scope })
  }).await()
  t.after(() => host.fiber.dispose())
  const mount = overrides => mountManagedSkill({ store, ctx: agent.ctx, cwd: home, request, facts: () => facts, ...overrides })
  const lookup = key => host.skills.get(shortName, { scope: key, cwd: home })
  return { mount, lookup, scope, other, child, agent, childAgent, session, facts, request, store, installed, host, shortName, dir: join(root, record.snapshot, 'skills', 'notes'), home }
}

test('managed Skill belongs to one agent, preserves invocation and resolves only bundled resources', async t => {
  const { mount, lookup, scope, other, child, home } = await setup(t)
  const handle = await mount()
  assert.equal((await lookup(scope)).name, handle.name)
  assert.match((await lookup(scope)).content, /guide/)
  assert.equal(await lookup(other), undefined)
  assert.equal(await lookup(child), undefined)
  assert.equal(await lookup(undefined), undefined)
  const skill = await handle.read()
  assert.equal(skill.content.trim(), 'Read references/guide.md')
  assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: false })
  assert.equal(skill.resourceBase.kind, 'opaque')
  assert.equal((await handle.readResource('references/guide.md')).toString(), 'original')
  for (const path of ['../plugin.json', 'references/../../plugin.json', '..\\plugin.json', join(home, 'source', 'plugin.json')]) {
    await assert.rejects(handle.readResource(path))
  }
  handle.dispose()
  handle.dispose()
  assert.equal(await lookup(scope), undefined)
  await assert.rejects(handle.read())
  await assert.rejects(handle.readResource('references/guide.md'))
})

test('two authorized bots mount the same Skill independently in parent and child scopes', async t => {
  const { mount, lookup, scope, child, childAgent, installed, facts, host, home, shortName } = await setup(t, { secondBot: true })
  const first = await mount()
  const listed = async key => (await host.skills.list({ scope: key, cwd: home })).find(skill => skill.name === shortName)
  assert.equal(await listed(child), undefined)
  const grant = installed.grants[1]
  const second = await mount({ ctx: childAgent.ctx, request: grant,
    facts: () => ({ ...facts, grant, current: { ...facts.current, ...grant } }) })
  assert.notEqual((await listed(scope)).provider, (await listed(child)).provider)
  assert.match((await lookup(scope)).content, /guide/)
  assert.match((await lookup(child)).content, /guide/)
  second.dispose()
  assert.equal(await listed(child), undefined)
  assert.match((await lookup(scope)).content, /guide/)
  first.dispose()
})

test('user-only Skill keeps explicit invocation and exposes only supporting resources', async t => {
  const { mount, lookup, scope } = await setup(t, { userOnly: true })
  const handle = await mount()
  const skill = await lookup(scope)
  assert.equal(isModelInvocable(skill), false)
  assert.equal(isUserInvocable(skill), true)
  assert.equal(skill.content.trim(), 'Read references/guide.md')
  for (const path of ['SKILL.md', 'skill.MD', './SKILL.md', 'references/../SKILL.md', 'SKILL.md.', 'SKILL.md ', '.\\SKILL.md']) {
    await assert.rejects(handle.readResource(path))
  }
  assert.deepEqual(await handle.readResource('references/data.bin'), Buffer.from([0, 255, 128]))
  handle.dispose()
})

test('group and delegated execution stay within the original recipient and grant', async t => {
  const { mount, session, facts, request, lookup, scope } = await setup(t)
  const handle = await mount()
  session.group = 'deny'
  assert.equal(await lookup(scope), undefined)
  await assert.rejects(handle.read())
  session.group = 'allow'
  session.channel = 'bot'
  session.recipient = 'reader'
  assert.match((await handle.read()).content, /guide/)
  session.recipient = 'sender'
  await assert.rejects(handle.readResource('references/guide.md'))
  session.recipient = 'reader'
  session.hardAllowed = false
  await assert.rejects(handle.read())
  session.hardAllowed = true
  facts.grant = { ...request, purpose: 'another' }
  await assert.rejects(handle.read())
  facts.grant = null
  await assert.rejects(mount())
  handle.dispose()
})

test('global contexts and grants invented by the caller cannot mount', async t => {
  const { mount, host, request, facts } = await setup(t)
  await assert.rejects(mount({ ctx: host }))
  const forged = { ...request, purpose: 'other' }
  await assert.rejects(mount({ request: forged, facts: () => ({ ...facts, current: { ...facts.current, ...forged }, grant: forged }) }))
})

test('existing workspace winner survives a conflicting mount', async t => {
  const { mount, host, shortName, lookup, scope } = await setup(t)
  host.skills.register({ name: shortName, source: 'project-dsh', description: 'Workspace', content: 'local' })
  await assert.rejects(mount())
  assert.equal((await lookup(scope)).content, 'local')
})

test('allowed-tools cannot enable scripts when a restricted executor has no guarantees', async t => {
  const { mount, session } = await setup(t, { scripts: true })
  await assert.rejects(mount({ restricted: true }))
  session.readOnly = true
  await assert.rejects(mount())
})

test('an aborted session removes the registration and invalidates captured readers', async t => {
  const { mount, scope, lookup } = await setup(t)
  const controller = new AbortController()
  const { read, readResource } = await mount({ signal: controller.signal })
  controller.abort()
  assert.equal(await lookup(scope), undefined)
  await assert.rejects(read())
  await assert.rejects(readResource('references/guide.md'))
})

test('a replaced reference directory cannot redirect a previously issued handle', async t => {
  const { mount, dir, home } = await setup(t)
  const handle = await mount()
  const refs = join(dir, 'references')
  const outside = join(home, 'outside')
  await rename(refs, outside)
  await symlink(outside, refs, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(handle.readResource('references/guide.md'))
  handle.dispose()
})

test('store revocation invalidates a frozen request even with stale session facts', async t => {
  const { mount, store, installed, request, lookup, scope } = await setup(t)
  const handle = await mount()
  await store.setGrants({ sourceId: installed.sourceId, expectedGeneration: installed.generation, grants: [] })
  request.generation++
  assert.equal(await lookup(scope), undefined)
  await assert.rejects(handle.read())
  await assert.rejects(handle.readResource('references/guide.md'))
  handle.dispose()
})

test('disposal while a snapshot lookup is pending suppresses the read result', async t => {
  const { mount, store } = await setup(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let pause = false
  const handle = await mount({ store: { ...store, async resolveComponent(...args) {
    const result = await store.resolveComponent(...args)
    if (pause) { entered.resolve(); await resume.promise }
    return result
  } } })
  pause = true
  const pending = handle.readResource('references/guide.md')
  await entered.promise
  handle.dispose()
  resume.resolve()
  await assert.rejects(pending)
})

for (const first of ['registry', 'body', 'resource']) {
  test('late workspace registration retires the managed Skill on ' + first + ' access', async t => {
    const { mount, host, shortName, lookup, scope } = await setup(t)
    const handle = await mount()
    assert.equal((await lookup(scope)).source, 'runtime')
    host.skills.register({ name: shortName, source: 'project-dsh', description: 'Workspace', content: 'workspace-body' })
    if (first === 'registry') assert.equal((await lookup(scope))?.content, 'workspace-body')
    if (first === 'body') await assert.rejects(handle.read())
    if (first === 'resource') await assert.rejects(handle.readResource('references/guide.md'))
    assert.equal((await lookup(scope)).source, 'project-dsh')
    assert.equal((await lookup(undefined)).content, 'workspace-body')
    await assert.rejects(handle.read())
    await assert.rejects(handle.readResource('references/guide.md'))
  })
}

test('early dispose unregisters the Cordis ctx.effect cleanup callback', async t => {
  const { mount, agent, host, scope } = await setup(t)
  const originalEffect = agent.ctx.effect.bind(agent.ctx)
  let registered = 0
  let unregistered = 0
  agent.ctx.effect = fn => {
    registered += 1
    const stop = originalEffect(fn)
    return () => {
      unregistered += 1
      return stop()
    }
  }
  const handle = await mount()
  assert.ok(registered >= 2, 'mount registers both skill provider and lifetime ctx.effect')
  assert.equal(unregistered, 0)
  handle.dispose()
  assert.equal(unregistered, registered, 'manual dispose must unregister every ctx.effect to avoid leaking closures on long-lived Agents')
  handle.dispose()
  assert.equal(unregistered, registered)
  assert.equal(await host.skills.get('notes', { scope }), undefined)
})
