import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { mountManagedSkill } from '../src/host/plugins/managed-skill.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

test('lookup cwd selects the workspace winner independently of mount cwd', async t => {
  const { mount, host, home, shortName, scope } = await setup(t)
  const handle = await mount()
  const cwd = join(home, 'other')
  let workspace = home
  const skill = { name: shortName, description: 'Local', source: 'project-dsh', provider: 'workspace',
    invocation: { modelInvocable: true, userInvocable: true } }
  host.skills.registerProvider(() => ({
    name: 'workspace',
    list: async options => options.cwd === workspace ? [{ ...skill, rank: 1, locator: shortName }] : [],
    get: async () => ({ ...skill, content: 'local' }),
  }))
  assert.equal((await host.skills.get(shortName, { scope, cwd }))?.source, 'runtime')
  workspace = join(home, 'third')
  assert.equal((await host.skills.list({ scope, cwd: workspace })).find(s => s.name === shortName)?.source, 'project-dsh')
  assert.equal((await host.skills.get(shortName, { scope, cwd: workspace }))?.content, 'local')
  assert.equal((await host.skills.get(shortName, { scope, cwd: home }))?.source, 'runtime')
  assert.equal((await host.skills.get(shortName, { scope, cwd }))?.source, 'runtime')
  assert.equal((await handle.readResource('references/guide.md')).toString(), 'original')
  // Captured handle read/readResource honor per-call cwd workspace precedence and signal cancellation.
  await assert.rejects(handle.read({ cwd: workspace }), /Workspace Skill already exists/)
  await assert.rejects(handle.readResource('references/guide.md', { cwd: workspace }), /Workspace Skill already exists/)
  assert.equal((await handle.read({ cwd })).name, shortName)
  assert.equal((await handle.readResource('references/guide.md', { cwd })).toString(), 'original')
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(handle.read({ signal: aborted.signal }))
  await assert.rejects(handle.readResource('references/guide.md', { signal: aborted.signal }))
})

test('lookup cancellation reaches pending store work without releasing the mount', async t => {
  const { mount, host, home, shortName, scope, store } = await setup(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let pause = false
  const handle = await mount({ store: { ...store, async resolveComponent(key, signal) {
    if (pause) { entered.resolve(signal); await resume.promise }
    return store.resolveComponent(key, signal)
  } } })
  pause = true
  const controller = new AbortController()
  const pending = host.skills.get(shortName, { scope, cwd: home, signal: controller.signal })
  const received = await entered.promise
  controller.abort()
  pause = false
  resume.resolve()
  await assert.rejects(pending)
  assert.ok(received.aborted)
  assert.equal((await handle.read()).name, shortName)
})

test('YAML escapes survive preview, installation and scoped loading', async t => {
  const { mount, lookup, scope } = await setup(t, false, String.raw`"A\xA0B\_C\U0001F680\\x41"`)
  const handle = await mount()
  assert.equal((await lookup(scope)).description, 'A\u00a0B\u00a0C🚀\\x41')
  assert.equal((await handle.read()).invocation.userInvocable, false)
})

async function setup(t, scripts = false, description = 'Notes') {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-skill-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'source')
  const root = join(home, 'installed')
  const dir = join(path, 'skills', 'notes')
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  await writeFile(join(dir, 'SKILL.md'), '---\nname: notes\ndescription: ' + description + '\nuser-invocable: false\nallowed-tools: Bash\n---\nRead references/guide.md')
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
  const installed = await store.setGrants({ sourceId: record.sourceId, expectedGeneration: record.generation, grants: [request] })
  const session = { intent: 'execute', channel: 'local', privacy: 'allowed', group: 'inherit', memberAllowed: true,
    hardAllowed: true, readOnly: false, recipient: null }
  const facts = { session, current: { ...structuredClone(request), enabled: true, terminated: false }, grant: structuredClone(installed.grants[0]) }
  const host = new Context()
  await host.plugin(SkillRegistry).await()
  const scope = {}, other = {}, child = {}
  let agent
  await host.inject({ skills: null }, ctx => {
    agent = createScope(ctx, scope)
    createScope(ctx, other)
    createScope(ctx, child, { parent: scope })
  }).await()
  t.after(() => host.fiber.dispose())
  const mount = overrides => mountManagedSkill({ store, ctx: agent.ctx, cwd: home, request, facts: () => facts, ...overrides })
  const lookup = key => host.skills.get(shortName, { scope: key, cwd: home })
  const catalog = async key => (await host.skills.snapshot({ scope: key, cwd: home })).skills
  return { mount, lookup, catalog, scope, other, child, session, facts, request, store, installed, host, shortName, dir: join(root, record.snapshot, 'skills', 'notes'), home }
}

test('managed Skill belongs to one agent, preserves invocation and resolves only bundled resources', async t => {
  const { mount, lookup, catalog, scope, other, child, home } = await setup(t)
  const handle = await mount()
  assert.equal((await lookup(scope)).name, handle.name)
  assert.match((await lookup(scope)).content, /guide/)
  assert.equal(await lookup(other), undefined)
  assert.equal(await lookup(child), undefined)
  assert.equal(await lookup(undefined), undefined)
  assert.equal((await catalog(scope)).find(skill => skill.name === handle.name)?.description, 'Notes')
  for (const key of [other, child, undefined]) {
    assert.ok(!(await catalog(key)).some(skill => skill.name === handle.name))
  }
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

test('group and delegated execution stay within the original recipient and grant', async t => {
  const { mount, session, facts, request, lookup, catalog, scope } = await setup(t)
  const handle = await mount()
  session.group = 'deny'
  assert.equal(await lookup(scope), undefined)
  assert.ok(!(await catalog(scope)).some(skill => skill.name === handle.name))
  await assert.rejects(handle.read())
  session.group = 'allow'
  session.channel = 'bot'
  session.recipient = 'reader'
  assert.match((await handle.read()).content, /guide/)
  assert.ok((await catalog(scope)).some(skill => skill.name === handle.name))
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
  const { mount, session } = await setup(t, true)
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
  const { mount, store, installed, request, facts, lookup, catalog, scope } = await setup(t)
  const handle = await mount()
  assert.ok((await catalog(scope)).some(skill => skill.name === handle.name))
  await store.setGrants({ sourceId: installed.sourceId, expectedGeneration: installed.generation, grants: [] })
  assert.notEqual(facts.grant, request)
  assert.deepEqual(facts.grant, request)
  assert.equal(facts.current.generation, request.generation)
  assert.equal((await store.resolveComponent(request.component)).generation, request.generation + 1)
  assert.ok(!(await catalog(scope)).some(skill => skill.name === handle.name))
  assert.equal(await lookup(scope), undefined)
  await assert.rejects(handle.read())
  await assert.rejects(handle.readResource('references/guide.md'))
  handle.dispose()
})

test('a workspace Skill is not shadowed in a child scope or a denied session', async t => {
  const { mount, host, lookup, catalog, scope, child, session, shortName } = await setup(t)
  const handle = await mount()
  host.skills.register({ name: shortName, source: 'project-dsh', description: 'Workspace', content: 'workspace-body' })
  assert.equal((await lookup(child))?.content, 'workspace-body')
  assert.equal((await catalog(child)).find(skill => skill.name === shortName)?.description, 'Workspace')
  session.group = 'deny'
  assert.equal((await lookup(scope))?.content, 'workspace-body')
  assert.equal((await catalog(scope)).find(skill => skill.name === shortName)?.description, 'Workspace')
  await assert.rejects(handle.read())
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

test('handle.read(null) rejects asynchronously, cwd:null falls back, per-call aborts hold before store and before return, and dispose unsubscribes ctx.effect', async t => {
  const { mount, store, facts } = await setup(t)
  let resolveCalls = 0
  let abortController = null
  let abortAtFactCall = 0
  let factCalls = 0
  const handle = await mount({
    store: {
      ...store,
      async resolveComponent(key, signal) {
        resolveCalls += 1
        return store.resolveComponent(key, signal)
      },
    },
    facts: () => {
      factCalls += 1
      if (abortAtFactCall > 0 && factCalls === abortAtFactCall && abortController) {
        abortController.abort()
      }
      return facts
    },
  })

  // handle.read(null) must return a rejected Promise rather than throw synchronously.
  let syncThrew = false
  let nullReadPromise
  try {
    nullReadPromise = handle.read(null)
  } catch {
    syncThrew = true
  }
  assert.equal(syncThrew, false)
  await assert.rejects(nullReadPromise, TypeError)
  await assert.rejects(handle.readResource('references/guide.md', null), TypeError)

  // cwd: null falls back to mount cwd cleanly and establishes baseline facts() call count.
  factCalls = 0
  assert.equal((await handle.read({ cwd: null })).name, handle.name)
  const readFactCount = factCalls
  factCalls = 0
  assert.equal((await handle.readResource('references/guide.md', { cwd: null })).toString(), 'original')
  const resourceFactCount = factCalls

  // Pre-aborted per-call signal must not invoke store.resolveComponent.
  const callsBeforeAbort = resolveCalls
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(handle.read({ signal: preAborted.signal }))
  await assert.rejects(handle.readResource('references/guide.md', { signal: preAborted.signal }))
  assert.equal(resolveCalls, callsBeforeAbort)

  // Per-call signal aborted during the final facts() call right before return must still reject.
  factCalls = 0
  abortAtFactCall = readFactCount
  abortController = new AbortController()
  await assert.rejects(handle.read({ signal: abortController.signal }))
  factCalls = 0
  abortAtFactCall = resourceFactCount
  abortController = new AbortController()
  await assert.rejects(handle.readResource('references/guide.md', { signal: abortController.signal }))

  // Manual dispose unsubscribes its ctx.effect callback.
  const { mount: mount2, host: host2 } = await setup(t)
  let registered = 0
  let effectUnregistered = 0
  let scopedCtx
  await host2.inject({ skills: null }, ctx => { scopedCtx = createScope(ctx, {}).ctx }).await()
  const baseEffect = scopedCtx.effect.bind(scopedCtx)
  scopedCtx.effect = fn => {
    registered += 1
    const stop = baseEffect(fn)
    return () => { effectUnregistered += 1; return stop?.() }
  }
  const h2 = await mount2({ ctx: scopedCtx })
  assert.ok(registered >= 1)
  h2.dispose()
  assert.equal(effectUnregistered, registered)
  handle.dispose()
})

test('provider.list propagates caller AbortSignal and provider.get fails closed on non-shadow errors', async t => {
  const { mount, host, home, shortName, scope, session, store } = await setup(t)
  const captured = []
  const origRegister = host.skills.registerProvider.bind(host.skills)
  host.skills.registerProvider = factory => origRegister((...args) => {
    const provider = factory(...args)
    if (provider.name?.startsWith('managed-')) captured.push(provider)
    return provider
  })

  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let pause = false
  const handle = await mount({
    store: {
      ...store,
      async resolveComponent(key, signal) {
        if (pause) { entered.resolve(); await resume.promise }
        return store.resolveComponent(key, signal)
      },
    },
  })
  assert.equal(captured.length, 1)
  const provider = captured[0]

  // 1. Caller AbortSignal during provider.list() must reject instead of returning an empty incomplete observation.
  pause = true
  const controller = new AbortController()
  const listPending = provider.list({ scope, cwd: home, signal: controller.signal })
  await entered.promise
  controller.abort()
  pause = false
  resume.resolve()
  await assert.rejects(listPending)

  // 2. Register an unscoped fallback skill in another cwd so we can test direct provider.get() fallback policy.
  const otherCwd = join(home, 'other-workspace')
  host.skills.registerProvider(() => ({
    name: 'workspace-other',
    list: async options => options.cwd === otherCwd
      ? [{ name: shortName, description: 'Other', source: 'project-dsh', provider: 'workspace-other', rank: 1, locator: shortName, invocation: { modelInvocable: true, userInvocable: true } }]
      : [],
    get: async () => ({ name: shortName, description: 'Other', content: 'other-workspace-body', source: 'project-dsh', provider: 'workspace-other', invocation: { modelInvocable: true, userInvocable: true } }),
  }))

  // When authorized and shadowed by a workspace skill in otherCwd, provider.get() falls back to unscoped skills.get().
  const shadowed = await provider.get(null, { scope, cwd: otherCwd })
  assert.equal(shadowed?.content, 'other-workspace-body')

  // When authorization fails (e.g. session denied), provider.get() must fail closed (undefined) instead of returning the unscoped skill.
  session.group = 'deny'
  assert.equal(await provider.get(null, { scope, cwd: otherCwd }), undefined)

  // When disposed, provider.get() must also fail closed (undefined) even if session is allowed again.
  session.group = 'inherit'
  handle.dispose()
  assert.equal(await provider.get(null, { scope, cwd: otherCwd }), undefined)
})
