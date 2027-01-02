// On-demand SWR refresh for local-agent model lists: 15-minute TTL, 60-second
// retry cooldown after a warm failure, manual single-route refresh, ACP catalog
// replacement, and the narrow host catalog sync.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter, MODEL_CACHE_FAILURE_RETRY_MS, MODEL_CACHE_TTL_MS } from '../src/host/local-agents/adapter.js'
import { refreshSearchDirs } from '../src/host/local-agents/discover.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import { install as installModels } from '../src/host/models.js'
import { fakeContext } from './fake-ctx.js'

const ROUTE_A = 'local-acp-refresh-a'
const ROUTE_B = 'local-acp-refresh-b'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const until = async (check, what = 'the condition') => {
  const end = Date.now() + 4000
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`until: ${what} did not hold within 4 s`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function makeAdapter(t, { engines, onModelsUpdated, usedModels = () => [], hasProbedThoughtOptions = () => false } = {}) {
  const calls = []
  const updates = []
  const clock = { now: 1_000_000 }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    now: () => clock.now,
    customAgents: () => [
      { id: 'refresh-a', name: 'Refresh A', command: process.execPath, args: [] },
      { id: 'refresh-b', name: 'Refresh B', command: process.execPath, args: [] },
    ],
    findExecutable: path => path,
    spawnEngine: (_kind, route) => {
      const handler = engines?.[route]
      const engine = {
        route,
        listModels: async (options) => {
          calls.push({ route, options })
          if (handler !== undefined) return handler(options, calls.filter(entry => entry.route === route).length)
          return []
        },
        async close() {},
        hasProbedThoughtOptions,
      }
      return engine
    },
    usedModels,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => tmpdir(),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
    onModelsUpdated: onModelsUpdated === undefined
      ? async (route, models) => { updates.push({ route, models }); return true }
      : onModelsUpdated,
  })
  t.after(() => adapter.dispose())
  return { adapter, calls, updates, clock }
}

test('a fresh list returns at once and is re-probed in the background only after its TTL', async (t) => {
  let reply = [{ id: 'm-old', name: 'Old' }]
  let gate
  const { adapter, calls, updates, clock } = makeAdapter(t, {
    engines: {
      [ROUTE_A]: async () => {
        if (gate !== undefined) await gate.promise
        return reply
      },
    },
  })

  // Cold cache waits for the probe; later hot reads start nothing.
  const first = await adapter.readModels(ROUTE_A)
  assert.deepEqual(first.map(model => model.id), ['default', 'm-old'])
  assert.equal(calls.length, 1)
  assert.equal(updates.length, 1)
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  assert.equal(calls.length, 1, 'a fresh list starts no CLI')

  // Stale: the old list returns immediately while one background probe runs.
  clock.now += MODEL_CACHE_TTL_MS + 1
  reply = [{ id: 'm-new', name: 'New' }]
  gate = deferred()
  const stale = await adapter.readModels(ROUTE_A)
  assert.deepEqual(stale.map(model => model.id), ['default', 'm-old'])
  assert.equal(calls.length, 2, 'the expired route is re-probed in the background')
  // Another look while that probe is in flight merges and still answers at once.
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  assert.equal(calls.length, 2, 'concurrent reads merge onto the in-flight probe')
  gate.resolve()
  await until(async () => (await adapter.listModels(ROUTE_A)).some(model => model.id === 'm-new'), 'the refreshed model')
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-new'])
  assert.equal(updates.length, 2)
  assert.deepEqual(updates.at(-1).models.map(model => model.id), ['default', 'm-new'])

  // The refreshed list has a fresh TTL again.
  clock.now += 1_000
  await adapter.readModels(ROUTE_A)
  assert.equal(calls.length, 2)
})

test('identity invalidation keeps saved models unserved until a fresh listing', async (t) => {
  let listed = [{ id: 'm-a', name: 'A' }]
  const { adapter } = makeAdapter(t, {
    usedModels: () => ['m-a'],
    engines: { [ROUTE_A]: async () => listed },
  })
  adapter.modelCache.set(ROUTE_A, [{ provider: ROUTE_A, id: 'm-a', name: 'A' }])
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-a'])

  // A confirmed identity change drops the old list. The Bot still uses m-a,
  // but that old identity's saved model must not re-enter the catalog as served.
  adapter.dropModelCache(ROUTE_A)
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default'])

  // A targeted probe is not an authoritative listing: the old saved model stays out.
  listed = [{ id: 'm-b', name: 'B' }]
  await adapter.probeModels(ROUTE_A, 'm-a')
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-b'])

  // A fresh full listing establishes the new identity and clears the guard.
  await adapter.readModels(ROUTE_A, { refresh: true })
  assert.equal(adapter.identityInvalidated.has(ROUTE_A), false)
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-b'])
})

test('overlapping stale reads share one background revalidation', async (t) => {
  let reply = [{ id: 'm-old', name: 'Old' }]
  let versionCalls = 0
  const { adapter, calls, clock } = makeAdapter(t, {
    engines: { [ROUTE_A]: async () => reply },
  })
  await adapter.readModels(ROUTE_A)
  clock.now += MODEL_CACHE_TTL_MS + 1
  reply = [{ id: 'm-new', name: 'New' }]
  const beforeRefresh = async () => {
    versionCalls += 1
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const first = await adapter.readModels(ROUTE_A, { beforeRefresh })
  const second = await adapter.readModels(ROUTE_A, { beforeRefresh })
  assert.deepEqual(first.map(model => model.id), ['default', 'm-old'])
  assert.deepEqual(second.map(model => model.id), ['default', 'm-old'])
  await until(() => calls.length === 2, 'the single background probe')
  await until(() => adapter.modelFreshness.get(ROUTE_A)?.at >= clock.now, 'the refreshed freshness')
  assert.equal(versionCalls, 1, 'overlapping stale reads share one version check and revalidation')
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-new'])
})

test('a workspace refresh during an identity gate reports busy without a failure cooldown', async (t) => {
  const route = 'local-opencode'
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-ws-gate-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const { adapter } = makeAdapter(t, { engines: { [route]: async () => [{ id: 'm', name: 'M' }] } })
  await adapter.selectableModelsInWorkspace(route, cwd)
  const release = adapter.gateRoute(route)
  await assert.rejects(adapter.selectableModelsInWorkspace(route, cwd, { refresh: true }), { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`).failedAt, undefined, 'a gate does not start a failure cooldown')
  assert.deepEqual((await adapter.selectableModelsInWorkspace(route, cwd)).map(model => model.id), ['default', 'm'])
  release()
})

test('a workspace version revalidation keeps the last displayed list as the change baseline', async (t) => {
  const route = 'local-opencode'
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-ws-baseline-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  let reply = [{ id: 'old', name: 'Old' }]
  const { adapter } = makeAdapter(t, { engines: { [route]: async () => reply } })
  const events = []
  adapter.deps.rt.publishFeed = (...args) => events.push(args)
  await adapter.selectableModelsInWorkspace(route, cwd)
  events.length = 0
  const revision = adapter.workspaceModelRevisions.get(route) ?? 0
  reply = [{ id: 'new', name: 'New' }]
  const choices = await adapter.selectableModelsInWorkspace(route, cwd, {
    refresh: true,
    // A version re-check expires the cached probes before the new listing.
    beforeRefresh: async () => { adapter.workspaceModelProbes.delete(route) },
  })
  assert.deepEqual(choices.map(model => model.id), ['default', 'new'])
  assert.ok((adapter.workspaceModelRevisions.get(route) ?? 0) > revision, 'the refreshed list is announced')
  assert.deepEqual(events, [['live', {}]])
})

test('a hard identity invalidation bumps the workspace revision and drops cached choices', async (t) => {
  const route = 'local-opencode'
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-ws-invalidate-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const { adapter } = makeAdapter(t, { engines: { [route]: async () => [{ id: 'old', name: 'Old' }] } })
  const events = []
  adapter.deps.rt.publishFeed = (...args) => events.push(args)
  await adapter.selectableModelsInWorkspace(route, cwd)
  events.length = 0
  const revision = adapter.workspaceModelRevisions.get(route) ?? 0
  adapter.dropModelCache(route)
  assert.ok((adapter.workspaceModelRevisions.get(route) ?? 0) > revision)
  assert.deepEqual(events, [['live', {}]])
  assert.equal(adapter.workspaceModelProbes.get(route), undefined, 'the old identity workspace choices are gone')
})

test('a stale workspace SWR read announces its refreshed choices', async (t) => {
  const route = 'local-opencode'
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-ws-announce-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  let reply = [{ id: 'old', name: 'Old' }]
  const { adapter } = makeAdapter(t, {
    engines: {
      [route]: (options) => {
        options.publishWorkspaceModels?.(new Map(reply.map(model => [model.id, [{ id: 'low', name: 'Low' }]])))
        return reply
      },
    },
  })
  const events = []
  adapter.deps.rt.publishFeed = (...args) => events.push(args)
  assert.deepEqual((await adapter.selectableModelsInWorkspace(route, cwd)).map(model => model.id), ['default', 'old'])
  events.length = 0
  const revisionBefore = adapter.workspaceModelRevisions.get(route) ?? 0
  const cached = adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`)
  cached.at = 0
  reply = [{ id: 'new', name: 'New' }]
  assert.deepEqual((await adapter.selectableModelsInWorkspace(route, cwd)).map(model => model.id), ['default', 'old'], 'the stale list answers at once')
  await until(() => (adapter.workspaceModelRevisions.get(route) ?? 0) > revisionBefore, 'the workspace revision bump')
  assert.deepEqual(events, [['live', {}]])
  assert.deepEqual((await adapter.selectableModelsInWorkspace(route, cwd)).map(model => model.id), ['default', 'new'])
})

test('a warm probe failure keeps the old list and waits out a 60-second retry cooldown', async (t) => {
  let fail = false
  let reply = [{ id: 'm-old', name: 'Old' }]
  const { adapter, calls, clock } = makeAdapter(t, {
    engines: {
      [ROUTE_A]: async () => {
        if (fail) throw new Error('CLI failed')
        return reply
      },
    },
  })
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  clock.now += MODEL_CACHE_TTL_MS + 1
  fail = true
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  await until(() => calls.length === 2, 'the failed background probe')
  await until(() => adapter.modelFreshness.get(ROUTE_A)?.failedAt !== undefined, 'failure cooldown')
  await until(() => !adapter.probes.has(ROUTE_A), 'the failed probe teardown')
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])

  // Inside the cooldown a menu read does not keep re-launching the failing CLI.
  clock.now += MODEL_CACHE_FAILURE_RETRY_MS - 1_000
  await adapter.readModels(ROUTE_A)
  assert.equal(calls.length, 2)

  // Manual refresh skips TTL and cooldown and surfaces the failure while keeping the old list.
  fail = false
  reply = [{ id: 'm-new', name: 'New' }]
  const refreshed = await adapter.readModels(ROUTE_A, { refresh: true })
  assert.deepEqual(refreshed.map(model => model.id), ['default', 'm-new'])
  assert.equal(calls.length, 3)

  // Now a failing manual refresh keeps the last good list and reports an error.
  clock.now += MODEL_CACHE_TTL_MS + 1
  fail = true
  await assert.rejects(adapter.readModels(ROUTE_A, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-new'])
  await assert.rejects(adapter.readModels(ROUTE_A, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-new'])

  // An empty reply counts as a failure too and never clears the warm list.
  fail = false
  let empty = false
  const { adapter: emptyAdapter } = makeAdapter(t, {
    engines: { [ROUTE_B]: async () => (empty ? [] : [{ id: 'm-one', name: 'One' }]) },
  })
  assert.deepEqual((await emptyAdapter.readModels(ROUTE_B)).map(model => model.id), ['default', 'm-one'])
  empty = true
  await assert.rejects(emptyAdapter.readModels(ROUTE_B, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.deepEqual((await emptyAdapter.listModels(ROUTE_B)).map(model => model.id), ['default', 'm-one'])
})

test('a cold failure retries immediately and concurrent manual refreshes share one probe', async (t) => {
  let attempts = 0
  let gate
  const { adapter, calls } = makeAdapter(t, {
    engines: {
      [ROUTE_A]: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('not yet')
        if (gate !== undefined) await gate.promise
        return [{ id: 'm-real', name: 'Real' }]
      },
    },
  })
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default'])
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-real'])
  assert.equal(calls.length, 2, 'a cold failure is retryable at once')

  // Manual refresh skips the fresh TTL and merges two concurrent callers.
  gate = deferred()
  const one = adapter.readModels(ROUTE_A, { refresh: true })
  const two = adapter.readModels(ROUTE_A, { refresh: true })
  await until(() => calls.length === 3, 'the manual refresh probe')
  gate.resolve()
  const [a, b] = await Promise.all([one, two])
  assert.deepEqual(a.map(model => model.id), ['default', 'm-real'])
  assert.deepEqual(b.map(model => model.id), ['default', 'm-real'])
  assert.equal(calls.length, 3, 'concurrent manual refreshes merge')
})

test('a manual refresh waits for a legacy catalog probe, then starts its own independent probe', async (t) => {
  const legacy = deferred()
  const { adapter, calls } = makeAdapter(t, {
    usedModels: () => ['saved-only'],
    engines: { [ROUTE_A]: ({ refresh }) => refresh ? [{ id: 'fresh' }] : legacy.promise },
  })
  const passive = adapter.probeModels(ROUTE_A)
  await until(() => calls.length === 1)
  const manual = adapter.readModels(ROUTE_A, { refresh: true })
  assert.deepEqual(calls.map(call => call.options.refresh), [false])
  legacy.resolve([{ id: 'legacy' }])
  assert.deepEqual((await manual).map(model => model.id), ['default', 'fresh'])
  await passive
  assert.deepEqual(calls.map(call => call.options.refresh), [false, true])
})

test('live model notices do not cancel an independent refresh', async (t) => {
  for (const route of [ROUTE_A, 'local-opencode']) {
    const probe = deferred()
    const { adapter, calls, updates } = makeAdapter(t, {
      engines: { [route]: async ({ publishModels }) => {
        const models = await probe.promise
        publishModels?.(models)
        return models
      } },
    })
    adapter.observe({ route, cwd: '/first' }, { type: 'models', models: [{ id: 'old' }] })
    const refresh = adapter.readModels(route, { refresh: true })
    await until(() => calls.length === 1)
    adapter.observe({ route, cwd: '/second' }, { type: 'models', models: [{ id: 'live' }], liveModel: 'live' })
    probe.resolve([{ id: 'fresh' }])
    assert.deepEqual((await refresh).map(model => model.id), ['default', 'fresh'])
    assert.equal(updates.at(-1).models.at(-1).id, 'fresh')
    if (route === 'local-opencode') {
      assert.equal(adapter.modelCatalogCwds.get(route), '/first')
      assert.equal((await adapter.modelsInWorkspace(route, 'live', '/second'))[0].id, 'live')
    }
  }
})

test('a route gate or dispose blocks probing and publishing; a late old probe never wins', async (t) => {
  let reply = [{ id: 'm-old', name: 'Old' }]
  const { adapter, calls } = makeAdapter(t, {
    engines: { [ROUTE_A]: async () => reply, [ROUTE_B]: async () => [{ id: 'm-b', name: 'B' }] },
  })
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  const release = adapter.gateRoute(ROUTE_A)
  const before = calls.length
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  await assert.rejects(adapter.readModels(ROUTE_A, { refresh: true }), { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(calls.length, before, 'no CLI starts while the identity is switching')
  // Another route is unaffected by this gate.
  assert.deepEqual((await adapter.readModels(ROUTE_B, { refresh: true })).map(model => model.id), ['default', 'm-b'])
  release()

  // A refresh in flight when the cache is dropped must not overwrite the newer answer.
  const oldGate = deferred()
  const slow = makeAdapter(t, {
    engines: {
      [ROUTE_A]: async (_options, count) => {
        if (count === 1) {
          await oldGate.promise
          return [{ id: 'm-stale', name: 'Stale' }]
        }
        return [{ id: 'm-fresh', name: 'Fresh' }]
      },
    },
  })
  const pending = slow.adapter.readModels(ROUTE_A, { refresh: true })
  await until(() => slow.calls.length === 1, 'the first probe')
  slow.adapter.dropModelCache(ROUTE_A)
  const fresh = await slow.adapter.readModels(ROUTE_A, { refresh: true })
  assert.deepEqual(fresh.map(model => model.id), ['default', 'm-fresh'])
  oldGate.resolve()
  await assert.rejects(pending, { code: 'LOCAL_AGENT_BUSY' })
  assert.deepEqual((await slow.adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'm-fresh'], 'the late old probe must not repopulate the cache')
  assert.equal(slow.updates.some(update => update.models.some(model => model.id === 'm-stale')), false, 'stale evidence is never published')

  // Dispose blocks new work and publishing.
  const disposed = makeAdapter(t, { engines: { [ROUTE_A]: async () => [{ id: 'm-1' }] } })
  await disposed.adapter.readModels(ROUTE_A)
  const updatesBefore = disposed.updates.length
  await disposed.adapter.dispose()
  await assert.rejects(disposed.adapter.readModels(ROUTE_A, { refresh: true }), { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(disposed.updates.length, updatesBefore)
})

test('OpenCode targeted workspace probes keep their target and do not extend the catalog TTL; Claude stays static', async (t) => {
  const { adapter, calls, clock } = makeAdapter(t, {
    engines: {
      'local-opencode': async (options) => {
        const models = [{ id: 'op-model', name: 'Open Model', reasoning: { efforts: [{ id: 'high', name: 'high' }] } }]
        options.publishModels?.(models)
        return models
      },
      'local-claude-code': async () => ['default', 'opus', 'sonnet', 'haiku'].map(id => ({ id, name: id === 'default' ? 'CLI default' : id })),
    },
  })
  const now = clock.now
  const fresh = await adapter.readModels('local-opencode', { refresh: true })
  assert.deepEqual(fresh.map(model => model.id), ['default', 'op-model'])
  const refreshCall = calls.at(-1)
  assert.equal(refreshCall.options.target, undefined)
  assert.equal(refreshCall.options.refresh, true)
  assert.equal(adapter.modelFreshness.get('local-opencode')?.at, now)

  clock.now += 5_000
  const workspace = mkdtempSync(join(tmpdir(), 'dsb-ws-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const scoped = await adapter.modelsInWorkspace('local-opencode', 'op-model', workspace)
  assert.ok(scoped.some(model => model.id === 'op-model'))
  const workspaceCall = calls.at(-1)
  assert.equal(workspaceCall.options.target, 'op-model')
  assert.equal(workspaceCall.options.refresh, false)
  assert.equal(adapter.modelFreshness.get('local-opencode')?.at, now, 'a targeted probe does not renew the catalog TTL')

  // Claude Code's static list is filled once and never expires on TTL.
  const claudeCalls = () => calls.filter(entry => entry.route === 'local-claude-code').length
  await adapter.readModels('local-claude-code')
  await adapter.readModels('local-claude-code', { refresh: true })
  assert.equal(claudeCalls(), 1)
  clock.now += MODEL_CACHE_TTL_MS * 3
  assert.deepEqual((await adapter.readModels('local-claude-code')).map(model => model.id), ['default', 'opus', 'sonnet', 'haiku'])
  assert.equal(claudeCalls(), 1, 'Claude Code is never re-probed on TTL')
  adapter.expireModelCache('local-claude-code')
  await adapter.readModels('local-claude-code')
  assert.equal(claudeCalls(), 1)
  // Identity invalidation still resets the static list.
  adapter.dropModelCache('local-claude-code')
  await adapter.readModels('local-claude-code')
  assert.equal(claudeCalls(), 2)
})

test('Local agents Refresh expires lists without clearing them or starting CLIs', async (t) => {
  let reply = [{ id: 'm-old', name: 'Old' }]
  const { adapter, calls } = makeAdapter(t, { engines: { [ROUTE_A]: async () => reply } })
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'm-old'])
  adapter.expireModelCache(ROUTE_A)
  reply = [{ id: 'm-new', name: 'New' }]
  const during = await adapter.readModels(ROUTE_A)
  assert.deepEqual(during.map(model => model.id), ['default', 'm-old'], 'the old list is kept while re-probing')
  await until(async () => (await adapter.listModels(ROUTE_A)).some(model => model.id === 'm-new'), 'the background refresh')
  assert.equal(calls.length, 2)
})

test('expiry rejects an in-flight old catalog without losing the last good list', async (t) => {
  const oldProbe = deferred()
  const { adapter, calls, updates } = makeAdapter(t, { engines: {
    [ROUTE_A]: async (_options, attempt) => {
      if (attempt === 2) return oldProbe.promise
      return [{ id: attempt === 1 ? 'last-good' : 'new-version' }]
    },
  } })
  await adapter.readModels(ROUTE_A)
  const stale = adapter.readModels(ROUTE_A, { refresh: true })
  await until(() => calls.length === 2)
  adapter.expireModelCache(ROUTE_A)
  oldProbe.resolve([{ id: 'old-version' }])
  await assert.rejects(stale, { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(updates.length, 1)
  assert.deepEqual((await adapter.readModels(ROUTE_A)).map(model => model.id), ['default', 'last-good'])
  await until(() => updates.length === 2)
  assert.deepEqual(updates.at(-1).models.map(model => model.id), ['default', 'new-version'])
})

test('a successful listing removes delisted saved models from the selectable catalog', async (t) => {
  const { adapter, updates } = makeAdapter(t, {
    usedModels: () => ['saved-model'],
    engines: { [ROUTE_A]: async () => [{ id: 'listed-model' }] },
  })
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(model => model.id), ['default', 'saved-model'])
  await adapter.readModels(ROUTE_A, { refresh: true })
  for (const models of [await adapter.listModels(ROUTE_A), updates.at(-1).models]) {
    assert.deepEqual(models.map(model => model.id), ['default', 'listed-model'])
  }
  assert.equal((await adapter.resolveModel(ROUTE_A, 'saved-model')).id, 'saved-model')
})

test('an OpenCode refresh keeps other workspaces’ saved refs and distinguishes unknown efforts from empty', async (t) => {
  const route = 'local-opencode'
  const { adapter, updates } = makeAdapter(t, {
    usedModels: () => ['other-workspace-model'],
    hasProbedThoughtOptions: (_workspace, [model]) => model === 'confirmed-empty',
    engines: { [route]: async ({ publishModels }) => {
      const models = [{ id: 'uninspected' }, { id: 'confirmed-empty' }]
      publishModels(models)
      return models
    } },
  })
  await adapter.readModels(route, { refresh: true })
  const byId = new Map(updates.at(-1).models.map(model => [model.id, model]))
  assert.ok(byId.has('other-workspace-model'))
  assert.equal(byId.get('other-workspace-model').reasoning, undefined)
  assert.equal(byId.get('uninspected').reasoning, undefined)
  assert.deepEqual(byId.get('confirmed-empty').reasoning, { efforts: [] })
})

test('local-agent-models validates refresh strictly and reports manual failures', async (t) => {
  await refreshSearchDirs()
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  ENGINES['local-devin-cli'] = { ...saved['local-devin-cli'], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  t.after(() => {
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, save: async () => {} }
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  const seen = []
  let fail = false
  t.mock.method(LocalAgentAdapter.prototype, 'readModels', async function (route, options) {
    seen.push([route, options])
    if (fail) throw Object.assign(new Error('Could not refresh the models of this local agent.'), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
    return [{ provider: route, id: 'default', name: 'CLI default' }, { provider: route, id: 'm-one', name: 'One' }]
  })
  installLocalAgents(rt, { probeSignIn: async () => true, probeVersion: async () => ({ ok: true, version: 'devin 1.0.0' }) })
  await until(() => rt.isLocalAgentAvailable('local-devin-cli'), 'route registration')
  await assert.rejects(rt.localAgentsEndpoint('local-agent-models', { route: 'local-devin-cli', refresh: 'yes' }), /boolean/)
  assert.deepEqual(await rt.localAgentsEndpoint('local-agent-models', { route: 'nope' }), [])
  await assert.rejects(rt.localAgentsEndpoint('local-agent-models', { route: 'nope', refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  const value = await rt.localAgentsEndpoint('local-agent-models', { route: 'local-devin-cli', refresh: true })
  assert.deepEqual(value.map(model => model.id), ['default', 'm-one'])
  assert.equal(seen.at(-1)?.[0], 'local-devin-cli')
  assert.equal(seen.at(-1)?.[1]?.refresh, true)
  assert.equal(typeof seen.at(-1)?.[1]?.beforeRefresh, 'function')
  await rt.localAgentsEndpoint('local-agent-models', { route: 'local-devin-cli' })
  assert.deepEqual(seen.at(-1), ['local-devin-cli', { refresh: false }])
  fail = true
  await assert.rejects(rt.localAgentsEndpoint('local-agent-models', { route: 'local-devin-cli', refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
})

test('the endpoint sequences a CLI upgrade before manual and stale background probes', async (t) => {
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  const route = 'local-devin-cli'
  ENGINES[route] = { ...saved[route], command: process.execPath, commands: [process.execPath] }
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, save: async () => {} }
  let now = 1_000_000
  let version = '1.0.0'
  let versionResult
  let versionCalls = 0
  const modelCalls = []
  t.mock.method(LocalAgentAdapter.prototype, 'nowMs', () => now)
  t.mock.method(AcpEngine.prototype, 'listModels', async () => {
    modelCalls.push(version)
    return [{ id: version }]
  })
  installLocalAgents(rt, {
    findExecutable: () => process.execPath,
    refreshSearchDirs: async () => {},
    probeSignIn: async () => true,
    probeVersion: async () => {
      versionCalls += 1
      return versionResult === undefined ? { version } : versionResult.promise
    },
  })
  await rt.localAgentsEndpoint('local-agents')
  const read = async refresh => (await rt.localAgentsEndpoint('local-agent-models', { route, refresh })).map(model => model.id)
  assert.deepEqual(await read(false), ['default', '1.0.0'])
  assert.deepEqual(await read(false), ['default', '1.0.0'])
  assert.equal(versionCalls, 1, 'a fresh passive read does not check the version')
  for (const [refresh, next] of [[true, '2.0.0'], [false, '3.0.0']]) {
    const prev = version
    const baseline = versionCalls
    now += MODEL_CACHE_TTL_MS + 1
    version = next
    versionResult = deferred()
    const pending = read(refresh)
    if (!refresh) assert.deepEqual(await pending, ['default', prev])
    await until(() => versionCalls === baseline + 1)
    assert.equal(modelCalls.at(-1), prev, 'the new model probe has not started before the version check')
    versionResult.resolve({ version })
    if (refresh) assert.deepEqual(await pending, ['default', next])
    else await until(async () => (await llm.listModels(route)).some(model => model.id === next))
  }
  assert.deepEqual(modelCalls, ['1.0.0', '2.0.0', '3.0.0'])
})

test('local-agent-models returns only choices from the requested OpenCode folder without replacing the route catalog', async (t) => {
  await refreshSearchDirs()
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  const route = 'local-opencode'
  ENGINES[route] = { ...saved[route], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })
  const seen = []
  let teamEffort
  const rt = {
    ctx, state: { bots: { writer: { model: `${route}/other-folder` } }, localAgents: { custom: [], sessions: {} } },
    save: async () => {}, cleanWorkDir: async input => input ? '/work/other' : undefined, teamFolder: () => '/work/team',
  }
  t.mock.method(AcpEngine.prototype, 'listModels', async ({ cwd, refresh, publishWorkspaceModels }) => {
    if (!publishWorkspaceModels) return []
    seen.push([cwd, refresh])
    const id = cwd === '/work/team' ? 'current' : 'other-folder'
    publishWorkspaceModels(new Map([[id, []]]))
    return [{ id, ...(cwd === '/work/team' && teamEffort !== undefined ? { reasoning: { efforts: [{ id: teamEffort, name: teamEffort }] } } : {}) }]
  })
  installLocalAgents(rt, { probeSignIn: async () => true, probeVersion: async () => ({ ok: true, version: '1.0.0' }) })
  installModels(rt)
  await until(() => rt.isLocalAgentAvailable(route), 'route registration')
  const choices = body => rt.localAgentsEndpoint('local-agent-models', { route, ...body })
  await assert.rejects(choices({ workDir: false }), /workDir must be a string/)
  assert.deepEqual(await choices({ workDir: '' }), [{ id: 'default', name: 'CLI default' }, { id: 'current', reasoning: { efforts: [] } }])
  assert.deepEqual((await choices({ workDir: '/alias', refresh: true })).map(model => model.id), ['default', 'other-folder'])
  assert.deepEqual(seen, [['/work/team', false], ['/work/other', true]])
  assert.deepEqual((await choices({})).map(model => model.id), ['default', 'other-folder'])

  const ref = `${route}/current`
  await assert.rejects(rt.resolveEffort(ref, 'medium', { cwd: '/work/team' }), /no thinking levels/)
  teamEffort = 'medium'
  const refreshed = await choices({ workDir: '', refresh: true })
  assert.equal(refreshed.find(model => model.id === 'current').reasoning.efforts[0].id, 'medium')
  const reopened = await choices({ workDir: '' })
  assert.equal(reopened.find(model => model.id === 'current').reasoning.efforts[0].id, 'medium')
  const scope = { cwd: '/work/team' }
  assert.equal(await rt.resolveModel(ref, scope), ref)
  assert.equal(await rt.resolveEffort(ref, 'medium', scope), 'medium')
  assert.equal(await rt.resolveModel(`${route}/other-folder`, { cwd: '/work/other' }), `${route}/other-folder`)
  assert.deepEqual(seen, [['/work/team', false], ['/work/other', true], ['/work/team', true]])
})

test('OpenCode workspace probes without a registered team workspace run in defaultTeamFolder, never tmpdir', async (t) => {
  await refreshSearchDirs()
  const saved = { ...ENGINES }
  for (const key of Object.keys(ENGINES)) delete ENGINES[key]
  const route = 'local-opencode'
  ENGINES[route] = { ...saved[route], command: process.execPath, commands: [process.execPath], version: ['-v'] }
  const base = mkdtempSync(join(tmpdir(), 'dsb-default-ws-'))
  const defaultWs = join(base, 'future-workspace')
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => {
    rmSync(base, { recursive: true, force: true })
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const key of Object.keys(ENGINES)) delete ENGINES[key]
    Object.assign(ENGINES, saved)
  })
  const seen = []
  const rt = {
    ctx, home: base, state: { bots: {}, localAgents: { custom: [], sessions: {} } },
    save: async () => {}, cleanWorkDir: async input => input ? input : undefined,
    teamFolder: () => undefined, defaultTeamFolder: () => defaultWs,
  }
  t.mock.method(AcpEngine.prototype, 'listModels', async ({ cwd, publishWorkspaceModels }) => {
    seen.push(cwd)
    publishWorkspaceModels?.(new Map([['ws-model', []]]))
    return [{ id: 'ws-model' }]
  })
  installLocalAgents(rt, { probeSignIn: async () => true, probeVersion: async () => ({ ok: true, version: '1.0.0' }) })
  installModels(rt)
  await until(() => rt.isLocalAgentAvailable(route), 'route registration')

  const choices = await rt.localAgentsEndpoint('local-agent-models', { route, workDir: '' })
  assert.ok(choices.some(model => model.id === 'ws-model'))
  assert.equal(seen.at(-1), resolve(defaultWs), 'endpoint probes the default team workspace path')
  assert.equal(existsSync(defaultWs), true, 'probe folder is created before the CLI runs in it')

  const scoped = await rt.localAgentWorkspaceModels(route, 'uncached-model', undefined)
  assert.ok(Array.isArray(scoped))
  assert.ok(seen.length >= 2 && seen.every(cwd => cwd === resolve(defaultWs) && cwd !== tmpdir()), 'model validation also probes the default team workspace')
})

test('workspace-only OpenCode snapshots keep their last good list on both single-route and settings expiry', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  let model = 'first'
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: async ({ publishWorkspaceModels }) => {
      publishWorkspaceModels(new Map([[model, []]]))
      return [{ id: model }]
    } },
  })
  const listing = () => adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`)
  const choices = async () => (await adapter.selectableModelsInWorkspace(route, cwd)).map(entry => entry.id)
  const settled = async (id) => {
    await until(() => listing()?.choices?.some(entry => entry.id === id) === true, `the ${id} list`)
    return choices()
  }

  assert.deepEqual(await choices(), ['default', 'first'])
  assert.equal(adapter.modelCache.has(route), false)
  adapter.expireModelCache(route)
  assert.deepEqual(listing().choices.map(entry => entry.id), ['default', 'first'], 'a soft expiry keeps the list on screen')
  assert.equal(listing().at, undefined, 'and marks it stale')
  assert.equal(adapter.workspaceModelProbes.get(route).has(`${cwd}\u0000first`), false, 'its per-model thought levels go')
  assert.equal(calls.length, 1, 'invalidation does not start the CLI')
  model = 'second'
  assert.deepEqual(await choices(), ['default', 'first'], 'a stale list answers at once')
  assert.deepEqual(await settled('second'), ['default', 'second'])
  adapter.expireModelCaches()
  assert.deepEqual(listing().choices.map(entry => entry.id), ['default', 'second'])
  assert.equal(listing().at, undefined)
  assert.equal(calls.length, 2)
  model = 'third'
  assert.deepEqual(await choices(), ['default', 'second'])
  assert.deepEqual(await settled('third'), ['default', 'third'])
})

test('an expiry during an in-flight probe detaches it so the next read probes the new epoch', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  let reply = [{ id: 'old', name: 'Old' }]
  let hold
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: async () => {
      if (hold !== undefined) await hold.promise
      return reply
    } },
  })
  const listing = () => adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`)
  await adapter.selectableModelsInWorkspace(route, cwd)
  hold = deferred()
  reply = [{ id: 'new', name: 'New' }]
  const doomed = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  const refused = assert.rejects(doomed, { code: 'LOCAL_AGENT_BUSY' })
  await until(() => calls.length === 2, 'the refresh probe')
  // Settings -> Local agents Refresh lands while that CLI probe is still out.
  adapter.expireModelCache(route)
  assert.deepEqual(listing().choices.map(entry => entry.id), ['default', 'old'], 'the list on screen stays')
  assert.equal(listing().pending, undefined, 'the probe captured at the old epoch is detached')
  const after = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  assert.equal(calls.length, 3, 'the next read probes at the new epoch')
  hold.resolve()
  await refused
  assert.deepEqual((await after).map(entry => entry.id), ['default', 'new'])
  assert.deepEqual(listing().choices.map(entry => entry.id), ['default', 'new'])
})

test('a superseded cold workspace probe does not evict a newer active probe slot', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  const firstHold = deferred()
  const secondHold = deferred()
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: async (_options, attempt) => {
      if (attempt === 1) {
        await firstHold.promise
        return [{ id: 'old', name: 'Old' }]
      }
      await secondHold.promise
      return [{ id: 'new', name: 'New' }]
    } },
  })
  const listing = () => adapter.workspaceModelProbes.get(route)?.get(`${cwd}\u0000`)
  const first = adapter.selectableModelsInWorkspace(route, cwd, { refresh: false })
  await until(() => calls.length === 1, 'the cold workspace probe')
  // Soft expiry detaches the old-epoch probe while choices is still undefined.
  adapter.expireModelCache(route)
  const second = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  await until(() => calls.length === 2, 'the replacement probe at the new epoch')
  // Settling the superseded cold probe must leave the replacement probe's slot intact.
  firstHold.resolve()
  assert.deepEqual((await first).map(entry => entry.id), ['default'])
  assert.notEqual(listing()?.pending, undefined, 'the replacement probe keeps its slot')
  const joined = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  assert.equal(calls.length, 2, 'a concurrent caller coalesces onto the replacement probe')
  secondHold.resolve()
  assert.deepEqual((await second).map(entry => entry.id), ['default', 'new'])
  assert.deepEqual((await joined).map(entry => entry.id), ['default', 'new'])
  assert.equal(calls.length, 2)
})

test('a version check that expires the route keeps its own probe joinable', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  let reply = [{ id: 'old', name: 'Old' }]
  let hold
  const versionCheck = deferred()
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: async () => {
      if (hold !== undefined) await hold.promise
      return reply
    } },
  })
  const listing = () => adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`)
  await adapter.selectableModelsInWorkspace(route, cwd)
  hold = deferred()
  reply = [{ id: 'new', name: 'New' }]
  const background = adapter.selectableModelsInWorkspace(route, cwd, {
    refresh: true,
    // The CLI upgrade is found before this probe captures its epoch.
    beforeRefresh: async () => {
      await versionCheck.promise
      adapter.expireModelCache(route)
    },
  })
  versionCheck.resolve()
  await until(() => calls.length === 2, 'the background probe')
  assert.notEqual(listing().pending, undefined, 'a probe that captured no epoch keeps its slot')
  const manual = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  assert.equal(calls.length, 2, 'a manual refresh joins it instead of starting another probe')
  hold.resolve()
  assert.deepEqual((await background).map(entry => entry.id), ['default', 'new'])
  assert.deepEqual((await manual).map(entry => entry.id), ['default', 'new'])
  assert.equal(calls.length, 2)
})

test('a workspace probe cut short by a gate or a new identity reports busy without a cooldown', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  let hold
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: async () => {
      if (hold !== undefined) await hold.promise
      return [{ id: 'm', name: 'M' }]
    } },
  })
  await adapter.selectableModelsInWorkspace(route, cwd)
  const listing = () => adapter.workspaceModelProbes.get(route).get(`${cwd}\u0000`)

  hold = deferred()
  const gated = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  await until(() => calls.length === 2, 'the gated refresh probe')
  const release = adapter.gateRoute(route)
  hold.resolve()
  await assert.rejects(gated, { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(listing().failedAt, undefined, 'a gate mid-probe starts no failure cooldown')
  release()
  assert.deepEqual((await adapter.selectableModelsInWorkspace(route, cwd)).map(entry => entry.id), ['default', 'm'])

  hold = deferred()
  const bumped = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  await until(() => calls.length === 3, 'the re-identified refresh probe')
  adapter.bumpModelEpoch(route)
  hold.resolve()
  await assert.rejects(bumped, { code: 'LOCAL_AGENT_BUSY' })
  assert.equal(listing().failedAt, undefined, 'a new identity mid-probe starts no failure cooldown')
})

test('a passive OpenCode picker reopen preserves the last good choices when the CLI is unavailable', async (t) => {
  const route = 'local-opencode'
  const cwd = '/workspace'
  let failed = false
  const { adapter, calls, clock } = makeAdapter(t, {
    engines: { [route]: async ({ publishWorkspaceModels }) => {
      if (failed) throw new Error('temporarily unavailable')
      publishWorkspaceModels(new Map([['available', []]]))
      return [{ id: 'available' }]
    } },
  })
  const choices = await adapter.selectableModelsInWorkspace(route, cwd)
  failed = true
  const release = adapter.gateRoute(route)
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  release()
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  assert.equal(calls.length, 1, 'warm passive reads do not spawn another CLI')
  await assert.rejects(adapter.selectableModelsInWorkspace(route, cwd, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  assert.equal(calls.length, 2)
  clock.now += MODEL_CACHE_TTL_MS
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  await assert.rejects(adapter.selectableModelsInWorkspace(route, cwd, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.equal(calls.length, 3, 'manual refresh joins the independent background request')
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  assert.equal(calls.length, 3, 'failed background updates observe the retry cooldown')
  failed = false
  clock.now += MODEL_CACHE_FAILURE_RETRY_MS
  assert.deepEqual(await adapter.selectableModelsInWorkspace(route, cwd), choices)
  await adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  assert.equal(calls.length, 4, 'the stale workspace list gets another probe after the cooldown')
})

test('cold workspace listings share the same probe without weakening a forced refresh', async (t) => {
  const route = 'local-opencode'
  const cwd = '/repo'
  const passive = deferred()
  const forced = deferred()
  const { adapter, calls } = makeAdapter(t, {
    engines: { [route]: ({ refresh }) => refresh ? forced.promise : passive.promise },
  })
  const first = adapter.selectableModelsInWorkspace(route, cwd)
  const second = adapter.selectableModelsInWorkspace(route, cwd)
  const refresh = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  const anotherRefresh = adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })
  assert.deepEqual(calls.map(call => call.options.refresh), [false])
  passive.resolve([])
  assert.deepEqual((await first).map(model => model.id), ['default'])
  assert.deepEqual(await second, await first)
  await until(() => calls.length === 2)
  const reopened = adapter.selectableModelsInWorkspace(route, cwd)
  assert.deepEqual(calls.map(call => call.options.refresh), [false, true])
  forced.resolve([{ id: 'fresh' }])
  assert.deepEqual((await refresh).map(model => model.id), ['default', 'fresh'])
  assert.deepEqual(await anotherRefresh, await refresh)
  assert.deepEqual(await reopened, await refresh)
})

test('an unavailable local route reports forced-refresh failures without changing passive reads', async (t) => {
  const { adapter, calls } = makeAdapter(t)
  const removed = 'local-acp-removed-agent'
  assert.deepEqual(await adapter.readModels(removed), [])
  await assert.rejects(adapter.readModels(removed, { refresh: true }), { code: 'LOCAL_AGENT_MODELS_UNAVAILABLE' })
  assert.equal(calls.length, 0)
})

test('a successful refresh invalidates the target workspace probe cache while other workspaces stay isolated', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsb-ws-a-'))
  const other = mkdtempSync(join(tmpdir(), 'dsb-ws-b-'))
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  })
  let level = 'low'
  const calls = []
  let hold
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: () => ({
      async listModels({ workspace: probeWorkspace, target, publishModels, publishWorkspaceModels, refresh }) {
        calls.push({ workspace: probeWorkspace, target, refresh })
        if (target !== undefined) {
          const current = level
          if (hold !== undefined && probeWorkspace === workspace) await hold.promise
          const models = [{ id: target, name: target, reasoning: { efforts: [{ id: current, name: current }] } }]
          publishWorkspaceModels?.(new Map([[target, [{ id: current, name: current }]]]))
          return models
        }
        if (refresh) level = 'high'
        const models = [{ id: 'm', name: 'm', reasoning: { efforts: [{ id: level, name: level }] } }]
        publishModels?.(models)
        return models
      },
      async close() {},
      hasProbedThoughtOptions: () => false,
    }),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => workspace,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())
  const route = 'local-opencode'
  adapter.modelCatalogCwds.set(route, workspace)

  const before = await adapter.modelsInWorkspace(route, 'm', workspace)
  assert.equal(before[0].reasoning.efforts[0].id, 'low')
  const otherBefore = await adapter.modelsInWorkspace(route, 'm', other)
  assert.equal(otherBefore[0].reasoning.efforts[0].id, 'low')
  const otherCalls = calls.filter(call => call.workspace === other).length

  // An old workspace probe is still in flight when the catalog refresh lands.
  hold = deferred()
  adapter.workspaceModelProbes.get(route).delete(`${workspace}\u0000m`)
  const late = adapter.modelsInWorkspace(route, 'm', workspace)
  await until(() => calls.some(call => call.workspace === workspace && call.target === 'm' && calls.length >= 3), 'the late workspace probe')

  const refreshed = await adapter.readModels(route, { refresh: true })
  assert.deepEqual(refreshed.map(model => model.id), ['default', 'm'])
  assert.deepEqual(adapter.modelCache.get(route)?.find(model => model.id === 'm')?.reasoning, { efforts: [{ id: 'high', name: 'high' }] })
  assert.equal(adapter.workspaceModelProbes.get(route)?.has(`${workspace}\u0000m`), false, 'the target workspace cache is dropped on refresh')

  // The late old probe resolves with the pre-refresh level but must not refill the cache.
  hold.resolve()
  hold = undefined
  assert.equal((await late)[0].reasoning.efforts[0].id, 'low')
  assert.equal(adapter.workspaceModelProbes.get(route)?.has(`${workspace}\u0000m`), false)

  const after = await adapter.modelsInWorkspace(route, 'm', workspace)
  assert.equal(after[0].reasoning.efforts[0].id, 'high', 'the same workspace re-probes and sees the refreshed level')
  // The other workspace keeps its own cached probe untouched.
  assert.equal((await adapter.modelsInWorkspace(route, 'm', other))[0].reasoning.efforts[0].id, 'low')
  assert.equal(calls.filter(call => call.workspace === other).length, otherCalls, 'other workspaces stay isolated')
})

test('OpenCode workspace refresh leaves uninspected models without stale thinking levels', async (t) => {
  const route = 'local-opencode'
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-ws-refresh-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  let first = true
  const { adapter } = makeAdapter(t, {
    engines: {
      [route]: (options) => {
        if (first) {
          first = false
          options.publishWorkspaceModels?.(new Map([['alpha', [{ id: 'low', name: 'Low' }]], ['beta', [{ id: 'high', name: 'High' }]]]))
          return [
            { id: 'alpha', name: 'Alpha', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
            { id: 'beta', name: 'Beta', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          ]
        }
        options.publishWorkspaceModels?.(new Map([['alpha', [{ id: 'medium', name: 'Medium' }]]]))
        return [
          { id: 'alpha', name: 'Alpha', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } },
          { id: 'beta', name: 'Beta' },
        ]
      },
    },
  })
  const levels = models => models.filter(model => model.id !== 'default').map(model => [model.id, model.reasoning?.efforts?.[0]?.id])
  assert.deepEqual(levels(await adapter.selectableModelsInWorkspace(route, cwd)), [['alpha', 'low'], ['beta', 'high']])
  assert.deepEqual(levels(await adapter.selectableModelsInWorkspace(route, cwd, { refresh: true })), [['alpha', 'medium'], ['beta', undefined]], 'an uninspected model omits stale reasoning so useEfforts can probe it')
})

// ---------------------------------------------------------------------------
// ACP catalog replacement on refresh.

function acpPeerFor(worker, reply) {
  let sessions = 0
  const peer = new JsonRpcPeer(({ id, method }) => {
    const respond = response => peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id, ...response }))
    if (method === 'session/new') {
      reply.started?.resolve()
      const answer = () => {
        const sessionId = `${reply.name}-${++sessions}`
        respond({ result: {
          sessionId,
          ...(reply.modes === undefined ? {} : { modes: { availableModes: reply.modes } }),
          ...(reply.configOptions === undefined ? {} : { configOptions: reply.configOptions }),
          ...(reply.models === undefined ? {} : { models: { availableModels: reply.models } }),
        } })
        if (reply.notifyUpdate !== undefined) {
          // Simulate a CLI config notification arriving while the probe is open.
          worker.sessions.set('probe-session', { acpSessionId: sessionId, _peer: peer, configOptions: [], modes: [], push() {} })
          peer.handleLine(JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: reply.notifyUpdate } },
          }))
        }
      }
      if (reply.holdSession !== undefined) void reply.holdSession.then(answer)
      else answer()
    } else if (method === 'session/set_config_option' || method === 'session/set_model') {
      respond({ result: { configOptions: reply.configOptions ?? [] } })
    } else {
      respond({ error: { code: -32601, message: 'method not found' } })
    }
  })
  peer.notificationHandler = (method, params) => worker.onNotice(method, params, peer)
  worker.caps.mcpMode = 'http'
  worker.peer = peer
  worker.ensure = async () => peer
  return peer
}

const modelOption = ids => ({
  id: 'model',
  category: 'model',
  currentValue: ids[0],
  options: ids.map(id => ({ value: id, name: id.toUpperCase() })),
})
const modeOption = { id: 'mode', category: 'mode', currentValue: 'code', options: [{ value: 'code', name: 'Code' }] }
const rawModels = ids => ids.map(id => ({ modelId: id, name: id.toUpperCase(), _meta: { reasoningEfforts: [{ id: 'medium', name: 'medium' }] } }))

test('OpenCode workspace listings inspect current levels instead of borrowing the route catalog', async (t) => {
  const cwd = tmpdir()
  const configOptions = [modelOption(['alpha', 'beta'])]
  const oldOptions = new Map([['beta', [{ id: 'low', name: 'Low' }]]])
  const engine = new AcpEngine('local-opencode', { modelScopedThoughtLevels: true }, {})
  t.after(() => engine.close())
  engine.remember({ configOptions, modelThoughtOptions: oldOptions, modelThoughtWorkspace: cwd })
  assert.equal(engine.hasProbedThoughtOptions(cwd, ['beta']), true)
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async ({ previousThoughtOptions }) => ({
    configOptions,
    modelThoughtOptions: previousThoughtOptions ?? new Map([['beta', [{ id: 'medium', name: 'Medium' }]]]),
  }))
  const list = refresh => engine.listModels({ cwd, workspace: cwd, refresh, publishWorkspaceModels() {} })
  for (const refresh of [true, false]) {
    assert.equal((await list(refresh)).find(model => model.id === 'beta').reasoning.efforts[0].id, 'medium')
  }
  assert.equal(engine.catalog.modelThoughtOptions.get('beta')[0].id, 'low')
})

test('OpenCode catalog refresh carries previous thought options and re-walks listed models', async (t) => {
  const cwd = tmpdir()
  const oldOptions = new Map([['alpha', [{ id: 'low', name: 'Low' }]], ['gone', [{ id: 'low', name: 'Low' }]]])
  const engine = new AcpEngine('local-opencode', { modelScopedThoughtLevels: true }, {})
  t.after(() => engine.close())
  engine.remember({ configOptions: [modelOption(['alpha'])], modelThoughtOptions: oldOptions, modelThoughtWorkspace: cwd })
  let captured
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async (args) => {
    captured = args
    return {
      configOptions: [modelOption(['alpha', 'beta'])],
      models: { availableModels: rawModels(['alpha', 'beta']) },
      modelThoughtOptions: new Map([['alpha', [{ id: 'medium', name: 'Medium' }]], ['beta', [{ id: 'high', name: 'High' }]]]),
    }
  })
  const refreshed = await engine.listModels({ cwd, workspace: cwd, target: undefined, refresh: true })
  assert.equal(captured.refresh, true)
  assert.deepEqual(Array.from(captured.previousThoughtOptions?.keys() ?? []).sort(), ['alpha', 'gone'])
  assert.equal(captured.previousThoughtOptions.get('alpha')[0].id, 'low')
  assert.equal(engine.catalog.modelThoughtOptions.get('alpha')[0].id, 'medium')
  assert.equal(engine.catalog.modelThoughtOptions.has('gone'), false)
  assert.deepEqual(refreshed.map(model => model.id), ['alpha', 'beta'])
})

test('OpenCode thought option refresh re-walks listed models, keeps unvisited levels, and prunes delisted ids', async (t) => {
  const engine = new AcpEngine('local-opencode', { modelScopedThoughtLevels: true }, {})
  t.after(() => engine.close())
  const calls = []
  const peer = {
    request: async (method, params) => {
      calls.push([method, params.value])
      throw new Error('Request timed out')
    },
  }
  engine.peer = peer
  const reply = {
    sessionId: 'probe',
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'alpha', options: [{ value: 'alpha', name: 'A' }, { value: 'beta', name: 'B' }, { value: 'gamma', name: 'G' }] },
      { id: 'thought_level', category: 'thought_level', options: [{ value: 'fresh', name: 'Fresh' }] },
    ],
  }
  const previous = new Map([
    ['alpha', [{ id: 'low', name: 'Low' }]],
    ['beta', [{ id: 'old-beta', name: 'Old beta' }]],
    ['gamma', [{ id: 'high', name: 'High' }]],
    ['gone', [{ id: 'stale', name: 'Stale' }]],
  ])
  const result = await engine.probeThoughtOptions(peer, reply, { previousThoughtOptions: previous, refresh: true })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['session/set_config_option', 'beta'])
  assert.deepEqual(Array.from(result.get('alpha') ?? [], entry => entry.value ?? entry.id), ['fresh'])
  assert.deepEqual(Array.from(result.get('beta') ?? [], entry => entry.id), ['old-beta'])
  assert.deepEqual(Array.from(result.get('gamma') ?? [], entry => entry.id), ['high'])
  assert.equal(result.has('gone'), false)

  const incremental = await engine.probeThoughtOptions(peer, reply, { previousThoughtOptions: previous })
  assert.equal(calls.length, 1, 'a non-refresh probe skips ids already present in the previous map')
  assert.equal(incremental.has('gone'), true, 'a non-refresh probe keeps the previous map additive')
})

function acpRefreshEngine(t, replies) {
  const engine = new AcpEngine('local-acp-refresh-test', { name: 'Refresh ACP', cwdPerProcess: true }, {})
  const spawnWorker = engine.spawnWorker.bind(engine)
  const workers = []
  let index = 0
  t.mock.method(engine, 'spawnWorker', (...args) => {
    const worker = spawnWorker(...args)
    workers.push(worker)
    const reply = replies[index++]
    assert.ok(reply, 'unexpected extra probe worker')
    acpPeerFor(worker, reply)
    return worker
  })
  t.after(() => engine.close())
  engine.spawnedProbeWorkers = workers
  return engine
}

test('ACP refresh replaces the listed models so delisted ones leave while modes stay', async (t) => {
  const engine = acpRefreshEngine(t, [
    { name: 'first', modes: [{ id: 'code', name: 'Code' }, { id: 'chat', name: 'Chat' }], configOptions: [modeOption, modelOption(['alpha', 'beta'])], models: rawModels(['alpha', 'beta']) },
    { name: 'second', configOptions: [modelOption(['alpha', 'gamma'])], models: rawModels(['alpha', 'gamma']) },
  ])
  const cwd = tmpdir()
  const first = await engine.listModels({ cwd, workspace: undefined, target: undefined })
  assert.deepEqual(first.map(model => model.id), ['alpha', 'beta'])
  assert.deepEqual(engine.listed.modes.map(mode => mode.id), ['code', 'chat'])
  const refreshed = await engine.listModels({ cwd, workspace: undefined, target: undefined, refresh: true })
  assert.deepEqual(refreshed.map(model => model.id), ['alpha', 'gamma'])
  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['alpha', 'gamma'], 'a delisted model leaves the catalog')
  assert.deepEqual(engine.listed.modes.map(mode => mode.id), ['code', 'chat'], 'modes kept for session resumes')
  assert.equal(engine.listed.configOptions.find(option => option.id === 'model')?.options.some(option => option.value === 'beta'), false)
})

test('ACP replaceModels drops delisted synthetic effort entries and only enriches ids still listed', (t) => {
  const engine = new AcpEngine('local-acp-synthetic-refresh', { name: 'Synthetic Refresh' }, {})
  t.after(() => engine.close())
  const modelOpt = (id, options) => ({
    id: 'model', category: 'model', name: 'Model', currentValue: id,
    options: options.map(value => ({ value, name: value })),
  })
  const thoughtOpt = current => ({
    id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: current,
    options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }],
  })
  // Live notices synthesize effort entries for models the CLI catalog never listed.
  engine.remember({ configOptions: [modelOpt('gone', ['gone']), thoughtOpt('high')] })
  engine.remember({ configOptions: [modelOpt('kept', ['gone', 'kept']), thoughtOpt('high')] })
  assert.equal(engine.listed.models.filter(entry => entry._meta?.syntheticBaseEntry === true).length, 2)

  engine.remember({
    configOptions: [modelOpt('kept', ['kept', 'native'])],
    models: {
      availableModels: [
        { modelId: 'kept', name: 'Kept Fresh' },
        { modelId: 'native', name: 'Native Fresh', _meta: { reasoningEfforts: [{ id: 'medium', name: 'medium' }] } },
      ],
    },
  }, { replaceModels: true })

  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['kept', 'native'], 'delisted synthetic model does not survive')
  const kept = engine.listed.models[0]
  assert.equal(kept._meta.syntheticBaseEntry, undefined)
  assert.deepEqual(kept._meta.reasoningEfforts.map(e => e.id), ['low', 'high'], 'kept id receives synthetic effort metadata')
  assert.deepEqual(engine.listed.models[1]._meta.reasoningEfforts.map(e => e.id), ['medium'], 'fresh native effort list is never overwritten')
  // Even the configBases.length === 0 fallback cannot surface a dropped synthetic id.
  const parsed = engine.modelsFromListing({ configOptions: [], models: { availableModels: engine.listed.models } })
  assert.deepEqual(parsed.map(model => model.id), ['kept', 'native'])
})

test('ACP refresh failure or empty evidence keeps the previous catalog and thinking levels', async (t) => {
  const engine = acpRefreshEngine(t, [
    { name: 'first', modes: [{ id: 'code', name: 'Code' }], configOptions: [modeOption, modelOption(['alpha', 'beta'])], models: rawModels(['alpha', 'beta']) },
    { name: 'empty', configOptions: [modeOption], models: [] },
  ])
  const cwd = tmpdir()
  await engine.listModels({ cwd, workspace: undefined, target: undefined })
  const refreshed = await engine.listModels({ cwd, workspace: undefined, target: undefined, refresh: true })
  assert.deepEqual(refreshed, [])
  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['alpha', 'beta'])
  assert.deepEqual(engine.listed.modes.map(mode => mode.id), ['code'])
})

test('ACP refresh keeps newer live session evidence that landed while the probe was running', async (t) => {
  const held = deferred()
  const started = deferred()
  const engine = acpRefreshEngine(t, [
    { name: 'first', modes: [{ id: 'code', name: 'Code' }], configOptions: [modeOption, modelOption(['alpha', 'beta'])], models: rawModels(['alpha', 'beta']) },
    {
      name: 'second',
      configOptions: [modeOption, modelOption(['alpha'])],
      models: rawModels(['alpha']),
      holdSession: held.promise,
      started,
    },
  ])
  const cwd = tmpdir()
  await engine.listModels({ cwd, workspace: undefined, target: undefined })
  const refreshing = engine.listModels({ cwd, workspace: undefined, target: undefined, refresh: true })
  await started.promise
  // A live session reports a newer model while the refresh probe is still open.
  engine.remember({
    configOptions: [modeOption, modelOption(['alpha', 'beta', 'live-only'])],
    models: { availableModels: rawModels(['alpha', 'beta', 'live-only']) },
  })
  held.resolve()
  const refreshed = await refreshing
  assert.ok(refreshed.some(model => model.id === 'live-only'), 'newer live evidence is preserved')
  assert.ok(refreshed.some(model => model.id === 'alpha'))
})

test('an isolated cwdPerProcess probe worker cannot write a live config notice into the parent catalog', async (t) => {
  const engine = acpRefreshEngine(t, [
    { name: 'first', modes: [{ id: 'code', name: 'Code' }], configOptions: [modeOption, modelOption(['alpha', 'beta'])], models: rawModels(['alpha', 'beta']) },
    {
      name: 'second',
      configOptions: [modeOption, modelOption(['alpha'])],
      models: rawModels(['alpha']),
      notifyUpdate: [modeOption, modelOption(['alpha', 'beta', 'leaked'])],
    },
  ])
  const cwd = tmpdir()
  await engine.listModels({ cwd, workspace: undefined, target: undefined })
  const writeBefore = engine.catalog.writeEpoch
  const refreshed = await engine.listModels({ cwd, workspace: undefined, target: undefined, refresh: true })
  assert.ok(engine.spawnedProbeWorkers.every(worker => worker.onListedUpdate === undefined), 'probe workers must not carry onListedUpdate')
  assert.deepEqual(refreshed.map(model => model.id), ['alpha'], 'the refresh still replaces the delisted model')
  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['alpha'])
  assert.deepEqual(engine.listed.configOptions.find(option => option.id === 'model')?.options.map(option => option.value), ['alpha'])
  assert.ok(engine.catalog.writeEpoch >= writeBefore)
})

test('a plain ACP refresh with a concurrent live write and an empty probe returns [] without touching the live catalog', async (t) => {
  const live = () => ({
    configOptions: [modeOption, modelOption(['alpha', 'beta', 'live-only'])],
    models: { availableModels: rawModels(['alpha', 'beta', 'live-only']) },
  })
  const engine = new AcpEngine('local-acp-plain-refresh', { name: 'Plain ACP' }, {})
  t.after(() => engine.close())
  engine.remember({
    modes: { availableModes: [{ id: 'code', name: 'Code' }] },
    configOptions: [modeOption, modelOption(['alpha', 'beta'])],
    models: { availableModels: rawModels(['alpha', 'beta']) },
  })
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async function () {
    assert.notEqual(this, engine, 'the parent engine must not be the probe')
    // A live session reports newer models while the refresh probe is open.
    engine.remember(live())
    return { sessionId: 'probe-empty', configOptions: [modeOption], models: { availableModels: [] } }
  })
  const refreshed = await engine.listModels({ cwd: tmpdir(), workspace: undefined, target: undefined, refresh: true })
  assert.deepEqual(refreshed, [], 'an empty refresh probe must fail even when a live write made the epoch stale')
  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['alpha', 'beta', 'live-only'])
  assert.ok(engine.listed.configOptions.find(option => option.id === 'model')?.options.some(option => option.value === 'live-only'))
})

test('a model-scoped refresh with a concurrent live write and an empty probe returns [] and publishes nothing', async (t) => {
  const live = () => ({
    configOptions: [modeOption, modelOption(['alpha', 'beta', 'live-only'])],
    models: { availableModels: rawModels(['alpha', 'beta', 'live-only']) },
  })
  const engine = new AcpEngine('local-acp-scoped-refresh', { name: 'Scoped ACP', modelScopedThoughtLevels: true }, {})
  t.after(() => engine.close())
  engine.remember({
    modes: { availableModes: [{ id: 'code', name: 'Code' }] },
    configOptions: [modeOption, modelOption(['alpha', 'beta'])],
    models: { availableModels: rawModels(['alpha', 'beta']) },
  })
  const published = []
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async function () {
    assert.notEqual(this, engine, 'the parent engine must not be the probe')
    engine.remember(live())
    return { sessionId: 'probe-empty', configOptions: [modeOption], models: { availableModels: [] } }
  })
  const refreshed = await engine.listModels({
    cwd: tmpdir(),
    workspace: tmpdir(),
    target: undefined,
    refresh: true,
    publishModels: (models) => { published.push(models); return true },
  })
  assert.deepEqual(refreshed, [], 'an empty refresh probe must not fall back to the old/live list')
  assert.equal(published.length, 0, 'a failed refresh must not publish the old/live list to the adapter')
  assert.deepEqual(engine.listed.models.map(entry => entry.modelId), ['alpha', 'beta', 'live-only'])
  assert.ok(engine.listed.configOptions.find(option => option.id === 'model')?.options.some(option => option.value === 'live-only'))
})

test('a model-scoped refresh publishes both newly probed and concurrent live models', async (t) => {
  const reply = ids => ({
    configOptions: [modeOption, modelOption(ids)],
    models: { availableModels: rawModels(ids) },
  })
  const engine = new AcpEngine('local-acp-scoped-refresh', { name: 'Scoped ACP', modelScopedThoughtLevels: true }, {})
  t.after(() => engine.close())
  engine.remember(reply(['alpha']))
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async () => {
    engine.remember(reply(['alpha', 'live-only']))
    return reply(['alpha', 'fresh-only'])
  })
  const published = []
  const refreshed = await engine.listModels({
    cwd: tmpdir(),
    workspace: tmpdir(),
    refresh: true,
    publishModels: models => published.push(models),
  })
  assert.deepEqual(refreshed.map(model => model.id).sort(), ['alpha', 'fresh-only', 'live-only'])
  assert.deepEqual(published, [refreshed])
})

// ---------------------------------------------------------------------------
// Narrow host catalog sync and modelsKey.

test('updateLocalAgentCatalog replaces only its route and reports whether the visible list changed', async () => {
  const localModels = {
    [ROUTE_A]: [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }, { provider: ROUTE_A, id: 'old', name: 'Old' }],
  }
  const otherCalls = []
  const ctx = {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: ROUTE_A, name: 'Refresh A' }],
      listModels: async (provider) => {
        if (provider === ROUTE_A) return localModels[ROUTE_A]
        otherCalls.push(provider)
        return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }]
      },
      resolveModelInfo: async () => ({}),
    },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state: { bots: { b: { id: 'b', model: `${ROUTE_A}/old`, appliedModel: `${ROUTE_A}/old` } } },
    isLocalAgentRoute: route => route === ROUTE_A,
    isLocalAgentAvailable: route => route === ROUTE_A,
    isLocalAgentRef: ref => ref.startsWith(`${ROUTE_A}/`),
    localAgentModels: async () => [],
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  await rt.catalog({ fresh: true })
  assert.deepEqual(rt.cachedCatalog().filter(entry => entry.provider === ROUTE_A).map(entry => entry.id), ['default', 'old'])
  const otherBefore = otherCalls.length

  // Same list: no change, no feed trigger.
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, localModels[ROUTE_A]), false)
  // Renamed and added models replace the route's entries in place.
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, [
    { provider: ROUTE_A, id: 'default', name: 'CLI default' },
    { provider: ROUTE_A, id: 'old', name: 'Old Renamed', inputModalities: ['text', 'image'] },
    { provider: ROUTE_A, id: 'new', name: 'New' },
  ]), true)
  const entries = rt.cachedCatalog().filter(entry => entry.provider === ROUTE_A)
  assert.deepEqual(entries.map(entry => [entry.id, entry.name]), [['default', 'CLI default'], ['old', 'Old Renamed'], ['new', 'New']])
  assert.deepEqual(entries.find(entry => entry.id === 'old').input, ['text', 'image'])
  assert.equal(otherCalls.length, otherBefore, 'another provider is never listed again')

  // An unknown model re-asks only that route once and can resolve a new model.
  rt.localAgentModels = async (route, options) => {
    assert.equal(route, ROUTE_A)
    assert.deepEqual(options, { refresh: true })
    return [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }, { provider: ROUTE_A, id: 'fresh', name: 'Fresh' }]
  }
  assert.equal(await rt.resolveModel(`${ROUTE_A}/fresh`), `${ROUTE_A}/fresh`)
})

test('updateLocalAgentCatalog purges an unregistered route instead of writing a ghost CLI default', async () => {
  let providers = [{ id: 'deepseek', name: 'DeepSeek' }, { id: ROUTE_A, name: 'Refresh A' }]
  const ctx = {
    llm: {
      listProviders: () => providers,
      listModels: async (provider) => provider === ROUTE_A
        ? [{ id: 'default', name: 'CLI default' }, { id: 'old', name: 'Old' }]
        : [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
      resolveModelInfo: async () => ({}),
    },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state: { bots: {} },
    isLocalAgentRoute: route => route === ROUTE_A,
    isLocalAgentAvailable: () => true,
    isLocalAgentRef: ref => ref.startsWith(`${ROUTE_A}/`),
    localAgentModels: async () => [],
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  await rt.catalog({ fresh: true })
  assert.deepEqual(rt.cachedCatalog().filter(entry => entry.provider === ROUTE_A).map(entry => entry.id), ['default', 'old'])
  providers = [{ id: 'deepseek', name: 'DeepSeek' }]
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }]), true)
  assert.deepEqual(rt.cachedCatalog().filter(entry => entry.provider === ROUTE_A), [])
})

test('renaming a custom agent keeps cached models while a launch change drops them', async (t) => {
  const dropped = []
  const original = LocalAgentAdapter.prototype.dropModelCache
  t.mock.method(LocalAgentAdapter.prototype, 'dropModelCache', function (route) {
    dropped.push(route)
    return original.call(this, route)
  })
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  ENGINES['local-devin-cli'] = { ...saved['local-devin-cli'], command: process.execPath, commands: [process.execPath] }
  t.after(() => {
    for (const route of Object.keys(ENGINES)) delete ENGINES[route]
    Object.assign(ENGINES, saved)
  })
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom: [{ id: 'mycli', name: 'My CLI', command: 'node', args: [] }], sessions: {} } },
    save: async () => {},
  }
  t.after(async () => { await ctx.dispose(); await owner.fiber.dispose() })
  installLocalAgents(rt, { probeSignIn: async () => true, probeVersion: async () => ({ ok: true, version: '1.0.0' }) })
  const route = 'local-acp-mycli'
  await until(() => rt.isLocalAgentAvailable(route), 'custom route registration')
  await rt.localAgentsEndpoint('local-agent-update', { id: 'mycli', name: 'Renamed' })
  assert.deepEqual(dropped, [], 'renaming does not drop cached models')
  await rt.localAgentsEndpoint('local-agent-update', { id: 'mycli', args: ['--flag'] })
  assert.ok(dropped.includes(route), 'changing the launch drops cached models')
})

test('a successful narrow sync clears thinking levels the CLI no longer reports', async () => {
  const ctx = {
    llm: {
      listProviders: () => [{ id: ROUTE_A, name: 'Refresh A' }],
      listModels: async () => [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }, { provider: ROUTE_A, id: 'm', name: 'M' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high', name: 'high' }] } }),
    },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state: { bots: { b: { id: 'b', model: `${ROUTE_A}/m`, appliedModel: `${ROUTE_A}/m` } } },
    readOnly: () => 'Another host owns this state',
    isLocalAgentRoute: route => route === ROUTE_A,
    isLocalAgentAvailable: () => true,
    isLocalAgentRef: ref => ref.startsWith(`${ROUTE_A}/`),
    localAgentModels: async () => [],
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  await rt.catalog({ fresh: true })
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.ref === `${ROUTE_A}/m`)?.reasoning, { efforts: [{ id: 'high', name: 'high' }] })

  // The fresh list still lists m but reports no reasoning: the levels were revoked.
  const withoutReasoning = [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }, { provider: ROUTE_A, id: 'm', name: 'M' }]
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, withoutReasoning), true)
  assert.equal(rt.cachedCatalog().find(entry => entry.ref === `${ROUTE_A}/m`)?.reasoning, undefined)
  // The same fresh list again is a no-op, so no repeated live feed is sent.
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, withoutReasoning), false)

  // New reasoning evidence replaces the cleared value and is visible as a change.
  const withNewReasoning = [withoutReasoning[0], { ...withoutReasoning[1], reasoning: { efforts: [{ id: 'low', name: 'low' }] } }]
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, withNewReasoning), true)
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.ref === `${ROUTE_A}/m`)?.reasoning, { efforts: [{ id: 'low', name: 'low' }] })

  const unused = { id: 'unused', reasoning: { efforts: [{ id: 'low', name: 'low' }] } }
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, [...withNewReasoning, unused]), true)
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.id === 'unused')?.reasoning, unused.reasoning)
})

function stateWithModel(model) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Writer', role: 'Writer', instructions: '', createdAt: 1, model } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

async function startHostWithLocalProvider(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-refresh-host-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(stateWithModel(`${ROUTE_A}/named`)))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const fake = fakeContext()
  let local = [{ id: 'named', name: 'Named' }]
  const llm = {
    listProviders: () => [{ id: ROUTE_A, name: 'Refresh A' }],
    listModels: async () => local,
    resolveModelInfo: async () => ({}),
  }
  root.provide('events', fake.events)
  root.provide('tools', fake.tools)
  root.provide('systemPrompt', fake.systemPrompt)
  root.provide('connection', fake.connection)
  root.provide('llm', llm)
  root.provide('workspaceRegistry', { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} })
  root.provide('sessionController', {
    create: async () => ({ sessionId: 's1' }),
    resolveAgent: async id => ({ agent: { session: { id, seq: 1 }, followup() {}, status: 'idle' } }),
    selectModel: async () => {},
    prompt: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('sessions', { flush: async () => {} })
  let rt
  await root.plugin((sub) => { rt = createRuntime(sub, { home }) })
  rt.isLocalAgentRef = ref => ref.startsWith(`${ROUTE_A}/`)
  rt.isLocalAgentRoute = route => route === ROUTE_A
  rt.isLocalAgentAvailable = () => true
  return { rt, setLocal: (next) => { local = next } }
}

test('modelsKey carries host workspace model revisions', async (t) => {
  const { rt } = await startHostWithLocalProvider(t)
  let workspace = 'w1'
  rt.localAgentWorkspaceModelsKey = () => workspace
  const first = await rt.channelCall('state', {})
  assert.equal(first.ok, true, JSON.stringify(first))
  workspace = 'w2'
  const second = await rt.channelCall('state', { since: first.value.revision, models: first.value.modelsKey })
  assert.notEqual(second.value.modelsKey, first.value.modelsKey, 'a workspace refresh reaches an open client')
})

test('modelsKey follows a renamed local-agent model under the same revision', async (t) => {
  const { rt, setLocal } = await startHostWithLocalProvider(t)
  // Let the startup state sync settle so the baseline revision is stable.
  await rt.channelCall('state', {})
  await new Promise(resolve => setTimeout(resolve, 150))
  const first = await rt.channelCall('state', {})
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.models.find(entry => entry.ref === `${ROUTE_A}/named`)?.name, 'Named')
  const changed = await rt.updateLocalAgentCatalog(ROUTE_A, [{ provider: ROUTE_A, id: 'named', name: 'Named Again' }])
  assert.equal(changed, true)
  setLocal([{ id: 'named', name: 'Named Again' }])
  const second = await rt.channelCall('state', { since: first.value.revision, models: first.value.modelsKey })
  assert.equal(second.value.revision, first.value.revision)
  assert.notEqual(second.value.modelsKey, first.value.modelsKey, 'a name-only change must be visible to open menus')
  assert.equal(second.value.models.find(entry => entry.ref === `${ROUTE_A}/named`)?.name, 'Named Again')
})

test('live model notices cannot resurrect a hard-invalidated identity or mark a cold cache fresh', async (t) => {
  const { adapter, calls } = makeAdapter(t, {
    engines: { [ROUTE_A]: async () => [{ id: 'fresh-id', name: 'Fresh' }] },
  })
  // Partial live discovery on a cold cache stores a hint without stamping freshness.
  assert.equal(adapter.recordDiscoveredModels(ROUTE_A, [{ id: 'partial-live', name: 'Partial' }]), true)
  assert.equal(adapter.modelFreshness.get(ROUTE_A)?.at, undefined, 'live notice must not stamp catalog freshness')
  const hinted = await adapter.readModels(ROUTE_A)
  assert.deepEqual(hinted.map(m => m.id), ['default', 'partial-live'])
  await until(() => calls.length === 1, 'authoritative background probe starts for un-stamped live hint')
  await until(async () => (await adapter.listModels(ROUTE_A)).some(m => m.id === 'fresh-id'), 'authoritative probe replaces partial hint')

  // After a hard identity drop, an old live session notice must be ignored completely.
  adapter.dropModelCache(ROUTE_A)
  assert.equal(adapter.recordDiscoveredModels(ROUTE_A, [{ id: 'old-identity-model', name: 'Old' }]), false)
  assert.deepEqual((await adapter.listModels(ROUTE_A)).map(m => m.id), ['default'])
  assert.equal(adapter.modelFreshness.get(ROUTE_A)?.at, undefined)
})

test('Claude Code clears identityInvalidated after its static probe so saved refs remain usable', async (t) => {
  const savedRef = 'claude-opus-4-6'
  const { adapter } = makeAdapter(t, {
    usedModels: route => (route === 'local-claude-code' ? [savedRef] : []),
    engines: {
      'local-claude-code': async () => [
        { id: 'opus', name: 'Opus' },
        { id: 'sonnet', name: 'Sonnet' },
        { id: 'haiku', name: 'Haiku' },
      ],
    },
  })
  await adapter.readModels('local-claude-code')
  assert.ok((await adapter.listModels('local-claude-code')).some(m => m.id === savedRef))

  adapter.dropModelCache('local-claude-code')
  assert.equal((await adapter.listModels('local-claude-code')).some(m => m.id === savedRef), false, 'unserved while invalidated')

  await adapter.readModels('local-claude-code')
  assert.ok((await adapter.listModels('local-claude-code')).some(m => m.id === savedRef), 'saved Claude model returns after static probe')
})

test('catalog refresh notifies open workspace listings and blocks stale in-flight workspace probes', async (t) => {
  const route = 'local-opencode'
  const cwdA = mkdtempSync(join(tmpdir(), 'dsb-ws-inv-a-'))
  const cwdB = mkdtempSync(join(tmpdir(), 'dsb-ws-inv-b-'))
  t.after(() => {
    rmSync(cwdA, { recursive: true, force: true })
    rmSync(cwdB, { recursive: true, force: true })
  })
  let level = 'low'
  let holdWorkspaceProbe
  const events = []
  const { adapter, clock } = makeAdapter(t, {
    engines: {
      [route]: async (options) => {
        if (options.publishWorkspaceModels !== undefined) {
          const captured = level
          if (holdWorkspaceProbe !== undefined && options.workspace === cwdA) await holdWorkspaceProbe.promise
          options.publishWorkspaceModels(new Map([['alpha', [{ id: captured, name: captured }]]]))
          return [{ id: 'alpha', name: 'Alpha', reasoning: { efforts: [{ id: captured, name: captured }] } }]
        }
        level = 'high'
        const list = [{ id: 'alpha', name: 'Alpha', reasoning: { efforts: [{ id: 'high', name: 'high' }] } }]
        options.publishModels?.(list)
        return list
      },
    },
  })
  adapter.deps.rt.publishFeed = (topic, data) => events.push([topic, data])

  // Warm both workspaces independently.
  await adapter.selectableModelsInWorkspace(route, cwdA)
  await adapter.selectableModelsInWorkspace(route, cwdB)
  const keyABefore = adapter.workspaceModelKeys(cwdA)[route] ?? { revision: 0, drop: 0 }
  const keyBBefore = adapter.workspaceModelKeys(cwdB)[route] ?? { revision: 0, drop: 0 }

  // SWR change in cwdB only bumps cwdB's revision, not cwdA's (and never drop).
  clock.now += MODEL_CACHE_TTL_MS + 1
  level = 'medium'
  await adapter.selectableModelsInWorkspace(route, cwdB)
  await until(() => (adapter.workspaceModelKeys(cwdB)[route]?.revision ?? 0) > keyBBefore.revision, 'cwdB revision bump')
  assert.equal(adapter.workspaceModelKeys(cwdA)[route]?.revision ?? 0, keyABefore.revision, 'cwdB SWR must not bump cwdA key')
  assert.equal(adapter.workspaceModelKeys(cwdB)[route]?.drop ?? 0, 0, 'non-identity SWR must not bump drop')

  // Start an in-flight cold workspace probe for cwdA, then land a route-wide catalog refresh.
  adapter.workspaceModelProbes.get(route)?.delete(`${cwdA}\u0000`)
  holdWorkspaceProbe = deferred()
  const inflight = adapter.selectableModelsInWorkspace(route, cwdA)
  await until(() => adapter.workspaceModelProbes.get(route)?.get(`${cwdA}\u0000`)?.pending !== undefined, 'in-flight cwdA probe')

  events.length = 0
  // Populate cwdA listing first? No, test catalog refresh clearing cwdB listing notifies immediately.
  const revBBeforeCat = adapter.workspaceModelKeys(cwdB)[route].revision
  await adapter.readModels(route, { refresh: true })
  assert.ok(adapter.workspaceModelKeys(cwdB)[route].revision > revBBeforeCat, 'catalog refresh bumps invalidated workspace revision')
  assert.ok(events.some(([topic]) => topic === 'live'), 'catalog refresh publishes live feed for invalidated workspace')

  // Now let the pre-refresh in-flight cwdA probe finish: it must NOT commit stale choices into cache.
  holdWorkspaceProbe.resolve()
  holdWorkspaceProbe = undefined
  await inflight
  assert.equal(adapter.workspaceModelProbes.get(route)?.get(`${cwdA}\u0000`)?.choices, undefined, 'pre-refresh workspace probe must not write back stale choices')

  // Next read probes fresh post-refresh high level.
  const freshA = await adapter.selectableModelsInWorkspace(route, cwdA)
  assert.equal(freshA.find(m => m.id === 'alpha')?.reasoning?.efforts?.[0]?.id, 'high')
})

test('confirmed empty reasoning stays absent on listModels/probeModels while syncDiscoveredModels and readCatalog project identical entries without flapping', async (t) => {
  const { adapter, updates } = makeAdapter(t, {
    engines: { [ROUTE_A]: async () => [{ id: 'plain', name: 'Plain' }] },
  })
  await adapter.readModels(ROUTE_A)
  const listed = await adapter.listModels(ROUTE_A)
  assert.equal(listed.find(m => m.id === 'plain')?.reasoning, undefined, 'listModels/probeModels keep reasoning undefined for tierless models')
  assert.deepEqual(updates.at(-1).models.find(m => m.id === 'plain')?.reasoning, { efforts: [] }, 'syncDiscoveredModels projects confirmed empty reasoning')

  const ctx = {
    llm: {
      listProviders: () => [{ id: ROUTE_A, name: 'Refresh A' }],
      listModels: async () => await adapter.listModels(ROUTE_A),
      resolveModelInfo: async () => ({}),
    },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state: { bots: {} },
    readOnly: () => undefined,
    isLocalAgentRoute: route => route === ROUTE_A,
    isLocalAgentAvailable: () => true,
    isLocalAgentRef: ref => ref.startsWith(`${ROUTE_A}/`),
    localAgentModels: async () => await adapter.listModels(ROUTE_A),
    localAgentCatalogModels: (route, models) => adapter.withConfirmedEmptyReasoning(route, models),
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  await rt.catalog({ fresh: true })
  assert.deepEqual(rt.cachedCatalog().find(entry => entry.ref === `${ROUTE_A}/plain`)?.reasoning, { efforts: [] })
  assert.equal(await rt.updateLocalAgentCatalog(ROUTE_A, updates.at(-1).models), false, 'narrow sync matches full readCatalog with zero flapping')
})

test('resolveLocalModel does not spawn the CLI a second time after a cold refresh failure', async () => {
  let probeCalls = 0
  const ctx = {
    llm: {
      listProviders: () => [{ id: ROUTE_A, name: 'Refresh A' }],
      listModels: async () => [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }],
      resolveModelInfo: async () => ({}),
    },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state: { bots: {} },
    readOnly: () => undefined,
    isLocalAgentRoute: route => route === ROUTE_A,
    isLocalAgentAvailable: () => true,
    isLocalAgentRef: ref => ref.startsWith(`${ROUTE_A}/`),
    localAgentModels: async (_route, options) => {
      probeCalls += 1
      if (options?.refresh === true) {
        const err = new Error('Could not refresh')
        err.code = 'LOCAL_AGENT_MODELS_UNAVAILABLE'
        throw err
      }
      return [{ provider: ROUTE_A, id: 'default', name: 'CLI default' }]
    },
    save: async () => {},
    warn() {},
  }
  installModels(rt)
  await assert.rejects(rt.resolveModel(`${ROUTE_A}/missing-model`), /not available/)
  assert.equal(probeCalls, 1, 'failed refresh must not trigger a second passive CLI probe')
})

test('AcpEngine replaceModels preserves observed efforts on real listed models and stale non-scoped refresh keeps newly probed models', async (t) => {
  const modeOption = { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }
  const modelOption = ids => ({ id: 'model', category: 'model', currentValue: ids[0], options: ids.map(id => ({ value: id, name: id })) })
  const thoughtOption = ids => ({ id: 'thought_level', category: 'thought_level', currentValue: ids[0], options: ids.map(id => ({ value: id, name: id })) })

  // 1. Real CLI-listed model `small` gains observed effort `[low]` from a live session;
  // authoritative refresh lists `large` (native efforts) and `small` (no _meta, renamed).
  const engine1 = new AcpEngine('local-acp-obs-refresh', { name: 'ACP Obs' }, {})
  t.after(() => engine1.close())
  engine1.remember({
    configOptions: [modeOption, modelOption(['large', 'small']), thoughtOption(['low'])],
    models: {
      availableModels: [
        { modelId: 'large', name: 'Large', _meta: { reasoningEfforts: ['low', 'high'] } },
        { modelId: 'small', name: 'Small' },
      ],
    },
  })
  // Live session selects `small` with thought_level=[low], writing OBSERVED_EFFORTS onto real entry `small`.
  engine1.remember({
    configOptions: [
      modeOption,
      { id: 'model', category: 'model', currentValue: 'small', options: [{ value: 'large', name: 'Large' }, { value: 'small', name: 'Small' }] },
      thoughtOption(['low']),
    ],
  })
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async () => ({
    configOptions: [
      modeOption,
      { id: 'model', category: 'model', currentValue: 'large', options: [{ value: 'large', name: 'Large' }, { value: 'small', name: 'Small Renamed' }] },
      thoughtOption(['low', 'high']),
    ],
    models: {
      availableModels: [
        { modelId: 'large', name: 'Large', _meta: { reasoningEfforts: ['low', 'high'] } },
        { modelId: 'small', name: 'Small Renamed' },
      ],
    },
  }))
  const refreshed1 = await engine1.listModels({ cwd: tmpdir(), refresh: true })
  const small1 = refreshed1.find(m => m.id === 'small')
  assert.equal(small1?.name, 'Small Renamed', 'fresh model name wins')
  assert.deepEqual(small1?.reasoning?.efforts?.map(e => e.id), ['low'], 'observed efforts on real model survive refresh')

  // 2. Non-modelScoped refresh with concurrent live config_option_update (stale=true)
  // still includes newly probed models (`gpt-6`).
  const engine2 = new AcpEngine('local-acp-stale-nonscoped', { name: 'ACP NonScoped' }, {})
  t.after(() => engine2.close())
  engine2.remember({
    configOptions: [modeOption, modelOption(['gpt-5'])],
    models: { availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] },
  })
  t.mock.method(AcpEngine.prototype, 'probeOnOwnPeer', async () => {
    engine2.remember({
      configOptions: [modeOption, modelOption(['gpt-5']), thoughtOption(['medium'])],
    })
    return {
      configOptions: [modeOption, modelOption(['gpt-6'])],
      models: { availableModels: [{ modelId: 'gpt-6', name: 'GPT-6' }] },
    }
  })
  const refreshed2 = await engine2.listModels({ cwd: tmpdir(), refresh: true })
  assert.ok(refreshed2.some(m => m.id === 'gpt-6'), 'newly probed model survives concurrent live config update')
})

test('probeEntryVersion retains lastConfirmedVersion across a transient failure and expires models on subsequent upgrade', async (t) => {
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  const route = 'local-devin-cli'
  ENGINES[route] = { ...saved[route], command: process.execPath, commands: [process.execPath] }
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const r of Object.keys(ENGINES)) delete ENGINES[r]
    Object.assign(ENGINES, saved)
  })
  const rt = { ctx, state: { bots: {}, localAgents: { custom: [], sessions: {} } }, save: async () => {} }
  let mode = 'v1'
  let modelList = [{ id: 'm-v1', name: 'V1' }]
  t.mock.method(AcpEngine.prototype, 'listModels', async () => modelList)
  let adapterInstance
  const origReadModels = LocalAgentAdapter.prototype.readModels
  t.mock.method(LocalAgentAdapter.prototype, 'readModels', function (...args) {
    adapterInstance = this
    return origReadModels.apply(this, args)
  })
  installLocalAgents(rt, {
    findExecutable: () => process.execPath,
    refreshSearchDirs: async () => {},
    probeSignIn: async () => true,
    probeVersion: async () => {
      if (mode === 'fail') return undefined
      return { version: mode === 'v1' ? '1.0.0' : '2.0.0' }
    },
  })
  await rt.localAgentsEndpoint('local-agents')
  assert.deepEqual((await rt.localAgentsEndpoint('local-agent-models', { route })).map(m => m.id), ['default', 'm-v1'])
  assert.ok(adapterInstance !== undefined)

  // Transient fresh version probe failure must not wipe lastConfirmedVersion baseline.
  mode = 'fail'
  assert.equal(await adapterInstance.deps.ensureVersionForBase(route, { fresh: true }), undefined)
  assert.equal(adapterInstance.isModelCacheStale(route), false, 'failed version probe must not expire models')
  // Subsequent fresh version probe discovers 2.0.0 -> expires model cache via lastConfirmedVersion.
  mode = 'v2'
  modelList = [{ id: 'm-v2', name: 'V2' }]
  assert.equal(await adapterInstance.deps.ensureVersionForBase(route, { fresh: true }), '2.0.0')
  assert.equal(adapterInstance.isModelCacheStale(route), true, 'upgraded version after transient failure must expire model cache')
  await rt.localAgentsEndpoint('local-agent-models', { route })
  await until(async () => (await llm.listModels(route)).some(m => m.id === 'm-v2'), 'models refreshed after version-change expiry')
})

test('targeted Claude Code probeModels(route, model) clears identityInvalidated for pinned non-alias refs', async (t) => {
  const pinnedRef = 'claude-sonnet-4-5-20250929'
  const { adapter } = makeAdapter(t, {
    usedModels: route => (route === 'local-claude-code' ? [pinnedRef] : []),
    engines: {
      'local-claude-code': async () => [
        { id: 'opus', name: 'Opus' },
        { id: 'sonnet', name: 'Sonnet' },
        { id: 'haiku', name: 'Haiku' },
      ],
    },
  })
  adapter.dropModelCache('local-claude-code')
  assert.equal((await adapter.listModels('local-claude-code')).some(m => m.id === pinnedRef), false)

  // resolveModel invokes targeted probeModels(route, pinnedRef) where catalogProbe === false.
  await adapter.resolveModel('local-claude-code', pinnedRef)
  assert.equal(adapter.identityInvalidated.has('local-claude-code'), false, 'targeted Claude probe must clear identityInvalidated')
  assert.ok((await adapter.listModels('local-claude-code')).some(m => m.id === pinnedRef), 'pinned Claude model must be served after targeted probe')
})

test('confirmedEmptyReasoning updates incrementally on partial scoped probes and parameterless dropModelCache invalidates all routes', async (t) => {
  const route = 'local-opencode'
  const probedIds = new Set(['tierless-a'])
  const liveEvents = []
  const { adapter } = makeAdapter(t, {
    hasProbedThoughtOptions: (_cwd, ids) => ids.every(id => probedIds.has(id)),
    engines: {
      [route]: async ({ publishModels }) => {
        const list = [{ id: 'tierless-a', name: 'A' }, { id: 'tierless-b', name: 'B' }]
        publishModels?.(list)
        return list
      },
    },
  })
  adapter.deps.rt.publishFeed = (kind, payload) => liveEvents.push({ kind, payload })
  await adapter.readModels(route, { refresh: true })
  assert.equal(adapter.confirmedEmptyReasoning.get(route)?.has('tierless-a'), true)
  assert.equal(adapter.confirmedEmptyReasoning.get(route)?.has('tierless-b'), false)

  // Second partial probe only inspected tierless-b: tierless-a must remain confirmed empty.
  probedIds.clear()
  probedIds.add('tierless-b')
  await adapter.readModels(route, { refresh: true })
  assert.equal(adapter.confirmedEmptyReasoning.get(route)?.has('tierless-a'), true, 'prior confirmed empty-effort model survives partial scoped probe')
  assert.equal(adapter.confirmedEmptyReasoning.get(route)?.has('tierless-b'), true)

  // Parameterless dropModelCache() must invalidate identity, bump workspaceIdentityRevisions, and notify live feed.
  liveEvents.length = 0
  const keyBefore = adapter.workspaceModelKeys('/repo')[route] ?? { revision: 0, drop: 0 }
  adapter.dropModelCache()
  assert.equal(adapter.identityInvalidated.has(route), true, 'parameterless dropModelCache must set identityInvalidated')
  assert.ok(adapter.workspaceModelKeys('/repo')[route].drop > keyBefore.drop, 'parameterless dropModelCache must bump drop revision')
  assert.equal(liveEvents.some(event => event.kind === 'live'), true, 'parameterless dropModelCache must publish live feed notification')
})

test('manual refresh: true inside TTL revalidates CLI version and selectSessionModel probes invalidated local-agent routes', async (t) => {
  const saved = { ...ENGINES }
  for (const route of Object.keys(ENGINES)) delete ENGINES[route]
  const route = 'local-devin-cli'
  ENGINES[route] = { ...saved[route], command: process.execPath, commands: [process.execPath] }
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const selected = []
  const fakeAgent = { model: { select: value => selected.push(value), current: () => selected.at(-1) } }
  const ctx = fakeContext({
    services: {
      llm,
      agents: { get: () => fakeAgent },
    },
  })
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    for (const r of Object.keys(ENGINES)) delete ENGINES[r]
    Object.assign(ENGINES, saved)
  })
  let versionCalls = 0
  let currentVersion = '1.0.0'
  const rt = {
    ctx,
    state: { bots: { b1: { id: 'b1', model: `${route}/m-v1` } }, localAgents: { custom: [], sessions: {} }, sessionModelSelections: {} },
    readOnly: () => undefined,
    save: async () => {},
  }
  t.mock.method(AcpEngine.prototype, 'listModels', async () => [{ id: 'm-v1', name: 'V1' }])
  let adapterInstance
  const origReadModels = LocalAgentAdapter.prototype.readModels
  t.mock.method(LocalAgentAdapter.prototype, 'readModels', function (...args) {
    adapterInstance = this
    return origReadModels.apply(this, args)
  })
  installModels(rt)
  installLocalAgents(rt, {
    findExecutable: () => process.execPath,
    refreshSearchDirs: async () => {},
    probeSignIn: async () => true,
    probeVersion: async () => {
      versionCalls += 1
      return { version: currentVersion }
    },
  })
  await rt.localAgentsEndpoint('local-agents')
  await rt.localAgentsEndpoint('local-agent-models', { route })
  const callsBeforeManual = versionCalls
  currentVersion = '2.0.0'
  // Cache is fresh (inside 15-min TTL), yet manual refresh: true must still revalidate CLI version.
  await rt.localAgentsEndpoint('local-agent-models', { route, refresh: true })
  assert.ok(versionCalls > callsBeforeManual, 'manual refresh: true inside TTL must revalidate CLI version')

  // After dropModelCache (identityInvalidated + empty modelCache), selecting an existing Bot's
  // named model without opening a model menu must probe the route and succeed — both with
  // undefined modelScope and with the production `{ cwd }` modelScope object.
  adapterInstance.dropModelCache(route)
  assert.equal((await llm.listModels(route)).some(m => m.id === 'm-v1'), false)
  const result = await rt.selectSessionModel('sess-1', { provider: route, model: 'm-v1' })
  assert.equal(result?.selected?.model, 'm-v1', 'selectSessionModel must probe invalidated route instead of throwing model-unavailable')
  assert.equal(selected.at(-1)?.model, 'm-v1')

  adapterInstance.dropModelCache(route)
  assert.equal((await llm.listModels(route)).some(m => m.id === 'm-v1'), false)
  const scopedResult = await rt.selectSessionModel('sess-2', { provider: route, model: 'm-v1' }, { modelScope: { cwd: tmpdir() } })
  assert.equal(scopedResult?.selected?.model, 'm-v1', 'selectSessionModel with { cwd } modelScope must probe invalidated non-OpenCode route')
  assert.equal(selected.at(-1)?.model, 'm-v1')
})

test('AcpEngine replaceModels preserves native reasoningEfforts and refreshModels reports busy when gated transiently', async (t) => {
  const engine = new AcpEngine('local-acp-native-preserve', { name: 'ACP Native' }, {})
  t.after(() => engine.close())
  engine.remember({
    models: { availableModels: [{ modelId: 'm1', name: 'M1', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }] },
  })
  // Refresh returns m1 without _meta; native reasoningEfforts must survive as native (not demoted to observed).
  engine.remember({
    models: { availableModels: [{ modelId: 'm1', name: 'M1 Updated' }] },
  }, { replaceModels: true })
  const afterReplace = engine.listed.models.find(m => m.modelId === 'm1')
  assert.deepEqual(afterReplace?._meta?.reasoningEfforts?.map(e => e.id), ['low', 'high'])
  // Subsequent observed configOptions evidence must not overwrite the preserved native efforts.
  engine.remember({
    configOptions: [{ id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] }],
  }, { contextModel: 'm1' })
  const afterObserved = engine.listed.models.find(m => m.modelId === 'm1')
  assert.deepEqual(afterObserved?._meta?.reasoningEfforts?.map(e => e.id), ['low', 'high'])

  // Forced refresh whose askModels was interrupted by a routeGate that releases before
  // refreshModels resumes must still report LOCAL_AGENT_BUSY (not LOCAL_AGENT_MODELS_UNAVAILABLE).
  const { adapter } = makeAdapter(t, {
    engines: { [ROUTE_A]: async () => [{ id: 'm1', name: 'M1' }] },
  })
  let gateCalls = 0
  adapter.hasRouteGate = (r) => {
    if (r === ROUTE_A) {
      gateCalls += 1
      // First check is in readModels (false -> proceeds into refreshModels -> askModels),
      // second check is inside askModels (true -> aborts askModels), third check in refreshModels is false (gate released!).
      return gateCalls === 2
    }
    return false
  }
  await assert.rejects(
    adapter.readModels(ROUTE_A, { refresh: true }),
    { code: 'LOCAL_AGENT_BUSY' },
    'transient routeGate during askModels must surface LOCAL_AGENT_BUSY even after gate releases',
  )
})
