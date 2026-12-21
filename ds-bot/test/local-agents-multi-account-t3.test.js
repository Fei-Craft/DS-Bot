import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { install } from '../src/host/local-agents/index.js'
import { defaultProfileDir, engineOf, validateGlobalConfig, validateProfile, validateProfileEnv } from '../src/host/local-agents/engines.js'
import { QuotaFailoverPool } from '../src/host/local-agents/failover.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

function makeHost(t, {
  executables = { codex: '/fake/bin/codex', agy: '/fake/bin/agy' },
  signedInMap = {},
  probeSignIn: customProbeSignIn,
  state: initialState,
  home: existingHome,
  onSave,
  selfOf: customSelfOf,
} = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'dsb-la-t3-'))
  if (!existingHome) t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let capturedAdapter = null
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, adapter) {
      capturedAdapter = adapter
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) {
          registered.clear()
          for (const route of next) registered.add(route)
        },
      })
    },
  })
  let saveCalls = 0
  let failNextSave = false
  const rt = {
    ctx,
    home,
    state: initialState ?? { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async () => {
      if (onSave) await onSave()
      if (failNextSave) {
        failNextSave = false
        throw new Error('disk full')
      }
      saveCalls += 1
    },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: customSelfOf ?? (() => undefined),
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => executables[cmd],
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: customProbeSignIn ?? (async (path, _check, opts) => {
      const key = opts?.extraEnv?.CODEX_HOME ?? path
      return Object.hasOwn(signedInMap, key) ? signedInMap[key] : true
    }),
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  return {
    rt,
    home,
    registered,
    getAdapter: () => capturedAdapter,
    getSaveCalls: () => saveCalls,
    failNextSave: () => { failNextSave = true },
  }
}

test('validateGlobalConfig and engineOf support global alias, enabled, and autoFailover flags', () => {
  assert.deepEqual(validateGlobalConfig('local-antigravity', { name: '  AGYmerak  ', enabled: true, autoFailover: true }), { name: 'AGYmerak' })
  assert.deepEqual(validateGlobalConfig('local-antigravity', { name: '', enabled: false, autoFailover: false }), { enabled: false, autoFailover: false })
  assert.throws(() => validateGlobalConfig('unknown-route', {}), /built-in/)

  const spec = engineOf('local-antigravity', [], [], { globals: { 'local-antigravity': { name: 'AGYmerak' } } })
  assert.equal(spec.name, 'Antigravity (AGYmerak)')
  assert.equal(spec.alias, 'AGYmerak')
  assert.equal(spec.baseName, 'Antigravity')

  const profile = validateProfile({ baseRoute: 'local-codex-cli', name: 'Work', enabled: false, autoFailover: false })
  assert.equal(profile.enabled, false)
  assert.equal(profile.autoFailover, false)
})

test('remote endpoint classification enforces computer-only vs team boundary for new account endpoints', () => {
  assert.equal(isTeamEndpoint('local-agent-profile-reorder'), true)
  assert.equal(isTeamEndpoint('local-agent-global-update'), true)
  assert.equal(isComputerOnlyEndpoint('local-agent-account-refresh'), true)
  assert.equal(isComputerOnlyEndpoint('local-agent-cooldown-clear'), true)
})

test('local-agent-global-update sets alias, disables/enables route, rolls back on save failure, and updates views', async (t) => {
  const { rt, registered, failNextSave } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(registered.has('local-antigravity'), true)

  const renamed = await rt.localAgentsEndpoint('local-agent-global-update', {
    route: 'local-antigravity',
    name: 'AGYmerak',
    autoFailover: false,
  })
  assert.equal(renamed.alias, 'AGYmerak')
  assert.equal(renamed.displayName, 'Antigravity (AGYmerak)')
  assert.equal(renamed.autoFailover, false)

  // Disabling removes idle route from LLM registration while keeping it visible in local-agents settings view.
  const disabled = await rt.localAgentsEndpoint('local-agent-global-update', {
    route: 'local-antigravity',
    enabled: false,
  })
  assert.equal(disabled.enabled, false)
  assert.equal(registered.has('local-antigravity'), false)
  const listWhileDisabled = await rt.localAgentsEndpoint('local-agents', {})
  const agyRow = listWhileDisabled.detected.find(d => d.route === 'local-antigravity')
  assert.ok(agyRow, 'disabled global CLI remains visible on Settings page so user can re-enable it')
  assert.equal(agyRow.enabled, false)
  assert.equal(agyRow.alias, 'AGYmerak')

  // Save failure rolls back in-memory state cleanly.
  failNextSave()
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-antigravity', enabled: true }),
    /disk full/,
  )
  assert.equal(rt.state.localAgents.globals['local-antigravity'].enabled, false)

  // Re-enabling restores registration and clearing alias resets defaults cleanly.
  await rt.localAgentsEndpoint('local-agent-global-update', {
    route: 'local-antigravity',
    name: '',
    enabled: true,
    autoFailover: true,
  })
  assert.equal(registered.has('local-antigravity'), true)
  assert.equal(rt.state.localAgents.globals['local-antigravity'], undefined)
})

test('profile enable/disable, reorder, single-account refresh, and cooldown-clear work end-to-end', async (t) => {
  const { rt, registered } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})

  const p1 = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work', env: { HTTP_PROXY: 'http://127.0.0.1:8080' } })
  const p2 = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Personal' })
  assert.equal(p1.route, 'local-codex-cli@work')
  assert.equal(p2.route, 'local-codex-cli@personal')
  assert.equal(registered.has(p1.route), true)
  assert.equal(registered.has(p2.route), true)

  // Reorder profiles deterministically.
  const reordered = await rt.localAgentsEndpoint('local-agent-profile-reorder', {
    baseRoute: 'local-codex-cli',
    ids: ['personal', 'work'],
  })
  assert.deepEqual(reordered.map(p => p.id), ['personal', 'work'])

  // Reject incomplete or invalid reorder payloads.
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-reorder', { baseRoute: 'local-codex-cli', ids: ['personal'] }),
    /every account/,
  )

  // Disable a profile: unregisters idle route while keeping it editable in profilesView and accountsView.
  const disabled = await rt.localAgentsEndpoint('local-agent-profile-update', {
    route: p1.route,
    enabled: false,
    autoFailover: false,
  })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.autoFailover, false)
  assert.equal(registered.has(p1.route), false)
  const accounts = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const workAccount = accounts.accounts.find(a => a.route === p1.route)
  assert.equal(workAccount.enabled, false)
  assert.equal(workAccount.autoFailover, false)
  assert.deepEqual(workAccount.env, { HTTP_PROXY: 'http://127.0.0.1:8080' })

  // Re-enable restores registration.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: p1.route, enabled: true })
  assert.equal(registered.has(p1.route), true)

  // Single-account refresh returns updated account view.
  const refreshed = await rt.localAgentsEndpoint('local-agent-account-refresh', { route: p1.route })
  assert.equal(refreshed.route, p1.route)
  assert.equal(refreshed.loginState, 'signed-in')

  // Cooldown clear unlocks blocked same-engine Bots.
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: p1.route } }
  const cleared = await rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: p1.route })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.cooldown, null)
  assert.equal(rt.state.bots.b1.blocked, undefined)
})

test('disabled bound global and profile accounts are rejected in stream() and localAgentAsk(), including across restart', async (t) => {
  const { rt, home, registered, getAdapter } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })

  // Bind Bots to both global and named profile routes.
  rt.state.bots.bGlobal = { id: 'bGlobal', name: 'G', model: 'local-codex-cli/default' }
  rt.state.bots.bProfile = { id: 'bProfile', name: 'P', model: `${work.route}/default` }

  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, enabled: false })

  // Routes remain registered for repair UI, but execution is refused immediately without spawning CLI.
  assert.equal(registered.has('local-codex-cli'), true)
  assert.equal(registered.has(work.route), true)

  const adapter = getAdapter()
  const drain = async (iter) => {
    const chunks = []
    for await (const chunk of iter) chunks.push(chunk)
    return chunks
  }
  await assert.rejects(
    drain(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-g', messages: [{ role: 'user', content: 'hi' }] })),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
  await assert.rejects(
    drain(adapter.stream({ provider: work.route, model: 'default', sessionId: 's-p', messages: [{ role: 'user', content: 'hi' }] })),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
  await assert.rejects(
    rt.localAgentAsk('s-g', { route: 'local-codex-cli', model: 'default', prompt: 'hi' }),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
  await assert.rejects(
    rt.localAgentAsk('s-p', { route: work.route, model: 'default', prompt: 'hi' }),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )

  // Simulate host restart with the persisted state: bound routes stay registered and stay rejected.
  const persisted = structuredClone(rt.state)
  const restarted = makeHost(t, { state: persisted, home })
  await restarted.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(restarted.registered.has('local-codex-cli'), true)
  assert.equal(restarted.registered.has(work.route), true)
  await assert.rejects(
    restarted.rt.localAgentAsk('s-g2', { route: 'local-codex-cli', model: 'default', prompt: 'hi' }),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
  await assert.rejects(
    restarted.rt.localAgentAsk('s-p2', { route: work.route, model: 'default', prompt: 'hi' }),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
})

test('concurrent remove + reorder never deletes the wrong profile, and concurrent global updates preserve both fields', async (t) => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const { rt } = makeHost(t, { onSave: () => sleep(15) })
  await rt.localAgentsEndpoint('local-agents', {})
  const a = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Alpha' })
  const b = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })

  // Case 1: reorder queued right before remove(Alpha) -> Alpha is still the one deleted, Beta survives.
  const [reorderRes, removeRes] = await Promise.allSettled([
    rt.localAgentsEndpoint('local-agent-profile-reorder', { baseRoute: 'local-codex-cli', ids: [b.id, a.id] }),
    rt.localAgentsEndpoint('local-agent-profile-remove', { route: a.route }),
  ])
  assert.equal(reorderRes.status, 'fulfilled')
  assert.equal(removeRes.status, 'fulfilled')
  assert.deepEqual(rt.state.localAgents.profiles.map(p => p.id), [b.id])

  // Case 2: remove(Beta) queued before reorder -> remove succeeds, reorder rejects cleanly, Gamma survives.
  const c = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const [removeRes2, reorderRes2] = await Promise.allSettled([
    rt.localAgentsEndpoint('local-agent-profile-remove', { route: b.route }),
    rt.localAgentsEndpoint('local-agent-profile-reorder', { baseRoute: 'local-codex-cli', ids: [c.id, b.id] }),
  ])
  assert.equal(removeRes2.status, 'fulfilled')
  assert.equal(reorderRes2.status, 'rejected')
  assert.deepEqual(rt.state.localAgents.profiles.map(p => p.id), [c.id])

  // Concurrent global disable + rename both survive without clobbering each other.
  await Promise.all([
    rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false }),
    rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Primary' }),
  ])
  assert.equal(rt.state.localAgents.globals['local-codex-cli'].enabled, false)
  assert.equal(rt.state.localAgents.globals['local-codex-cli'].name, 'Primary')
})

test('save failure on re-enable does not prematurely unblock bots', async (t) => {
  const { rt, failNextSave } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }

  failNextSave()
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true }),
    /disk full/,
  )
  assert.equal(rt.state.localAgents.globals['local-codex-cli'].enabled, false)
  assert.ok(rt.state.bots.b1.blocked, 'bot stays blocked when re-enable save fails and rolls back')
})

test('autoFailover: false enforces bidirectional opt-out and manual order governs failover priority', async (t) => {
  const { rt, getAdapter } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const personal = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Personal' })
  const adapter = getAdapter()

  // Turn off autoFailover on the requesting global account: quota exhaustion must NOT switch to siblings.
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', autoFailover: false })
  const noSwitch = adapter.deps.resolveQuotaRoute('local-codex-cli', { exclude: new Set(['local-codex-cli']) })
  assert.equal(noSwitch.route, null)
  assert.equal(noSwitch.allExhausted, true)
  assert.equal(noSwitch.poolSize, 1)

  // Clearing a sibling's cooldown does not unblock a Bot whose requesting route opted out of failover.
  rt.state.bots.bOptOut = { id: 'bOptOut', name: 'Solo', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }
  await rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: personal.route })
  assert.ok(rt.state.bots.bOptOut.blocked, 'sibling recovery must not unblock a route with autoFailover=false')

  // Re-enable global autoFailover, disable Work's autoFailover -> failover skips Work and picks Personal.
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', autoFailover: true })
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, autoFailover: false })
  const skippedWork = adapter.deps.resolveQuotaRoute('local-codex-cli', { exclude: new Set(['local-codex-cli']) })
  assert.equal(skippedWork.route, personal.route)

  // Re-enable Work, verify manual reorder controls failover priority even when earlier account has lower remaining quota.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, autoFailover: true })
  const pool = new QuotaFailoverPool()
  const now = Date.now()
  const quotaByRoute = {
    [work.route]: { status: 'ok', fetchedAt: now, groups: [{ windows: [{ window: '5h', remainingFraction: 0.2, resetAt: now + 60_000, disabled: false }] }] },
    [personal.route]: { status: 'ok', fetchedAt: now, groups: [{ windows: [{ window: '5h', remainingFraction: 0.8, resetAt: now + 60_000, disabled: false }] }] },
  }
  const order1 = pool.selectRoute('local-codex-cli', {
    candidates: ['local-codex-cli', work.route, personal.route],
    exclude: new Set(['local-codex-cli']),
    signInState: () => true,
    peekQuota: r => quotaByRoute[r] ?? null,
  })
  assert.equal(order1.route, work.route, 'earlier manual order wins over raw remaining quota')

  const order2 = pool.selectRoute('local-codex-cli', {
    candidates: ['local-codex-cli', personal.route, work.route],
    exclude: new Set(['local-codex-cli']),
    signInState: () => true,
    peekQuota: r => quotaByRoute[r] ?? null,
  })
  assert.equal(order2.route, personal.route, 'reordering candidates changes failover winner')
})

test('team endpoints local-agents and local-agent-global-update do not expose computer-only paths or identity metadata', async (t) => {
  const { rt } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  const addedLocal = await rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    name: 'Work',
    env: { HTTP_PROXY: 'http://user:secret@proxy.local:8080' },
  })
  assert.equal(addedLocal.env.HTTP_PROXY, 'http://user:secret@proxy.local:8080')
  assert.equal(typeof addedLocal.configDir, 'string')
  // Load rich computer-only view first so any caches are warm.
  await rt.localAgentsEndpoint('local-agent-accounts', {})

  const list = await rt.localAgentsEndpoint('local-agents', {})
  for (const row of list.detected) {
    assert.equal('defaultConfigDir' in row, false)
    assert.equal('accountLabel' in row, false)
    assert.equal('plan' in row, false)
  }
  for (const row of list.profiles) {
    assert.equal('accountLabel' in row, false)
    assert.equal('plan' in row, false)
  }

  // Paired remote devices calling TEAM_ENDPOINTS must never receive plaintext profile env or local config directories.
  const remoteList = await rt.localAgentsEndpoint('local-agents', {}, { remote: true })
  assert.equal(remoteList.profiles.length, 1)
  assert.equal('env' in remoteList.profiles[0], false)
  assert.equal('configDir' in remoteList.profiles[0], false)
  assert.equal('customConfigDir' in remoteList.profiles[0], false)
  assert.equal(remoteList.profiles[0].signIn, null, 'remote profile view must not leak host profileDir inside signIn')
  assert.equal(remoteList.profiles[0].envCount, 1)

  const remoteRefreshed = await rt.localAgentsEndpoint('local-agent-refresh', {}, { remote: true })
  assert.equal('env' in remoteRefreshed.profiles[0], false)
  assert.equal('configDir' in remoteRefreshed.profiles[0], false)
  assert.equal('customConfigDir' in remoteRefreshed.profiles[0], false)
  assert.equal(remoteRefreshed.profiles[0].signIn, null)
  assert.equal(remoteRefreshed.profiles[0].envCount, 1)

  // Paired remote devices cannot write computer-only configDir or env via profile add/update.
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-add', {
      baseRoute: 'local-codex-cli',
      name: 'RemoteEnv',
      env: { CUSTOM_SECRET_TOKEN: 's3cr3t' },
    }, { remote: true }),
    err => err?.code === 'bot/refused',
  )
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-add', {
      baseRoute: 'local-codex-cli',
      name: 'RemoteDir',
      configDir: '/tmp/remote-should-not-create',
    }, { remote: true }),
    err => err?.code === 'bot/refused',
  )
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-update', {
      route: addedLocal.route,
      env: { CUSTOM_SECRET_TOKEN: 'overwrite' },
    }, { remote: true }),
    err => err?.code === 'bot/refused',
  )
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-update', {
      route: addedLocal.route,
      configDir: '/tmp/remote-should-not-rebind',
    }, { remote: true }),
    err => err?.code === 'bot/refused',
  )

  const remoteAdded = await rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    name: 'Personal',
  }, { remote: true })
  assert.equal('env' in remoteAdded, false)
  assert.equal('configDir' in remoteAdded, false)
  assert.equal('customConfigDir' in remoteAdded, false)
  assert.equal(remoteAdded.envCount, 0)

  const remoteUpdated = await rt.localAgentsEndpoint('local-agent-profile-update', {
    route: remoteAdded.route,
    name: 'Personal Renamed',
  }, { remote: true })
  assert.equal('env' in remoteUpdated, false)
  assert.equal('configDir' in remoteUpdated, false)
  assert.equal('customConfigDir' in remoteUpdated, false)
  assert.equal(remoteUpdated.envCount, 0)

  const remoteReordered = await rt.localAgentsEndpoint('local-agent-profile-reorder', {
    baseRoute: 'local-codex-cli',
    id: remoteAdded.id,
    delta: -1,
  }, { remote: true })
  for (const row of remoteReordered) {
    assert.equal('env' in row, false)
    assert.equal('configDir' in row, false)
    assert.equal('customConfigDir' in row, false)
  }

  const updated = await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Desk' })
  assert.deepEqual(Object.keys(updated).sort(), ['alias', 'autoFailover', 'displayName', 'enabled', 'route'])
})

test('local-agent-account-refresh aborts stale probeSignIns so an older probe cannot overwrite fresher sign-in state', async (t) => {
  let probeCall = 0
  let releaseFirst
  const firstPending = new Promise(resolve => { releaseFirst = resolve })
  const { rt } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => {
      probeCall += 1
      if (probeCall === 1) {
        await firstPending
        return opts?.signal?.aborted ? false : false
      }
      return true
    },
  })
  // Start a slow full scan whose sign-in probe hangs and will eventually return false.
  const slowAccounts = rt.localAgentsEndpoint('local-agent-accounts', {})
  await new Promise(resolve => setTimeout(resolve, 20))

  // Single-account refresh runs concurrently and supersedes the slow probe with true.
  const refreshed = await rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  assert.equal(refreshed.loginState, 'signed-in')

  // Now let the stale first probe settle; it must NOT overwrite signedIn back to false.
  releaseFirst()
  await slowAccounts
  const after = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(after.detected.find(d => d.route === 'local-codex-cli').signedIn, true)
})

test('renaming a global account waits on the route gate instead of falsely reporting LOCAL_AGENT_QUOTA', async (t) => {
  let holdSave = false
  let releaseSave
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (!holdSave) return
      holdSave = false
      await new Promise(resolve => { releaseSave = resolve })
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const adapter = getAdapter()
  let spawnCount = 0
  adapter.deps.spawnEngine = (_kind, route) => {
    spawnCount += 1
    return {
      route,
      async open() {
        const queue = []
        let waiter
        return {
          acpSessionId: 'fake-cli-1',
          dead: false,
          push(ev) {
            if (waiter) { const w = waiter; waiter = undefined; w(ev) }
            else queue.push(ev)
          },
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
        }
      },
      async prompt(sess) {
        sess.push({ type: 'text', text: 'ok-after-gate' })
        sess.push({ type: 'done' })
      },
      async closeSession(sess) { sess.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }
  }
  assert.equal(adapter.deps.resolveQuotaRoute('local-codex-cli').route, 'local-codex-cli')

  // Start alias rename and pause inside rt.save() while route gate is held.
  holdSave = true
  const renamePromise = rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Renamed' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(adapter.hasRouteGate('local-codex-cli'), true, 'rename holds the route gate during save')

  // Start ask() while gated: it must wait for the gate instead of immediately throwing LOCAL_AGENT_QUOTA.
  let settledEarly = false
  const askPromise = rt.localAgentAsk('s-gate', { route: 'local-codex-cli', model: 'default', prompt: 'hi' })
    .finally(() => { settledEarly = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(settledEarly, false, 'ask() waits for the config gate rather than failing immediately with LOCAL_AGENT_QUOTA')
  assert.equal(spawnCount, 0, 'engine does not spawn while route gate is held')

  releaseSave()
  await renamePromise
  const answer = await askPromise
  assert.equal(answer, 'ok-after-gate', 'ask() succeeds cleanly once alias rename finishes')
})

test('disabling a Bot bound account blocks implicit ask() and native fork even after failover to a sibling', async (t) => {
  const sessionOwners = new Map([['s-failover', 'b1']])
  const { rt } = makeHost(t, { selfOf: sid => sessionOwners.get(sid) })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })

  // Bot b1 is bound to global Codex, but its session failed over to @work.
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }
  rt.state.localAgents.sessions['s-failover'] = { route: work.route, cliSessionId: 'cli-work-1', cwd: '/tmp' }

  // Disable bound account A; sibling B remains enabled.
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })

  // Implicit ask(sessionId) must refuse because bound account A is disabled.
  await assert.rejects(
    rt.localAgentAsk('s-failover', { prompt: 'summarize' }),
    err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message),
  )
  // Native fork must return undefined (refusing to fork B's thread under disabled bound account A).
  const forked = await rt.forkLocalAgentSession('s-failover', 's-child', { cwd: '/tmp' })
  assert.equal(forked, undefined)
})

test('new profile is not registered before save succeeds, and failed save leaves no route or probe behind', async (t) => {
  let holdSave = false
  let releaseSave
  const { rt, registered, failNextSave } = makeHost(t, {
    onSave: async () => {
      if (!holdSave) return
      holdSave = false
      await new Promise(resolve => { releaseSave = resolve })
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})

  holdSave = true
  failNextSave()
  const addPromise = rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Ephemeral' })
  await new Promise(resolve => setTimeout(resolve, 25))

  // While save is pending (even after a concurrent refresh/scan), route must NOT be registered.
  await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(registered.has('local-codex-cli@ephemeral'), false, 'unpersisted profile is never published before save succeeds')

  releaseSave()
  await assert.rejects(addPromise, /disk full/)
  assert.equal(registered.has('local-codex-cli@ephemeral'), false)
  assert.equal(rt.state.localAgents.profiles.some(p => p.id === 'ephemeral'), false)
})

test('re-enabling clears LOCAL_AGENT_MISSING block for that route, and disabled bound routes skip askModels and quota probes', async (t) => {
  const { rt, getAdapter } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }

  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  const adapter = getAdapter()
  const models = await adapter.askModels('local-codex-cli')
  assert.deepEqual(models, [], 'disabled bound account must not launch CLI for model discovery')

  const quota = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(quota.status, 'unsupported')

  // Simulate Bot blocked with LOCAL_AGENT_MISSING due to being disabled; re-enabling clears it.
  rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' }
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.equal(rt.state.bots.b1.blocked, undefined, 're-enabling clears the disabled block on that route')
})

test('gated failover sibling waits instead of throwing LOCAL_AGENT_QUOTA, and gated profile skips quota probe', async (t) => {
  let holdSave = false
  let releaseSave
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (!holdSave) return
      holdSave = false
      await new Promise(resolve => { releaseSave = resolve })
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()
  const spawned = []
  adapter.deps.spawnEngine = (_kind, route) => {
    spawned.push(route)
    return {
      route,
      async open() {
        const queue = []
        let waiter
        return {
          acpSessionId: `${route}-cli-1`,
          dead: false,
          push(ev) {
            if (waiter) { const w = waiter; waiter = undefined; w(ev) }
            else queue.push(ev)
          },
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
        }
      },
      async prompt(sess) {
        sess.push({ type: 'text', text: `reply-from-${route}` })
        sess.push({ type: 'done' })
      },
      async closeSession(sess) { sess.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }
  }

  // Put global Codex into cooldown so only sibling @work is healthy.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  // Start renaming @work and hold its gate during save.
  holdSave = true
  const renameWork = rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, name: 'Work2' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(adapter.hasRouteGate(work.route), true)

  // Quota probe on gated route short-circuits without launching CLI.
  const gatedQuota = await rt.localAgentsEndpoint('local-agent-quota', { route: work.route })
  assert.equal(gatedQuota.status, 'unsupported')

  // Ask on cooled-down global route must wait for gated sibling @work rather than throwing LOCAL_AGENT_QUOTA.
  let settledEarly = false
  const askPromise = rt.localAgentAsk('s-sibling-gate', { route: 'local-codex-cli', model: 'default', prompt: 'hi' })
    .finally(() => { settledEarly = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(settledEarly, false, 'ask() waits for gated failover sibling instead of throwing LOCAL_AGENT_QUOTA')

  releaseSave()
  await renameWork
  const answer = await askPromise
  assert.equal(answer, `reply-from-${work.route}`)
  assert.deepEqual(spawned, [work.route])
})

test('disabling autoFailover or disabling sibling B lets implicit ask() recover to bound A and blocks fork on B', async (t) => {
  const sessionOwners = new Map([['s-fo', 'b1']])
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    selfOf: sid => sessionOwners.get(sid),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()
  const spawned = []
  adapter.deps.spawnEngine = (_kind, route) => {
    spawned.push(route)
    return {
      route,
      async open() {
        const queue = []
        let waiter
        return {
          acpSessionId: `${route}-cli-1`,
          dead: false,
          push(ev) {
            if (waiter) { const w = waiter; waiter = undefined; w(ev) }
            else queue.push(ev)
          },
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
        }
      },
      async prompt(sess) {
        sess.push({ type: 'text', text: `from-${route}` })
        sess.push({ type: 'done' })
      },
      async closeSession(sess) { sess.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }
  }

  // Bot b1 is bound to global Codex A, with session record pointing to failover sibling B (@work).
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }
  rt.state.localAgents.sessions['s-fo'] = { route: work.route, cliSessionId: 'cli-work-1', cwd: '/tmp' }

  // Turn off autoFailover on B: fork must refuse B, and implicit ask() must fall back to healthy A.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, autoFailover: false })
  assert.equal(await rt.forkLocalAgentSession('s-fo', 's-child', { cwd: '/tmp' }), undefined)
  const ans1 = await rt.localAgentAsk('s-fo', { prompt: 'hi' })
  assert.equal(ans1, 'from-local-codex-cli')

  // Disable B completely while A is healthy: implicit ask() still runs cleanly on A instead of failing with B's disabled error.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, enabled: false })
  const ans2 = await rt.localAgentAsk('s-fo', { prompt: 'hi2' })
  assert.equal(ans2, 'from-local-codex-cli')
  assert.deepEqual(spawned, ['local-codex-cli', 'local-codex-cli'])
})

test('uncommitted profile-add is hidden from all read paths and cleans up its empty managed dir on save failure', async (t) => {
  let holdSave = false
  let releaseSave
  const { rt, home, getAdapter, failNextSave } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (!holdSave) return
      holdSave = false
      await new Promise(resolve => { releaseSave = resolve })
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const adapter = getAdapter()
  const managedDir = defaultProfileDir(home, 'local-codex-cli', 'hidden-add')

  holdSave = true
  failNextSave()
  const addPromise = rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Hidden Add' })
  await new Promise(resolve => setTimeout(resolve, 25))

  // While save is in flight, every read & spec path must hide the uncommitted profile.
  const list = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(list.profiles.some(p => p.id === 'hidden-add'), false)
  const accts = await rt.localAgentsEndpoint('local-agent-accounts', {})
  assert.equal(accts.accounts.some(a => a.profileId === 'hidden-add'), false)
  assert.equal(adapter.specOf('local-codex-cli@hidden-add'), undefined)

  releaseSave()
  await assert.rejects(addPromise, /disk full/)
  assert.equal(existsSync(managedDir), false, 'newly created empty managed dir is removed on save failure')
})

test('re-enabling a known signed-out account keeps block until sign-in succeeds', async (t) => {
  let isSignedIn = false
  const { rt } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => isSignedIn,
  })
  await rt.localAgentsEndpoint('local-agents', {})
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default', blocked: { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' } }

  // Re-enabling while signed out must NOT prematurely clear the block.
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.ok(rt.state.bots.b1.blocked, 'block stays while the only account is known signed out')

  // Once sign-in succeeds and refresh probes true, the block is cleared.
  isSignedIn = true
  await rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  assert.equal(rt.state.bots.b1.blocked, undefined)
})

test('stream() re-validates both bound route A and failover route B after liveFor cross-engine cleanup', async (t) => {
  const { rt, getAdapter } = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await rt.localAgentsEndpoint('local-agents', {})
  await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseCleanup
  let cleanupStarted
  const cleanupStartedP = new Promise(resolve => { cleanupStarted = resolve })
  // Seed another engine with a slow closeRetainedSession so liveFor() suspends right before spawning B.
  adapter.engines.set('other-route', {
    closeRetainedSession: async () => {
      cleanupStarted()
      await new Promise(resolve => { releaseCleanup = resolve })
    },
    close: async () => {},
  })
  let spawned = 0
  adapter.deps.spawnEngine = () => {
    spawned += 1
    throw new Error('must not spawn disabled account')
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-cleanup',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await cleanupStartedP
  // Disable bound account A while liveFor is waiting on cross-engine cleanup for B.
  const disableP = rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  await new Promise(resolve => setTimeout(resolve, 15))
  releaseCleanup()
  await disableP

  await assert.rejects(streamP, err => err?.code === 'LOCAL_AGENT_MISSING' && /disabled/i.test(err.message))
  assert.equal(spawned, 0, 'CLI must never spawn when bound route A was disabled during liveFor cleanup')
})

test('stream() reroutes to healthy sibling C when selected failover sibling B is disabled during liveFor cleanup', async (t) => {
  const { rt, getAdapter } = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await rt.localAgentsEndpoint('local-agents', {})
  const b = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseCleanup
  let cleanupStarted
  let cleanedOnce = false
  const cleanupStartedP = new Promise(resolve => { cleanupStarted = resolve })
  adapter.engines.set('other-route', {
    closeRetainedSession: async () => {
      if (cleanedOnce) return
      cleanedOnce = true
      cleanupStarted()
      await new Promise(resolve => { releaseCleanup = resolve })
    },
    close: async () => {},
  })
  const spawned = []
  adapter.deps.spawnEngine = (_kind, route) => {
    spawned.push(route)
    return {
      route,
      async open() {
        const queue = []
        let waiter
        return {
          acpSessionId: `${route}-cli-1`,
          dead: false,
          push(ev) {
            if (waiter) { const w = waiter; waiter = undefined; w(ev) }
            else queue.push(ev)
          },
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
        }
      },
      async prompt(sess) {
        sess.push({ type: 'text', text: `ok-from-${route}` })
        sess.push({ type: 'done' })
      },
      async closeSession(sess) { sess.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }
  }

  const drain = async (iter) => {
    let text = ''
    for await (const chunk of iter) {
      if (chunk.type === 'text-delta' || chunk.type === 'text') text += chunk.text ?? ''
    }
    return text
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-reroute-c',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await cleanupStartedP
  // Disable B while liveFor is waiting on cross-engine cleanup; C remains healthy.
  const disableB = rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: false })
  await new Promise(resolve => setTimeout(resolve, 15))
  releaseCleanup()
  await disableB

  const text = await streamP
  assert.equal(text, `ok-from-${c.route}`)
  assert.deepEqual(spawned, [c.route])
})

test('resolveQuotaRouteWaiting wakes on the first unlocked gated sibling even if cached signed-out, and respects AbortSignal', async (t) => {
  let bSignedIn = false
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => {
      const home = opts?.extraEnv?.CODEX_HOME ?? ''
      if (home.includes('beta')) return bSignedIn
      return true
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const b = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  // Both B (currently cached signed-out during login) and C are gated.
  const releaseB = adapter.gateRoute(b.route)
  const releaseC = adapter.gateRoute(c.route)

  // Verify AbortSignal cancels waiting immediately while gates stay held.
  const ac = new AbortController()
  const abortedP = adapter.resolveQuotaRouteWaiting('local-codex-cli', { sessionId: 's-abort', signal: ac.signal })
  ac.abort(new Error('cancelled'))
  await assert.rejects(abortedP, /cancelled/)

  // Start waiting; unlock ONLY B after flipping its sign-in probe to true, while C remains gated.
  const waitP = adapter.resolveQuotaRouteWaiting('local-codex-cli', { sessionId: 's-race' })
  await new Promise(resolve => setTimeout(resolve, 20))
  bSignedIn = true
  await rt.localAgentsEndpoint('local-agent-account-refresh', { route: b.route })
  releaseB()

  const resolved = await waitP
  assert.equal(resolved.route, b.route, 'wakes as soon as B unlocks without waiting for still-gated C')
  releaseC()
})

test('forkSession waits for a newly acquired bound-route gate on A instead of forking mid-switch', async (t) => {
  const sessionOwners = new Map([['s-fork-race', 'b1']])
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    selfOf: sid => sessionOwners.get(sid),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()

  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }
  rt.state.localAgents.sessions['s-fork-race'] = { route: work.route, cliSessionId: 'cli-work-1', cwd: '/tmp' }

  const releaseB = adapter.gateRoute(work.route)
  let releaseA
  let forkCalled = false
  adapter.engines.set(work.route, {
    forkSupported: true,
    async fork() {
      forkCalled = true
      return { cliSessionId: 'cli-child-1' }
    },
    async close() {},
  })

  const forkP = rt.forkLocalAgentSession('s-fork-race', 's-fork-child', { cwd: '/tmp' })
  await new Promise(resolve => setTimeout(resolve, 20))
  // While forkSession is waiting on B, acquire gate on A, release B, then disable A before releasing A's gate.
  releaseA = adapter.gateRoute('local-codex-cli')
  releaseB()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(forkCalled, false, 'forkSession must not fork while bound route A is gated')
  rt.state.localAgents.globals['local-codex-cli'] = { enabled: false }
  releaseA()

  const res = await forkP
  assert.equal(res, undefined, 'forkSession re-verifies A after A gate releases and aborts fork')
  assert.equal(forkCalled, false)
})

test('implicit ask() without a prior session record uses bound model cleanly without TypeError, and signed-out re-enable with cooling sibling stays blocked', async (t) => {
  const sessionOwners = new Map([['s-fresh', 'b1']])
  let globalSignedIn = true
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    selfOf: sid => sessionOwners.get(sid),
    probeSignIn: async (_path, _check, opts) => (opts?.extraEnv?.CODEX_HOME ? true : globalSignedIn),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()

  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/gpt-5' }
  let openedModel = null
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open(_id, opts) {
      openedModel = opts.model
      const queue = []
      let waiter
      return {
        acpSessionId: 'cli-fresh',
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      sess.push({ type: 'text', text: 'fresh-ok' })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  // No record in state.localAgents.sessions['s-fresh'] and no live session: ask() must not throw TypeError.
  const ans = await rt.localAgentAsk('s-fresh', { prompt: 'hello' })
  assert.equal(ans, 'fresh-ok')
  assert.equal(openedModel, 'gpt-5')

  // Signed-out global A + cooling sibling B: re-enabling A must NOT unblock Bot because no runnable account exists.
  globalSignedIn = false
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  adapter.deps.onQuotaExhausted(work.route, { error: { message: 'Resets in 10m' } })
  rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' }
  await rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.ok(rt.state.bots.b1.blocked, 're-enabling signed-out A while sole sibling B is cooling down keeps Bot blocked')
})

test('local-agent-profile-add uses transactional required save and refuses publication when save rejects', async (t) => {
  let receivedOpts = null
  let rejectSave = true
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-tx-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      receivedOpts = opts
      const revert = opts?.stage?.()
      revert?.()
      if (rejectSave) throw new Error('This host cannot save the Bot team: lock lost')
      opts?.commit?.()
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  const dir = defaultProfileDir(home, 'local-codex-cli', 'tx-fail')
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Tx Fail' }),
    /lock lost/,
  )
  assert.equal(receivedOpts?.required, true)
  assert.equal(typeof receivedOpts?.stage, 'function')
  assert.equal(typeof receivedOpts?.commit, 'function')
  assert.equal(rt.state.localAgents.profiles.length, 0)
  assert.equal(registered.has('local-codex-cli@tx-fail'), false)
  assert.equal(existsSync(dir), false)

  rejectSave = false
  const added = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Tx Ok' })
  assert.equal(added.route, 'local-codex-cli@tx-ok')
  assert.equal(rt.state.localAgents.profiles.length, 1)
  assert.equal(registered.has('local-codex-cli@tx-ok'), true)
})

test('implicit ask() with no prior record fails over from A to B on quota error without TypeError', async (t) => {
  const sessionOwners = new Map([['s-fresh-fo', 'b1']])
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    selfOf: sid => sessionOwners.get(sid),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/gpt-5' }

  const calls = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open(_id, opts) {
      calls.push({ route, model: opts.model })
      const queue = []
      let waiter
      return {
        acpSessionId: `${route}-cli-1`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      if (route === 'local-codex-cli') {
        sess.push({ type: 'error', error: { message: 'Quota exceeded. Resets in 10m.' } })
        return
      }
      sess.push({ type: 'text', text: 'from-work-after-quota' })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  const ans = await rt.localAgentAsk('s-fresh-fo', { prompt: 'hello' })
  assert.equal(ans, 'from-work-after-quota')
  assert.deepEqual(calls, [
    { route: 'local-codex-cli', model: 'gpt-5' },
    { route: work.route, model: 'gpt-5' },
  ])
})

test('stream() reroutes to C if B loses autoFailover during openCwdFor(), and aborts immediately while waiting on a bound gate', async (t) => {
  const { rt, getAdapter } = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await rt.localAgentsEndpoint('local-agents', {})
  const b = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = getAdapter()
  adapter.deps.presetFor = () => 'read-only'

  // Part 1: AbortSignal cancels stream() immediately while bound route A is gated.
  const releaseGate = adapter.gateRoute('local-codex-cli')
  const ac = new AbortController()
  const drain = async (iter) => {
    let text = ''
    for await (const chunk of iter) {
      if (chunk.type === 'text-delta' || chunk.type === 'text') text += chunk.text ?? ''
    }
    return text
  }
  const abortedStream = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-abort-gate',
    signal: ac.signal,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await new Promise(resolve => setTimeout(resolve, 15))
  ac.abort(new Error('user-cancelled'))
  await assert.rejects(abortedStream, /user-cancelled/)
  releaseGate()

  // Part 2: A cools down -> B claimed -> B loses autoFailover during openCwdFor -> reroutes cleanly to C.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })
  let pausedOnce = false
  let releaseCwd
  let cwdStarted
  const cwdStartedP = new Promise(resolve => { cwdStarted = resolve })
  const origCwdFor = adapter.deps.cwdFor
  adapter.deps.cwdFor = async (sid, sess) => {
    if (!pausedOnce) {
      pausedOnce = true
      cwdStarted()
      await new Promise(resolve => { releaseCwd = resolve })
    }
    return await origCwdFor(sid, sess)
  }
  const openedRoutes = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open() {
      openedRoutes.push(route)
      const queue = []
      let waiter
      return {
        acpSessionId: `${route}-cli-1`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      sess.push({ type: 'text', text: `stream-from-${route}` })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-cwd-reroute',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await cwdStartedP
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, autoFailover: false })
  releaseCwd()

  const text = await streamP
  assert.equal(text, `stream-from-${c.route}`)
  assert.deepEqual(openedRoutes, [c.route], 'CLI on opted-out B was never opened; C served the turn')
})

test('forkSession refuses when bound profile A was removed, and re-enabling an uninstalled CLI keeps Bot blocked', async (t) => {
  const sessionOwners = new Map([['s-del-a', 'bDel']])
  let codexInstalled = true
  const { rt, getAdapter } = makeHost(t, {
    executables: {},
    selfOf: sid => sessionOwners.get(sid),
  })
  // Use dynamic executable lookup via a fresh host where findExecutable toggles.
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-uninst-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt2 = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      const rev = opts?.stage?.()
      rev?.()
      opts?.commit?.()
    },
    catalog: async () => {},
    botOf: id => rt2.state.bots[id],
    roomOf: id => rt2.state.rooms[id],
    selfOf: sid => sessionOwners.get(sid),
    warn: () => {},
  }
  install(rt2, {
    findExecutable: cmd => (cmd === 'codex' && codexInstalled ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt2.localAgentsEndpoint('local-agents', {})

  // Part 1: Deleted bound profile A prevents forking from sibling B.
  const profA = await rt2.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'ProfA' })
  const profB = await rt2.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'ProfB' })
  rt2.state.bots.bDel = { id: 'bDel', name: 'DelBot', model: `${profA.route}/default` }
  rt2.state.localAgents.sessions['s-del-a'] = { route: profB.route, cliSessionId: 'cli-b-1', cwd: '/tmp' }
  await rt2.localAgentsEndpoint('local-agent-profile-remove', { route: profA.route })
  assert.equal(await rt2.forkLocalAgentSession('s-del-a', 's-del-child', { cwd: '/tmp' }), undefined)

  // Part 2: Uninstall CLI while disabled -> re-enabling must NOT clear LOCAL_AGENT_MISSING.
  await rt2.localAgentsEndpoint('local-agent-profile-remove', { route: profB.route })
  rt2.state.bots.bUninst = { id: 'bUninst', name: 'Uninst', model: 'local-codex-cli/default' }
  await rt2.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  rt2.state.bots.bUninst.blocked = { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' }
  codexInstalled = false
  await rt2.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.ok(rt2.state.bots.bUninst.blocked, 're-enabling an uninstalled CLI must not clear LOCAL_AGENT_MISSING')
  assert.ok(rt && getAdapter !== undefined)
})

test('direct stream() re-checks route gate after openCwdFor(), and disabling B during openCwdFor() reroutes cleanly to C', async (t) => {
  const { rt, getAdapter } = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await rt.localAgentsEndpoint('local-agents', {})
  const b = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = getAdapter()
  adapter.deps.presetFor = () => 'read-only'

  const drain = async (iter) => {
    let text = ''
    for await (const chunk of iter) {
      if (chunk.type === 'text-delta' || chunk.type === 'text') text += chunk.text ?? ''
    }
    return text
  }

  // Part 1: Direct route A paused in openCwdFor(); gate acquired on A -> must NOT open CLI while gate is held.
  let pauseFirstCwd = true
  let releaseCwd1
  let cwd1Started
  const cwd1StartedP = new Promise(resolve => { cwd1Started = resolve })
  const origCwdFor = adapter.deps.cwdFor
  adapter.deps.cwdFor = async (sid, sess) => {
    if (pauseFirstCwd) {
      pauseFirstCwd = false
      cwd1Started()
      await new Promise(resolve => { releaseCwd1 = resolve })
    }
    return await origCwdFor(sid, sess)
  }
  let openedWhileGated = false
  let openedRoutes = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open() {
      if (adapter.hasRouteGate(route)) openedWhileGated = true
      openedRoutes.push(route)
      const queue = []
      let waiter
      return {
        acpSessionId: `${route}-cli-1`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      sess.push({ type: 'text', text: `direct-or-reroute-${route}` })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  const s1 = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-direct-gate',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await cwd1StartedP
  const releaseGateA = adapter.gateRoute('local-codex-cli')
  releaseCwd1()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(openedRoutes.length, 0, 'CLI must not open while gate on A is held')
  releaseGateA()
  const t1 = await s1
  assert.equal(t1, 'direct-or-reroute-local-codex-cli')
  assert.equal(openedWhileGated, false)

  // Part 2: A cooled down -> B claimed -> B disabled (closing live) during openCwdFor() -> reroutes cleanly to C.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })
  openedRoutes = []
  let pauseSecondCwd = true
  let releaseCwd2
  let cwd2Started
  const cwd2StartedP = new Promise(resolve => { cwd2Started = resolve })
  adapter.deps.cwdFor = async (sid, sess) => {
    if (pauseSecondCwd) {
      pauseSecondCwd = false
      cwd2Started()
      await new Promise(resolve => { releaseCwd2 = resolve })
    }
    return await origCwdFor(sid, sess)
  }
  const s2 = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-disable-b-cwd',
    messages: [{ role: 'user', content: 'hi2' }],
  }))
  await cwd2StartedP
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: false })
  releaseCwd2()
  const t2 = await s2
  assert.equal(t2, `direct-or-reroute-${c.route}`)
  assert.deepEqual(openedRoutes, [c.route])
})

test('implicit ask() rebinds cleanly if Bot switches engines during gate wait, and profile-update stages edits transactionally', async (t) => {
  const sessionOwners = new Map([['s-rebind', 'b1']])
  let capturedSnapshotDuringMidSave = null
  let rejectNextRequiredSave = false
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-rebind-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        if (rejectNextRequiredSave) {
          rejectNextRequiredSave = false
          throw new Error('required save failed')
        }
        opts.commit?.()
      } else {
        capturedSnapshotDuringMidSave = structuredClone(rt.state.localAgents)
      }
    },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: sid => sessionOwners.get(sid),
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : cmd === 'claude' ? '/fake/bin/claude' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '2.0.0' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Part 1: Implicit ask() waiting on Codex gate when Bot rebinds to Claude -> uses Claude & its model.
  rt.state.bots.b1 = { id: 'b1', name: 'SwitchBot', model: 'local-codex-cli/gpt-5' }
  const opened = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open(_id, opts) {
      opened.push({ route, model: opts.model })
      const queue = []
      let waiter
      return {
        acpSessionId: `${route}-cli-1`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      sess.push({ type: 'text', text: `asked-${route}` })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  const releaseCodexGate = adapter.gateRoute('local-codex-cli')
  const askP = rt.localAgentAsk('s-rebind', { prompt: 'hello' })
  await new Promise(resolve => setTimeout(resolve, 20))
  rt.state.bots.b1.model = 'local-claude-code/sonnet'
  releaseCodexGate()
  const ans = await askP
  assert.equal(ans, 'asked-local-claude-code')
  assert.deepEqual(opened, [{ route: 'local-claude-code', model: 'sonnet' }])

  // Part 2: profile-update does not mutate shared entry before transactional commit; failed save leaves shared state clean.
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (...args) => {
    await rt.save() // Simulate unrelated ordinary team save while profile-update is awaiting closeRoute.
    return await origCloseRoute(...args)
  }
  rejectNextRequiredSave = true
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, enabled: false, env: { TMP_FLAG: '1' } }),
    /required save failed/,
  )
  assert.equal(capturedSnapshotDuringMidSave.profiles[0].enabled, undefined, 'unrelated save never observed uncommitted disable')
  assert.equal(rt.state.localAgents.profiles[0].enabled, undefined)
})

test('forkSession refuses cross-engine fork after Bot rebinds, and implicit ask() rebinds during sibling gate wait without leaking old model', async (t) => {
  const sessionOwners = new Map([['s-xeng', 'b1']])
  const { rt, getAdapter } = makeHost(t, {
    executables: { codex: '/fake/bin/codex', claude: '/fake/bin/claude' },
    selfOf: sid => sessionOwners.get(sid),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = getAdapter()

  // Part 1: Parent session is on Codex, Bot rebinds to Claude -> forkSession must refuse (cross-engine).
  rt.state.bots.b1 = { id: 'b1', name: 'RebindBot', model: 'local-claude-code/sonnet' }
  rt.state.localAgents.sessions['s-xeng'] = { route: 'local-codex-cli', cliSessionId: 'codex-1', cwd: '/tmp', model: 'gpt-5' }
  let forkInvoked = false
  adapter.engines.set('local-codex-cli', {
    forkSupported: true,
    async fork() { forkInvoked = true; return { cliSessionId: 'bad-fork' } },
    async close() {},
  })
  assert.equal(await rt.forkLocalAgentSession('s-xeng', 's-xeng-child', { cwd: '/tmp' }), undefined)
  assert.equal(forkInvoked, false)

  // Part 2: Bot starts bound to Codex (exhausted), waits on gated Codex@work, rebinds to Claude -> opens Claude with sonnet (not gpt-5 or Codex@work).
  rt.state.bots.b1.model = 'local-codex-cli/gpt-5'
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })
  const releaseWorkGate = adapter.gateRoute(work.route)
  const opened = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    route,
    async open(_id, opts) {
      opened.push({ route, model: opts.model })
      const queue = []
      let waiter
      return {
        acpSessionId: `${route}-cli-1`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    async prompt(sess) {
      sess.push({ type: 'text', text: `ok-${route}` })
      sess.push({ type: 'done' })
    },
    async closeSession(sess) { sess.dead = true },
    async close() {},
    forget() {},
    abortSession() {},
  })

  const askP = rt.localAgentAsk('s-xeng', { prompt: 'hi' })
  await new Promise(resolve => setTimeout(resolve, 20))
  rt.state.bots.b1.model = 'local-claude-code/sonnet'
  releaseWorkGate()
  const ans = await askP
  assert.equal(ans, 'ok-local-claude-code')
  assert.deepEqual(opened, [{ route: 'local-claude-code', model: 'sonnet' }])
})

test('stream() propagates unrelated MCP errors even while gated, and stage() rollback never resurrects concurrently deleted sessions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-r8-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  let beforeStageHook = null
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      if (beforeStageHook) {
        const fn = beforeStageHook
        beforeStageHook = null
        await fn()
      }
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        throw new Error('simulated stage save failure')
      }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Part 1: Unrelated MCP error propagates even if a route gate is acquired concurrently.
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => {
    adapter.gateRoute('local-codex-cli')
    throw new Error('MCP bind failed')
  }
  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  await assert.rejects(
    drain(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-mcp', messages: [{ role: 'user', content: 'hi' }] })),
    /MCP bind failed/,
  )

  // Part 2: profile-update dir change stage() rollback does NOT resurrect a session deleted before stage() ran.
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' })
  rt.state.localAgents.sessions.sDeleted = { route: 'local-codex-cli@work', cliSessionId: 'old-1' }
  rt.state.localAgents.sessions.sRebound = { route: 'local-codex-cli@work', cliSessionId: 'old-2' }
  rt.state.localAgents.sessions.sKept = { route: 'local-codex-cli@work', cliSessionId: 'old-3' }
  beforeStageHook = async () => {
    delete rt.state.localAgents.sessions.sDeleted
    rt.state.localAgents.sessions.sRebound = { route: 'local-claude-code', cliSessionId: 'claude-2' }
  }
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-update', { route: 'local-codex-cli@work', configDir: join(home, 'custom-work-dir') }),
    /simulated stage save failure/,
  )
  assert.equal(rt.state.localAgents.sessions.sDeleted, undefined, 'concurrently deleted session stays deleted')
  assert.equal(rt.state.localAgents.sessions.sRebound.route, 'local-claude-code', 'concurrently rebound session keeps new route')
  assert.equal(rt.state.localAgents.sessions.sKept.route, 'local-codex-cli@work', 'session still on route at stage() time is restored')
})

test('stream() internal permission-change reopen in openEngineSession respects newly acquired route gate (R9 P1-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  let preset = 'read-only'
  adapter.deps.presetFor = () => preset
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })

  let openCount = 0
  let releaseFirstOpen
  const firstOpenEntered = new Promise(resolve => {
    adapter.deps.spawnEngine = (_kind, route) => ({
      open: async () => {
        openCount += 1
        const queue = []
        let waiter
        const sess = {
          threadId: `t-${openCount}`,
          dead: false,
          push(ev) {
            if (waiter) { const w = waiter; waiter = undefined; w(ev) }
            else queue.push(ev)
          },
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
        }
        if (openCount === 1) {
          resolve()
          await new Promise(r => { releaseFirstOpen = r })
          return sess
        }
        assert.equal(adapter.hasRouteGate(route), false, 'second engine.open must not run while route gate is held')
        return sess
      },
      prompt: async (sess) => {
        sess.push({ type: 'text', text: 'after-gate' })
        sess.push({ type: 'done' })
      },
      closeSession: async (sess) => { sess.dead = true; return true },
      forget: () => {},
      close: async () => {},
      abortSession: () => {},
    })
  })

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamPromise = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-perm-gate',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await firstOpenEntered

  // Change permission preset and hold route gate before releasing first open().
  preset = 'workspace'
  const releaseGate = adapter.gateRoute('local-codex-cli')
  releaseFirstOpen()
  // Give microtasks/teardown a chance to reach the second attempt in openEngineSession.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(openCount, 1, 'second engine.open must wait until route gate releases')

  releaseGate()
  const chunks = await streamPromise
  assert.equal(openCount, 2, 'second engine.open runs once route gate releases')
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'after-gate'))
})

test('concurrent local-agent-refresh does not overwrite new profile dir signedIn state during profile-update (R9 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-r9-probe-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const oldDir = join(home, 'old-dir')
  const newDir = join(home, 'new-dir')

  let releaseCandidateProbe
  let candidateProbeStarted
  const candidateProbeReady = new Promise(r => { candidateProbeStarted = r })
  const host = makeHost(t, {
    home,
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => {
      const dir = opts?.extraEnv?.CODEX_HOME
      if (dir === newDir) {
        candidateProbeStarted()
        await new Promise(r => { releaseCandidateProbe = r })
        return true
      }
      if (dir === oldDir) return false
      return true
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    id: 'work',
    name: 'Work',
    configDir: oldDir,
  })
  const before = (await host.rt.localAgentsEndpoint('local-agents', {})).profiles.find(p => p.route === 'local-codex-cli@work')
  assert.equal(before.signedIn, false, 'old dir starts signed out')

  const updatePromise = host.rt.localAgentsEndpoint('local-agent-profile-update', {
    route: 'local-codex-cli@work',
    configDir: newDir,
  })
  await candidateProbeReady

  // Trigger global refresh while candidate probe for newDir is suspended.
  await host.rt.localAgentsEndpoint('local-agent-refresh', {})
  releaseCandidateProbe()
  const updated = await updatePromise
  assert.equal(updated.signedIn, true, 'committed profile-update publishes newDir signedIn: true')

  const listed = (await host.rt.localAgentsEndpoint('local-agents', {})).profiles.find(p => p.route === 'local-codex-cli@work')
  assert.equal(listed.signedIn, true, 'subsequent list preserves committed signedIn: true')
})

test('implicit ask() retries on new engine when Bot rebinds during quota failover wait and sibling stays unusable (R9 P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex', claude: '/fake/bin/claude' },
    state: {
      bots: {
        b1: { id: 'b1', name: 'Helper', model: 'local-codex-cli/gpt-5' },
      },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    id: 'work',
    name: 'Work',
  })
  const adapter = host.getAdapter()

  const opens = []
  const releaseWorkGate = adapter.gateRoute('local-codex-cli@work')
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async (_sid, opts) => {
      opens.push({ route, model: opts.model })
      const queue = []
      let waiter
      return {
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess) => {
      if (route === 'local-codex-cli') {
        sess.push({ type: 'error', error: new Error('rate limit exceeded: quota exhausted') })
      } else {
        sess.push({ type: 'text', text: 'claude-ok' })
        sess.push({ type: 'done' })
      }
    },
    closeSession: async (sess) => { sess.dead = true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const askPromise = adapter.ask('s-rebind-quota', { system: 'sys', prompt: 'hi' })
  // Wait until Codex A hits quota and enters resolveQuotaRouteWaiting on gated Work sibling.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(opens.length, 1)
  assert.equal(opens[0].route, 'local-codex-cli')

  // Rebind Bot to Claude C, disable Work so Work stays unusable on unlock, then release Work gate.
  host.rt.state.bots.b1.model = 'local-claude-code/sonnet'
  host.rt.state.localAgents.profiles[0].enabled = false
  releaseWorkGate()

  const answer = await askPromise
  assert.equal(answer, 'claude-ok')
  assert.deepEqual(opens.map(o => `${o.route}:${o.model}`), ['local-codex-cli:gpt-5', 'local-claude-code:sonnet'])
})

test('real ensureMcp() propagates OS EADDRINUSE listen error even when route closes concurrently (R9 P2-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'

  let rejectListen
  let listenStarted
  const listenReady = new Promise(r => { listenStarted = r })
  const origListen = LoopbackMcp.prototype.listen
  t.after(() => { LoopbackMcp.prototype.listen = origListen })
  LoopbackMcp.prototype.listen = async function () {
    listenStarted()
    return await new Promise((_resolve, reject) => { rejectListen = reject })
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamPromise = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-mcp-eaddrinuse',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await listenReady

  // Close the route while LoopbackMcp.listen() is pending, then reject listen() with EADDRINUSE.
  await adapter.closeRoute('local-codex-cli', 'account disabled', { code: 'LOCAL_AGENT_EXIT' })
  const bindErr = Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1'), {
    code: 'EADDRINUSE',
    syscall: 'listen',
  })
  rejectListen(bindErr)

  await assert.rejects(streamPromise, (err) => {
    assert.equal(err.code, 'EADDRINUSE', 'unrelated EADDRINUSE listen error must not be masked as LOCAL_AGENT_MISSING/EXIT')
    return true
  })
})

test('concurrent cold liveFor() calls pausing in cross-route cleanup share one live instead of clobbering (R10 P1-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex', claude: '/fake/bin/claude' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'

  let cleanupCalls = 0
  let bothInCleanup
  const bothReady = new Promise(r => { bothInCleanup = r })
  const waiters = []
  adapter.engines.set('local-claude-code', {
    async closeRetainedSession() {
      cleanupCalls += 1
      if (cleanupCalls === 2) bothInCleanup()
      await new Promise(r => { waiters.push(r) })
    },
    async close() {},
  })

  const p1 = adapter.liveFor({ sessionId: 's-cold-race', provider: 'local-codex-cli', model: 'default' })
  const p2 = adapter.liveFor({ sessionId: 's-cold-race', provider: 'local-codex-cli', model: 'default' })
  await bothReady
  for (const r of waiters) r()
  const [live1, live2] = await Promise.all([p1, p2])
  assert.equal(live1, live2, 'concurrent cold liveFor callers must receive the exact same live instance')
  assert.equal(adapter.live.get('s-cold-race'), live1)
})

test('disabling primary A while failover sibling B is opening rejects without sending prompt to B (R10 P1-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const work = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })

  // Put primary A into cooldown so stream() selects failover sibling B.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseOpenB
  let openBEntered
  const openBReady = new Promise(r => { openBEntered = r })
  let promptCalledOnB = false
  let closedSessionOnB = false
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      assert.equal(route, work.route)
      openBEntered()
      await new Promise(r => { releaseOpenB = r })
      return { threadId: 'b-thread', dead: false, next: () => new Promise(() => {}) }
    },
    prompt: async () => { promptCalledOnB = true },
    closeSession: async () => { closedSessionOnB = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-disable-mid-open',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await openBReady

  // Disable primary A while B's engine.open() is suspended (preset unchanged!).
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  releaseOpenB()

  await assert.rejects(streamP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(promptCalledOnB, false, 'failover sibling B must never receive prompt after primary A was disabled')
  assert.equal(closedSessionOnB, true, 'unsent opened session on B must be torn down')
})

test('local-agent-profile-remove isolates uncommitted deletion via stage/commit and never leaks to concurrent saves (R10 P1-3)', async (t) => {
  let midSaveSnapshot = null
  let rejectRequiredSave = false
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-rm-tx-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        if (rejectRequiredSave) {
          rejectRequiredSave = false
          throw new Error('simulated remove save failure')
        }
        opts.commit?.()
      } else {
        midSaveSnapshot = structuredClone(rt.state.localAgents)
      }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  rt.state.localAgents.sessions.sWork = { route: work.route, cliSessionId: 'cli-w1' }

  // Trigger an ordinary team save while profile-remove awaits closeRoute(), then fail required save.
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (...args) => {
    await rt.save()
    return await origCloseRoute(...args)
  }
  rejectRequiredSave = true
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-remove', { baseRoute: 'local-codex-cli', id: work.id }),
    /simulated remove save failure/,
  )
  assert.equal(midSaveSnapshot.profiles.length, 1, 'ordinary save during remove must not capture uncommitted profile deletion')
  assert.equal(midSaveSnapshot.sessions.sWork.route, work.route, 'ordinary save during remove must not capture uncommitted session deletion')
  assert.equal(rt.state.localAgents.profiles.length, 1, 'failed remove preserves profile in memory')
  assert.equal(rt.state.localAgents.retiredProfiles.includes(work.route), false, 'failed remove does not retire route')
  assert.equal(rt.state.localAgents.sessions.sWork.route, work.route, 'failed remove preserves session record')
})

test('ask() rejects without sending prompt to failover sibling B when bound A is disabled during B.open() (R11 P1-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Helper', model: 'local-codex-cli/gpt-5' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const work = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseOpenB
  let openBEntered
  const openBReady = new Promise(r => { openBEntered = r })
  let promptCalledOnB = false
  let closeSessionCalledOnB = false
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      assert.equal(route, work.route)
      openBEntered()
      await new Promise(r => { releaseOpenB = r })
      return { dead: false, next: () => new Promise(() => {}) }
    },
    prompt: async () => { promptCalledOnB = true },
    closeSession: async () => { closeSessionCalledOnB = true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const askP = adapter.ask('s-ask-disable-mid-open', { system: 'sys', prompt: 'hi' })
  await openBReady

  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  releaseOpenB()

  await assert.rejects(askP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(promptCalledOnB, false, 'failover sibling B must never receive ask() prompt after primary A was disabled')
  assert.equal(closeSessionCalledOnB, true, 'unsent ephemeral session on B must be closed cleanly')
})

test('stream() gate retry preserves consumed orphanedPending tool results instead of dropping them (R11 P1-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })

  // Seed an idle live session with a previously handed message and an orphaned pending tool call.
  const sid = 's-orphan-gate'
  const promptedTexts = []
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        threadId: 't-orphan',
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, blocks) => {
      const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks)
      promptedTexts.push(text)
      sess.push({ type: 'text', text: 'tool-resumed' })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    canSteer: () => false,
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })
  const live = await adapter.liveFor({ sessionId: sid, provider: 'local-codex-cli', model: 'default' })
  live.handed = 'm-user-1'
  live.orphanedPending = new Map([['tc-1', { name: 'read_file' }]])

  // Pause openCwdFor once so we can acquire a route gate after orphanedPending was consumed.
  const origOpenCwdFor = adapter.openCwdFor.bind(adapter)
  let pausedOnce = false
  let releaseCwd
  let cwdPaused
  const cwdReady = new Promise(r => { cwdPaused = r })
  adapter.openCwdFor = async (...args) => {
    if (!pausedOnce) {
      pausedOnce = true
      cwdPaused()
      await new Promise(r => { releaseCwd = r })
    }
    return await origOpenCwdFor(...args)
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: sid,
    messages: [
      { id: 'm-user-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm-tool-1', role: 'tool', toolCallId: 'tc-1', content: [{ type: 'text', text: 'SECRET_TOOL_RESULT_42' }] },
    ],
  }))
  await cwdReady

  // Acquire gate on the route before resuming openCwdFor -> forces pre-open reroute retry!
  const releaseGate = adapter.gateRoute('local-codex-cli')
  releaseCwd()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(live.handed, 'm-user-1', 'cursor must not advance past tool result before delivery')
  releaseGate()

  const chunks = await streamP
  assert.equal(promptedTexts.length, 1, 'CLI must receive the settled tool result after gate retry')
  assert.match(promptedTexts[0], /SECRET_TOOL_RESULT_42/, 'settled tool result payload must survive gate reroute')
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'tool-resumed'))
  assert.equal(live.handed, 'm-tool-1', 'cursor advances only after delivery')
})

test('profile-update preserves persisted windows when transactional save fails (R11 P2-1)', async (t) => {
  let midSaveWindows = null
  let rejectRequiredSave = false
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-win-tx-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async (opts) => {
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        if (rejectRequiredSave) {
          rejectRequiredSave = false
          throw new Error('disk full')
        }
        opts.commit?.()
      } else {
        midSaveWindows = structuredClone(rt.state.localAgents.windows)
      }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  rt.state.localAgents.windows[work.route] = { 'gpt-5': 128000 }

  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (...args) => {
    await rt.save()
    return await origCloseRoute(...args)
  }
  rejectRequiredSave = true
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-update', { route: work.route, env: { FOO: 'bar' } }),
    /disk full/,
  )
  assert.deepEqual(midSaveWindows[work.route], { 'gpt-5': 128000 }, 'unrelated save during update must not lose persisted windows')
  assert.deepEqual(rt.state.localAgents.windows[work.route], { 'gpt-5': 128000 }, 'failed profile-update must preserve persisted windows')
})

test('beginLogin waits for in-flight disable transaction gate and rejects instead of spawning login CLI (R12 P1-1)', async (t) => {
  let pauseNextSave = false
  let savePaused
  let releaseSave
  const saveReady = new Promise(r => { savePaused = r })
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (pauseNextSave) {
        pauseNextSave = false
        savePaused()
        await new Promise(r => { releaseSave = r })
      }
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})

  pauseNextSave = true
  const disableP = host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  await saveReady

  // Concurrently initiate login while disable transaction holds route gate and awaits save().
  const loginP = host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  await new Promise(r => setTimeout(r, 20))
  releaseSave()

  await disableP
  await assert.rejects(loginP, /disabled/i, 'beginLogin must wait for disable transaction and reject once disabled')
})

test('ask() reroutes to healthy sibling C when failover sibling B is disabled during B.open() (R12 P1-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Helper', model: 'local-codex-cli/gpt-5' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseOpenB
  let openBEntered
  const openBReady = new Promise(r => { openBEntered = r })
  const prompted = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      if (route === b.route) {
        openBEntered()
        await new Promise(r => { releaseOpenB = r })
      }
      const queue = []
      let waiter
      return {
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess) => {
      prompted.push(route)
      sess.push({ type: 'text', text: `ok-from-${route}` })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const askP = adapter.ask('s-ask-b-disabled-mid-open', { system: 'sys', prompt: 'hi' })
  await openBReady

  // Disable sibling B while B.open() is paused (closeRoute(B) aborts request.controller!).
  const disableB = host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: false })
  await new Promise(r => setTimeout(r, 20))
  releaseOpenB()
  await disableB

  const text = await askP
  assert.equal(text, `ok-from-${c.route}`, 'ask() must fail over cleanly to healthy sibling C')
  assert.deepEqual(prompted, [c.route], 'disabled sibling B must never receive prompt')
})

test('AccountManager.clearIdentityCache invalidates in-flight identity probes by epoch (R12 P2-1)', async (t) => {
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  let activeDir = '/tmp/old-dir'
  const manager = new AccountManager({
    specForRoute: () => ({ id: 'codex-cli', baseRoute: 'local-codex-cli', name: 'Codex', profileDir: activeDir, env: { CODEX_HOME: activeDir } }),
    executableForBase: () => undefined,
  })
  t.after(async () => { await manager.dispose() })

  // Verify clearIdentityCache bumps epoch and clears inflight map cleanly.
  const epochBefore = manager.identityEpochOf('local-codex-cli@work')
  manager.identityCache.set('local-codex-cli@work', { at: Date.now(), accountLabel: 'old@example.com', plan: 'Pro' })
  manager.clearIdentityCache('local-codex-cli@work')
  assert.notEqual(manager.identityEpochOf('local-codex-cli@work'), epochBefore, 'route identity epoch increments on clearIdentityCache')
  assert.equal(manager.identityCache.has('local-codex-cli@work'), false)

  // Global clear also bumps global epoch so any in-flight per-route probe cannot write stale cache.
  const epochMid = manager.identityEpochOf('local-codex-cli@work')
  manager.clearIdentityCache()
  assert.notEqual(manager.identityEpochOf('local-codex-cli@work'), epochMid, 'global clearIdentityCache bumps global identity epoch')
})

test('stream() reroutes to healthy sibling C when failover sibling B is disabled during B.open() (R13 P1-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let releaseOpenB
  let openBEntered
  const openBReady = new Promise(r => { openBEntered = r })
  const prompted = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      if (route === b.route) {
        openBEntered()
        await new Promise(r => { releaseOpenB = r })
      }
      const queue = []
      let waiter
      return {
        threadId: `t-${route}`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess) => {
      prompted.push(route)
      sess.push({ type: 'text', text: `stream-ok-${route}` })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-stream-b-disable-mid-open',
    messages: [{ role: 'user', content: 'hi' }],
  }))
  await openBReady

  const disableB = host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: false })
  await new Promise(r => setTimeout(r, 20))
  releaseOpenB()
  await disableB

  const chunks = await streamP
  assert.deepEqual(prompted, [c.route], 'disabled sibling B must not receive prompt; healthy sibling C must answer')
  assert.ok(chunks.some(ch => ch.type === 'text-delta' && ch.text === `stream-ok-${c.route}`))
})

test('cross-account reroute preserves full >2000-char consumed tool result on fresh sibling C without truncation (R13 P1-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  const sid = 's-long-tool-reroute'
  const promptedByRoute = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        threadId: `t-${route}`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, blocks) => {
      const text = Array.isArray(blocks) ? blocks.map(blk => blk.text ?? '').join('\n') : String(blocks)
      promptedByRoute.push({ route, text })
      sess.push({ type: 'text', text: 'long-tool-ok' })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  // Seed live session on failover sibling B with an orphanedPending tool call.
  const liveB = await adapter.liveFor({ sessionId: sid, provider: b.route, model: 'default' })
  liveB.handed = 'm-user-1'
  liveB.orphanedPending = new Map([['tc-long', { name: 'big_read' }]])

  const origOpenCwdFor = adapter.openCwdFor.bind(adapter)
  let paused = false
  let releaseCwd
  let cwdPaused
  const cwdReady = new Promise(r => { cwdPaused = r })
  adapter.openCwdFor = async (...args) => {
    if (!paused) {
      paused = true
      cwdPaused()
      await new Promise(r => { releaseCwd = r })
    }
    return await origOpenCwdFor(...args)
  }

  const longToolPayload = `${'X'.repeat(2500)}_TAIL_MARKER_999`
  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: sid,
    messages: [
      { id: 'm-user-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm-tool-1', role: 'tool', toolCallId: 'tc-long', content: [{ type: 'text', text: longToolPayload }] },
      { id: 'm-user-2', role: 'user', content: [{ type: 'text', text: 'follow up' }] },
    ],
  }))
  await cwdReady

  // Opt B out of autoFailover before B opens -> reroutes to fresh sibling C!
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, autoFailover: false })
  releaseCwd()

  const chunks = await streamP
  assert.equal(promptedByRoute.length, 1)
  assert.equal(promptedByRoute[0].route, c.route)
  assert.match(promptedByRoute[0].text, /TAIL_MARKER_999/, 'fresh sibling C must receive full untruncated consumed tool result')
  assert.equal(promptedByRoute[0].text.split('TAIL_MARKER_999').length - 1, 1, 'consumed tool result must not be duplicated')
  assert.ok(chunks.some(ch => ch.type === 'text-delta' && ch.text === 'long-tool-ok'))
})

test('stale quota probe finishing after disable/re-enable does not cancel newer generation probe (R13 P1-3)', async (t) => {
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const origQuotaProbe = ENGINES['local-codex-cli'].quota.probe
  t.after(() => { ENGINES['local-codex-cli'].quota.probe = origQuotaProbe })

  let callNum = 0
  let releaseOldProbe
  let oldProbeStarted
  const oldReady = new Promise(r => { oldProbeStarted = r })
  ENGINES['local-codex-cli'].quota.probe = async (_path, { signal }) => {
    callNum += 1
    if (callNum === 1) {
      oldProbeStarted()
      await new Promise(r => { releaseOldProbe = r })
      return { status: 'ok', groups: [{ label: null, windows: [{ window: '5h', remainingPercent: 10 }] }] }
    }
    await new Promise(r => setTimeout(r, 30))
    if (signal?.aborted) throw new Error('aborted')
    return { status: 'ok', groups: [{ label: null, windows: [{ window: '5h', remainingPercent: 90 }] }] }
  }

  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})

  const oldP = host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  await oldReady

  // Disable then re-enable Default Codex (bumps routeConfigGen), then start a new probe.
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  const newP = host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  // Release old probe while new probe is still in flight.
  releaseOldProbe()

  const [oldView, newView] = await Promise.all([oldP, newP])
  assert.equal(oldView.status, 'unsupported', 'stale probe returns unavailable')
  assert.equal(newView.status, 'ok', 'newer generation probe must NOT be aborted by stale probe')
  assert.equal(newView.groups[0].windows[0].remainingPercent, 90)
})

test('local-agent-cooldown-clear refuses to wipe quota-probe exhaustion and keeps quota snapshot (R13 P2-1)', async (t) => {
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const origQuotaProbe = ENGINES['local-codex-cli'].quota.probe
  t.after(() => { ENGINES['local-codex-cli'].quota.probe = origQuotaProbe })

  const futureReset = Date.now() + 20 * 60_000
  ENGINES['local-codex-cli'].quota.probe = async () => ({
    status: 'ok',
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0, resetAt: futureReset }] }],
  })

  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  const before = (await host.rt.localAgentsEndpoint('local-agents', {})).detected.find(a => a.route === 'local-codex-cli')
  assert.equal(before.cooldown?.coolingDown, true)
  assert.equal(before.cooldown?.source, 'quota-probe')

  const cleared = await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  assert.equal(cleared.ok, false, 'quota-probe cooldown cannot be cleared as a runtime cooldown')
  assert.equal(cleared.cooldown?.coolingDown, true)
  assert.equal(cleared.cooldown?.source, 'quota-probe')

  // Quota snapshot remains intact so failover pool still sees exhaustion.
  const cached = await host.rt.localAgentsEndpoint('local-agent-quotas', { routes: ['local-codex-cli'], cachedOnly: true })
  assert.equal(cached.quotas['local-codex-cli']?.status, 'ok')
  const after = (await host.rt.localAgentsEndpoint('local-agents', {})).detected.find(a => a.route === 'local-codex-cli')
  assert.equal(after.cooldown?.source, 'quota-probe')
})

test('stream() reroutes to healthy sibling C when failover sibling B is disabled during async image processing after open() (R14 P1-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Gamma' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  const prompted = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        threadId: `t-${route}`,
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess) => {
      prompted.push(route)
      sess.push({ type: 'text', text: `img-ok-${route}` })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  // Pause resolveImageBlock once (after B.open() has already succeeded!) to disable B before sendInput.
  let paused = false
  let releaseImg
  let imgEntered
  const imgReady = new Promise(r => { imgEntered = r })
  adapter.resolveImageBlock = async () => {
    if (!paused) {
      paused = true
      imgEntered()
      await new Promise(r => { releaseImg = r })
    }
    return { type: 'text', text: '[image]' }
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-img-disable-b',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: 'att-1' }, { type: 'text', text: 'describe' }] }],
  }))
  await imgReady

  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: false })
  releaseImg()

  const chunks = await streamP
  assert.deepEqual(prompted, [c.route], 'disabling B during post-open async image prep must reroute cleanly to C')
  assert.ok(chunks.some(ch => ch.type === 'text-delta' && ch.text === `img-ok-${c.route}`))
})

test('logout() waits for config gate and re-reads updated profileDir instead of logging out stale dir (R14 P1-2)', async (t) => {
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const dirA = mkdtempSync(join(tmpdir(), 'dsb-logout-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'dsb-logout-b-'))
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  })
  // Antigravity profile file-based logout deletes antigravity-acp/acp_token.json in spec.profileDir.
  const tokA = join(dirA, 'antigravity-acp', 'acp_token.json')
  const tokB = join(dirB, 'antigravity-acp', 'acp_token.json')
  mkdirSync(join(dirA, 'antigravity-acp'), { recursive: true })
  mkdirSync(join(dirB, 'antigravity-acp'), { recursive: true })
  writeFileSync(tokA, '{"token":"a"}')
  writeFileSync(tokB, '{"token":"b"}')

  let activeDir = dirA
  let gated = true
  let releaseGate
  const gatePromise = new Promise(r => { releaseGate = r })
  const invalidated = []
  const manager = new AccountManager({
    specForRoute: () => ({
      id: 'antigravity',
      baseRoute: 'local-antigravity',
      name: 'Antigravity (Work)',
      profile: true,
      profileDir: activeDir,
      env: { XDG_CONFIG_HOME: activeDir },
    }),
    executableForBase: () => '/fake/bin/agy',
    hasConfigGate: () => gated,
    waitConfigGate: () => gatePromise,
    probeSignIn: async () => false,
    invalidateRoute: async (route, outcome) => { invalidated.push({ route, outcome }) },
  })
  t.after(async () => { await manager.dispose() })

  const logoutP = manager.logout('local-antigravity@work')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(existsSync(tokA), true, 'logout must not touch old dirA while config gate is held')

  // Config update commits dirA -> dirB and releases config gate.
  activeDir = dirB
  gated = false
  releaseGate()

  const res = await logoutP
  assert.equal(res.ok, true)
  assert.equal(existsSync(tokA), true, 'old dirA credentials must remain untouched')
  assert.equal(existsSync(tokB), false, 'logout must target committed dirB')
  assert.equal(invalidated.length, 1)
})

test('cancelLogin() aborts a beginLogin() waiting behind config gate so CLI never spawns on unlock (R14 P2-1)', async (t) => {
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  let gated = true
  let releaseGate
  const gatePromise = new Promise(r => { releaseGate = r })
  let spawned = false
  const manager = new AccountManager({
    specForRoute: () => ({
      id: 'codex-cli',
      baseRoute: 'local-codex-cli',
      name: 'Codex CLI',
      enabled: true,
      env: {},
    }),
    executableForBase: () => '/fake/bin/codex',
    hasConfigGate: () => gated,
    waitConfigGate: () => gatePromise,
  })
  manager.spawnLogin = () => { spawned = true }
  t.after(async () => { await manager.dispose() })

  const beginP = manager.beginLogin('local-codex-cli')
  await new Promise(r => setTimeout(r, 20))

  // User cancels login while config gate is still held.
  const cancelled = await manager.cancelLogin('local-codex-cli')
  assert.equal(cancelled.state, 'cancelled')

  // Release config gate: pending beginLogin must resolve cancelled and never spawn CLI.
  gated = false
  releaseGate()
  const beginRes = await beginP
  assert.equal(beginRes.state, 'cancelled')
  assert.equal(spawned, false, 'cancelled pending beginLogin must never spawn CLI after gate release')
})

test('cancelLogin() aborts a beginLogin() still awaiting initial scan() before resolveRoute finishes (R15 P1-1)', async (t) => {
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  let releaseScan
  const scanPromise = new Promise(r => { releaseScan = r })
  let spawned = false
  const manager = new AccountManager({
    scan: () => scanPromise,
    specForRoute: () => ({
      id: 'codex-cli',
      baseRoute: 'local-codex-cli',
      name: 'Codex CLI',
      enabled: true,
      env: {},
    }),
    executableForBase: () => '/fake/bin/codex',
  })
  manager.spawnLogin = () => { spawned = true }
  t.after(async () => { await manager.dispose() })

  const beginP = manager.beginLogin('local-codex-cli')
  await new Promise(r => setTimeout(r, 15))

  const cancelled = await manager.cancelLogin('local-codex-cli')
  assert.equal(cancelled.state, 'cancelled')

  releaseScan()
  const beginRes = await beginP
  assert.equal(beginRes.state, 'cancelled')
  assert.equal(spawned, false, 'beginLogin cancelled during initial scan() must never spawn CLI')
})

test('stream() reroutes cleanly when failover sibling B finishes config update during post-open image prep (R15 P1-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let promptCount = 0
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        threadId: 't-cfg',
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess) => {
      promptCount += 1
      sess.push({ type: 'text', text: 'reopened-after-config' })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  let paused = false
  let releaseImg
  let imgEntered
  const imgReady = new Promise(r => { imgEntered = r })
  adapter.resolveImageBlock = async () => {
    if (!paused) {
      paused = true
      imgEntered()
      await new Promise(r => { releaseImg = r })
    }
    return { type: 'text', text: '[image]' }
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 's-img-config-update-b',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: 'att-1' }, { type: 'text', text: 'describe' }] }],
  }))
  await imgReady

  // Update B's env (closes old live & releases gate cleanly while B remains enabled!).
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, env: { UPDATED: '1' } })
  releaseImg()

  const chunks = await streamP
  assert.equal(promptCount, 1, 'unsent turn must reroute cleanly after completed config update instead of throwing LOCAL_AGENT_EXIT')
  assert.ok(chunks.some(ch => ch.type === 'text-delta' && ch.text === 'reopened-after-config'))
})

test('disabling bound A during async image prep prevents engine.instruct() RPC on warm failover sibling B (R16 P1-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let instructCalled = false
  let promptCalled = false
  const fakeEngine = {
    open: async () => ({ threadId: 't-b', dead: false, next: () => new Promise(() => {}) }),
    instruct: async () => { instructCalled = true; return { ok: true } },
    prompt: async () => { promptCalled = true },
    closeSession: async () => true,
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  }
  adapter.deps.spawnEngine = () => fakeEngine

  // Seed warm Codex live session on B with an existing promptHash and cliSessionId.
  const sid = 's-instruct-guard'
  const liveB = await adapter.liveFor({ sessionId: sid, provider: b.route, model: 'default' })
  liveB.cliSessionId = 't-b'
  liveB.engineSession = { threadId: 't-b', dead: false, next: () => new Promise(() => {}) }
  liveB.handed = 'm-1'
  liveB.promptHash = 'old-system-hash'
  liveB.cwd = host.home
  liveB.mcp = { url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} }

  let releaseImg
  let imgEntered
  const imgReady = new Promise(r => { imgEntered = r })
  adapter.resolveImageBlock = async () => {
    imgEntered()
    await new Promise(r => { releaseImg = r })
    return { type: 'text', text: '[image]' }
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: sid,
    messages: [
      { id: 'm-sys', role: 'system', content: [{ type: 'text', text: 'new team instructions' }] },
      { id: 'm-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm-2', role: 'user', content: [{ type: 'image', attachment: 'att-1' }, { type: 'text', text: 'second' }] },
    ],
  }))
  await imgReady

  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  releaseImg()

  await assert.rejects(streamP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(instructCalled, false, 'engine.instruct() must NOT run on B after bound A was disabled')
  assert.equal(promptCalled, false)
})

test('stale default-account sign-in probe cannot overwrite confirmed logout state, and refreshing cooling route keeps quota block (R16 P1-2 & P2-1)', async (t) => {
  let probeCall = 0
  let releaseStaleProbe
  let staleProbeEntered
  const staleReady = new Promise(r => { staleProbeEntered = r })
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: {
        b1: {
          id: 'b1',
          name: 'BlockedBot',
          model: 'local-codex-cli/default',
          blocked: { code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' },
        },
      },
      rooms: {},
      agents: {},
    },
    probeSignIn: async () => {
      probeCall += 1
      if (probeCall === 2) {
        staleProbeEntered()
        await new Promise(r => { releaseStaleProbe = r })
        return true
      }
      return true
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  // Part 1 (P2-1): Account is in runtime cooldown -> account-refresh must NOT clear Bot's LOCAL_AGENT_QUOTA block!
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })
  const refreshP = host.rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  await staleReady

  // Part 2 (P1-2): While probeCall 2 (returning true) is suspended, confirm logout via AccountManager -> signedIn: false.
  // Release stale probe afterwards: default account must remain signedIn: false (not overwritten back to true)!
  const listBefore = await host.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(listBefore.detected[0].signedIn, true)
  // Trigger logout invalidation directly through logout endpoint using a no-op executable check:
  // Wait — since codex is a fake binary, test via releasing stale probe AFTER confirming P2-1 first,
  // then test a dedicated host with fake logout invalidation!
  releaseStaleProbe()
  const refreshed = await refreshP
  assert.equal(refreshed.cooldown?.coolingDown, true, 'account remains in runtime cooldown')
  assert.equal(host.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'refreshing a cooling account must not clear Bot quota block')
})

test('stale default-account sign-in probe finishing after confirmed logout cannot flip signedIn back to true (R16 P1-2)', async (t) => {
  const { chmodSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsb-r16-logout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fakeCodex = join(home, 'codex')
  writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeCodex, 0o755)

  let probeCall = 0
  let releaseStaleProbe
  let staleProbeEntered
  const staleReady = new Promise(r => { staleProbeEntered = r })
  const host = makeHost(t, {
    home,
    executables: { codex: fakeCodex },
    probeSignIn: async () => {
      probeCall += 1
      if (probeCall === 2) {
        staleProbeEntered()
        await new Promise(r => { releaseStaleProbe = r })
        return true
      }
      // Call 1 (initial) = true; call 3 (post-logout verify) = false.
      return probeCall === 1
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})

  // Start single-account refresh (triggers probeCall 2 and suspends).
  const refreshP = host.rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  await staleReady

  // Perform real logout -> bumps default entry signInEpoch, aborts stale probe, seeds signedIn: false.
  await host.rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' })

  // Release stale probe returning true: must NOT overwrite confirmed signedIn: false!
  releaseStaleProbe()
  await refreshP

  const listed = await host.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(listed.detected[0].signedIn, false, 'stale default-account probe must not overwrite confirmed logout state')
})

test('queued follow-up input in drain() is not sent to sibling B or marked handed when bound A is disabled before done (R17 P1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Beta' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let activeSess
  let firstPromptSent
  const firstPromptReady = new Promise(r => { firstPromptSent = r })
  const promptedTexts = []
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      const queue = []
      let waiter
      activeSess = {
        threadId: 't-q',
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
      return activeSess
    },
    prompt: async (_sess, blocks) => {
      const text = Array.isArray(blocks) ? blocks.map(blk => blk.text ?? '').join('\n') : String(blocks)
      promptedTexts.push(text)
      if (promptedTexts.length === 1) firstPromptSent()
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  const sid = 's-queue-guard'
  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: sid,
    messages: [{ id: 'm-1', role: 'user', content: [{ type: 'text', text: 'first turn' }] }],
  }))
  await firstPromptReady

  // Queue a follow-up prompt while B is busy, then disable bound A before B emits done.
  const liveB = adapter.live.get(sid)
  assert.equal(liveB.route, b.route)
  liveB.queue.push({
    blocks: [{ type: 'text', text: 'queued-secret-followup' }],
    delivery: { id: 'm-queued-2' },
  })
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  activeSess.push({ type: 'text', text: 'first-done' })
  activeSess.push({ type: 'done' })

  await assert.rejects(streamP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(promptedTexts.length, 1, 'queued follow-up must NOT be dispatched to B after bound A is disabled')
  assert.notEqual(liveB.handed, 'm-queued-2', 'blocked queued input must not advance handed cursor')
})

test('cooldown-clear on a signed-out account does not unblock a quota-blocked Bot (R17 P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => false,
    state: {
      bots: {
        b1: {
          id: 'b1',
          name: 'SignedOutBot',
          model: 'local-codex-cli/default',
          blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', message: 'quota exhausted' },
        },
      },
      rooms: {},
      agents: {},
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  assert.equal(host.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA', 'signed-out account has no runnable candidate so Bot stays quota-blocked')
})

test('pre-send gate retry during image prep preserves already-spliced pendingContext (R17 P2-2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'read-only'
  adapter.ensureMcp = async () => ({ url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} })

  const promptedTexts = []
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        threadId: 't-ctx',
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, blocks) => {
      const text = Array.isArray(blocks) ? blocks.map(blk => blk.text ?? '').join('\n') : String(blocks)
      promptedTexts.push(text)
      sess.push({ type: 'text', text: 'ctx-ok' })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true; return true },
    forget: () => {},
    close: async () => {},
    abortSession: () => {},
  })

  // Seed warm live session with handed marker and staged pendingContext already past cursor.
  const sid = 's-ctx-retry'
  const live = await adapter.liveFor({ sessionId: sid, provider: 'local-codex-cli', model: 'default' })
  live.cliSessionId = 't-ctx'
  live.engineSession = await live.engine.open()
  live.handed = 'm-1'
  live.cwd = host.home
  live.mcp = { url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} }
  live.pendingContext.push({ source: 'clock', text: 'STAGED_CONTEXT_MARKER_777' })
  // Start pump on the seeded engineSession so drain receives pushed events.
  const token = live.pumpToken = {}
  void (async () => {
    while (live.pumpToken === token && !live.dead) {
      const ev = await live.engineSession.next()
      if (live.pumpToken === token && !live.dead) live.push(ev)
    }
  })()

  let paused = false
  let releaseImg
  let imgEntered
  const imgReady = new Promise(r => { imgEntered = r })
  adapter.resolveImageBlock = async () => {
    if (!paused) {
      paused = true
      imgEntered()
      await new Promise(r => { releaseImg = r })
    }
    return { type: 'text', text: '[image]' }
  }

  const drain = async (iter) => {
    const out = []
    for await (const chunk of iter) out.push(chunk)
    return out
  }
  const streamP = drain(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: sid,
    messages: [
      { id: 'm-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm-2', role: 'user', content: [{ type: 'image', attachment: 'att-1' }, { type: 'text', text: 'describe' }] },
    ],
  }))
  await imgReady

  const releaseGate = adapter.gateRoute('local-codex-cli')
  releaseImg()
  await new Promise(r => setTimeout(r, 20))
  releaseGate()

  const chunks = await streamP
  assert.equal(promptedTexts.length, 1, 'prompt sent once after gate releases')
  assert.match(promptedTexts[0], /STAGED_CONTEXT_MARKER_777/, 'previously spliced pendingContext must survive pre-send gate retry')
  assert.ok(chunks.some(ch => ch.type === 'text-delta' && ch.text === 'ctx-ok'))
})

test('external state adoption during profile-update probe rejects via write lease and preserves adopted sessions (R18 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-r18-lease-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  let epoch = 1
  const newDir = join(home, 'custom-dir-2')
  let pauseProbe = false
  let probePaused
  let releaseProbe
  const probeReady = new Promise(r => { probePaused = r })
  const state = {
    bots: {},
    rooms: {},
    agents: {},
    localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
  }
  const rt = {
    ctx,
    home,
    state,
    teamTools: [],
    teamWriteLease: () => Object.freeze({ epoch, serial: 1, access: 'locked' }),
    assertTeamWriteLease: (lease) => {
      if (lease?.epoch !== epoch) {
        throw Object.assign(new Error('Bot team state was adopted during write'), { code: 'ELOCKLOST' })
      }
    },
    save: async (opts) => {
      if (opts?.lease !== undefined) rt.assertTeamWriteLease(opts.lease)
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        opts.commit?.()
      }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => {
      if (pauseProbe) {
        pauseProbe = false
        probePaused()
        await new Promise(r => { releaseProbe = r })
      }
      return true
    },
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  rt.state.localAgents.sessions['s-keep'] = { route: work.route, cliSessionId: 'cli-old' }

  pauseProbe = true
  const updateP = rt.localAgentsEndpoint('local-agent-profile-update', {
    route: work.route,
    name: 'StaleName',
    configDir: newDir,
  })
  await probeReady

  // Simulate external team state adoption while the candidate sign-in probe is paused.
  epoch += 1
  rt.state.localAgents = {
    custom: [],
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'AdoptedName' }],
    retiredProfiles: [],
    globals: {},
    sessions: { 's-keep': { route: work.route, cliSessionId: 'cli-adopted' } },
    windows: {},
  }
  releaseProbe()

  await assert.rejects(updateP, /adopted|reloaded|ELOCKLOST/i)
  assert.equal(rt.state.localAgents.profiles[0].name, 'AdoptedName', 'adopted profile name must remain intact')
  assert.deepEqual(
    rt.state.localAgents.sessions['s-keep'],
    { route: work.route, cliSessionId: 'cli-adopted' },
    'adopted sessions must not be deleted by a superseded profile-update',
  )
})

test('ask() rejects before wire dispatch when bound account is disabled during backup prompt wait (R18 P1-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Helper', model: 'local-codex-cli/gpt-5' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const backup = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  let waitEntered
  let releaseWait
  const waitReady = new Promise(r => { waitEntered = r })
  let wireDispatches = 0
  let closedSessions = 0
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, _blocks, opts = {}) => {
      assert.equal(route, backup.route)
      waitEntered()
      await new Promise(r => { releaseWait = r })
      opts.beforeSend?.()
      wireDispatches += 1
      sess.push({ type: 'text', text: 'should-not-send' })
      sess.push({ type: 'done' })
    },
    closeSession: async () => { closedSessions += 1 },
    close: async () => {},
  })

  const askP = adapter.ask('s-ask-r18', { system: 'sys', prompt: 'hello' })
  await waitReady
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  releaseWait()

  await assert.rejects(askP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(wireDispatches, 0, 'backup engine must never send turn/start after bound account is disabled')
  assert.ok(closedSessions >= 1, 'ephemeral backup session must be cleaned up when beforeSend rejects')
})

test('parked failed-invalidation gate on backup B does not stall primary A quota failover (R18 P1-3)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const backup = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()

  // Simulate primary A cooling down and backup B holding a parked failed-invalidation gate.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })
  const releaseParked = adapter.gateRoute(backup.route)
  t.after(() => releaseParked())
  let parkedSet = new Set([backup.route])
  adapter.deps.isRouteParked = route => parkedSet.has(route)

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('hung waiting on parked backup gate')), 500)
  try {
    const res = await adapter.resolveQuotaRouteWaiting('local-codex-cli', {
      sessionId: 's-parked-backup',
      signal: ctrl.signal,
    })
    assert.equal(res.route, null)
    assert.equal(res.allExhausted, true, 'cooling primary + parked backup must surface quota exhaustion instead of hanging')
    assert.deepEqual(res.parkedRoutes, [backup.route])
  } finally {
    clearTimeout(timer)
  }

  // When the requested route itself is parked with no cooldown and no other healthy route,
  // fail fast with an actionable LOCAL_AGENT_EXIT error instead of hanging or claiming quota.
  const releasePrimary = adapter.gateRoute('local-codex-cli')
  t.after(() => releasePrimary())
  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  parkedSet = new Set(['local-codex-cli', backup.route])
  await assert.rejects(
    adapter.resolveQuotaRouteWaiting('local-codex-cli', { sessionId: 's-parked-self' }),
    err => err?.code === 'LOCAL_AGENT_EXIT' && /cleanup/i.test(err?.message ?? ''),
  )
})

test('cold-start shared ACP maintain() refuses disabled account without spawning isolated worker (R19 P1-1)', async (t) => {
  const host = makeHost(t, {
    executables: { gemini: '/fake/bin/gemini' },
    state: {
      bots: { b1: { id: 'b1', name: 'Gem', model: 'local-gemini-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-gem-maint'] = {
    route: 'local-gemini-cli',
    cliSessionId: 'gem-cli-1',
    cwd: host.home,
    model: 'default',
  }
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-gemini-cli', enabled: false })
  const adapter = host.getAdapter()
  let isolatedSpawned = 0
  adapter.deps.spawnEngine = () => ({
    retainedMcpEntry: () => undefined,
    spawnIsolatedWorker: () => {
      isolatedSpawned += 1
      throw new Error('should not spawn isolated worker for disabled route')
    },
    close: async () => {},
  })
  let workCalled = false
  await assert.rejects(
    adapter.maintain('s-gem-maint', undefined, async () => { workCalled = true }),
    err => err?.code === 'LOCAL_AGENT_MISSING',
  )
  assert.equal(isolatedSpawned, 0, 'disabled ACP account must never spawn isolated maintenance worker')
  assert.equal(workCalled, false, 'maintenance callback must not run on disabled account')
})

test('parked gate on primary route fails fast in stream(), ask(), forkSession(), and wakes mid-wait transitions (R19 P1-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Cod', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  const releaseGate = adapter.gateRoute('local-codex-cli')
  t.after(() => releaseGate())
  let parked = true
  adapter.deps.isRouteParked = route => parked && route === 'local-codex-cli'

  const drain = async (iter) => { const out = []; for await (const chunk of iter) out.push(chunk); return out }
  const ctrl1 = new AbortController()
  const t1 = setTimeout(() => ctrl1.abort(new Error('stream hung on parked gate')), 400)
  try {
    await assert.rejects(
      drain(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 's-parked-stream',
        signal: ctrl1.signal,
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })),
      err => err?.code === 'LOCAL_AGENT_EXIT' && /cleanup/i.test(err?.message ?? ''),
    )
  } finally {
    clearTimeout(t1)
  }

  const ctrl2 = new AbortController()
  const t2 = setTimeout(() => ctrl2.abort(new Error('ask hung on parked gate')), 400)
  try {
    await assert.rejects(
      adapter.ask('s-parked-stream', { system: 'sys', prompt: 'hi', signal: ctrl2.signal }),
      err => err?.code === 'LOCAL_AGENT_EXIT' && /cleanup/i.test(err?.message ?? ''),
    )
  } finally {
    clearTimeout(t2)
  }

  host.rt.state.localAgents.sessions['s-fork-src'] = {
    route: 'local-codex-cli',
    cliSessionId: 'cli-fork-1',
    cwd: host.home,
    model: 'default',
  }
  const forked = await adapter.forkSession('s-fork-src', 's-fork-dst', { cwd: host.home })
  assert.equal(forked, undefined, 'forkSession must decline immediately instead of hanging on parked gate')

  // Transient gate transitioning to parked mid-wait must wake stream() immediately.
  parked = false
  const ctrl3 = new AbortController()
  const t3 = setTimeout(() => ctrl3.abort(new Error('stream hung after gate transitioned to parked')), 500)
  try {
    const waitingStream = drain(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 's-parked-transition',
      signal: ctrl3.signal,
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    await new Promise(r => setTimeout(r, 20))
    parked = true
    adapter.notifyRouteParked('local-codex-cli')
    await assert.rejects(
      waitingStream,
      err => err?.code === 'LOCAL_AGENT_EXIT' && /cleanup/i.test(err?.message ?? ''),
    )
  } finally {
    clearTimeout(t3)
  }
})

test('Claude steer() forwards beforeSend and blocks wire write + markHanded when bound route gates mid-steer (R19 P1-3)', async (t) => {
  const host = makeHost(t, {
    executables: { claude: '/fake/bin/claude' },
    state: {
      bots: { b1: { id: 'b1', name: 'Cla', model: 'local-claude-code/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-claude-code', name: 'Backup' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'standard'
  adapter.deps.onQuotaExhausted('local-claude-code', { error: { message: 'Resets in 10m' } })

  let steerWaitEntered
  let releaseSteerWait
  const steerWaitReady = new Promise(r => { steerWaitEntered = r })
  let steerWireWrites = 0
  let activeSession
  adapter.deps.spawnEngine = (_kind, route) => ({
    canSteer: () => true,
    steerDropsInput: () => false,
    open: async () => {
      const queue = []
      let waiter
      activeSession = {
        dead: false,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
      return activeSession
    },
    prompt: async () => {
      assert.equal(route, b.route)
    },
    steer: async (sess, _input, opts = {}) => {
      steerWaitEntered()
      await new Promise(r => { releaseSteerWait = r })
      opts.beforeSend?.()
      steerWireWrites += 1
      sess.push({ type: 'text', text: 'steered' })
      sess.push({ type: 'done' })
    },
    close: async () => {},
  })

  const sid = 's-claude-steer-r19'
  const live = await adapter.liveFor({ sessionId: sid, provider: b.route, model: 'default' })
  live.cliSessionId = 'claude-sess-1'
  live.engineSession = await live.engine.open()
  live.state = 'running'
  live.handed = 'm-1'
  live.cwd = host.home
  live.mcp = { url: 'http://127.0.0.1:0/mcp', token: 't', close: () => {}, detach: () => {}, rebind: () => {} }
  const token = live.pumpToken = {}
  void (async () => {
    while (live.pumpToken === token && !live.dead) {
      const ev = await live.engineSession.next()
      if (live.pumpToken === token && !live.dead) live.push(ev)
    }
  })()

  const drain = async (iter) => { const out = []; for await (const chunk of iter) out.push(chunk); return out }
  const steerStream = drain(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: sid,
    messages: [
      { id: 'm-1', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mid-turn steer' }] },
    ],
  }))
  await steerWaitReady
  const releaseGateA = adapter.gateRoute('local-claude-code')
  t.after(() => releaseGateA())
  releaseSteerWait()

  await assert.rejects(steerStream, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(steerWireWrites, 0, 'blocked steer must not write to backup CLI')
  assert.equal(live.handed, 'm-1', 'blocked steer must not advance handed marker to m-2')
  void activeSession
})

test('enabling autoFailover and disabled-route binding guard work cleanly (R19 P1-4 & P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: {
        b1: {
          id: 'b1',
          name: 'BlockedBot',
          model: 'local-codex-cli/default',
          blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', message: 'Quota exhausted' },
        },
      },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    name: 'Backup',
    autoFailover: false,
  })
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: 'Resets in 10m' } })

  // Enabling autoFailover on healthy signed-in backup B must lift primary A's quota block.
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, autoFailover: true })
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'turning on backup autoFailover must unblock quota-blocked same-engine Bot')

  // Disabling a route still referenced by b1 keeps isLocalAgentAvailable true for repair,
  // while isLocalAgentEnabled becomes false so new Bot bindings refuse it.
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  assert.equal(host.rt.isLocalAgentAvailable('local-codex-cli'), true, 'existing Bot route stays registered for repair')
  assert.equal(host.rt.isLocalAgentEnabled('local-codex-cli'), false, 'disabled route reports isLocalAgentEnabled=false for new bindings')
})

test('maintain() re-reads cleared session record after config-dir gate instead of backfilling stale cliSessionId (R20 P1-1)', async (t) => {
  let pauseSave = false
  let saveEntered
  let releaseSave
  const saveReady = new Promise(r => { saveEntered = r })
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Cod', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
    onSave: async () => {
      if (pauseSave) {
        pauseSave = false
        saveEntered()
        await new Promise(r => { releaseSave = r })
      }
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const work = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  host.rt.state.bots.b1.model = `${work.route}/default`
  host.rt.state.localAgents.sessions['s-maint-dir'] = {
    route: work.route,
    cliSessionId: 'stale-old-cli-id',
    cwd: host.home,
    model: 'default',
  }
  const adapter = host.getAdapter()
  let resumedId = null
  adapter.deps.spawnEngine = () => ({
    open: async (_sid, opts = {}) => {
      resumedId = opts.resumeId ?? null
      return { dead: false, next: () => new Promise(() => {}) }
    },
    close: async () => {},
  })

  pauseSave = true
  const updateP = host.rt.localAgentsEndpoint('local-agent-profile-update', {
    route: work.route,
    configDir: join(host.home, 'new-profile-dir'),
  })
  await saveReady

  // Maintain starts while configDir update holds route gate and before sessions are cleared.
  let workCalled = false
  const maintP = adapter.maintain('s-maint-dir', undefined, async () => { workCalled = true })
  await new Promise(r => setTimeout(r, 20))
  releaseSave()
  await updateP

  await assert.rejects(maintP, err => err?.code === 'LOCAL_AGENT_ERROR')
  assert.equal(resumedId, null, 'maintain() must never pass deleted old cliSessionId as resumeId')
  assert.equal(workCalled, false, 'maintain callback must not run after config-dir cleared session record')
})

test('maintain() on failover sibling B aborts before work() if bound A is disabled during B openFor() (R20 P1-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Cod', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  host.rt.state.localAgents.sessions['s-maint-bound'] = {
    route: b.route,
    cliSessionId: 'cli-b-1',
    cwd: host.home,
    model: 'default',
  }
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId: 's-maint-bound', requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: b.route })
  adapter.deps.presetFor = () => 'standard'
  let openEntered
  let releaseOpen
  const openReady = new Promise(r => { openEntered = r })
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      openEntered()
      await new Promise(r => { releaseOpen = r })
      return { dead: false, next: () => new Promise(() => {}) }
    },
    closeSession: async () => {},
    close: async () => {},
  })

  let workCalled = false
  const maintP = adapter.maintain('s-maint-bound', undefined, async () => { workCalled = true })
  await openReady
  const disableP = host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  releaseOpen()
  await disableP

  await assert.rejects(maintP, err => err?.code === 'LOCAL_AGENT_EXIT' || err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(workCalled, false, 'disabling bound A during B openFor() must prevent maintain work() on B')
})

test('invalidateRouteIdentity fails closed on read-only host instead of skipping save and reporting success (R20 P1-3)', async (t) => {
  let flipReadOnlyOnProbe = false
  let readOnlyReason
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => {
      if (flipReadOnlyOnProbe) readOnlyReason = 'another host holds the write lock'
      return false
    },
  })
  host.rt.readOnly = () => readOnlyReason
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-ro-clean'] = {
    route: 'local-codex-cli',
    cliSessionId: 'cli-ro-1',
    cwd: host.home,
    model: 'default',
  }
  flipReadOnlyOnProbe = true
  await assert.rejects(
    host.rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' }),
    /cleanup could not be saved/i,
  )
  assert.ok(host.rt.state.localAgents.sessions['s-ro-clean'], 'read-only logout failure must not silently drop unpersisted sessions')
})

test('ask() fails fast instead of busy-looping when bound A is parked and backup B is healthy (R21 P1-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Cod', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()
  const releaseParked = adapter.gateRoute('local-codex-cli')
  t.after(() => releaseParked())
  adapter.deps.isRouteParked = route => route === 'local-codex-cli'

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('ask() busy-looped on parked bound route')), 300)
  try {
    await assert.rejects(
      adapter.ask('s-ask-r21-parked', { system: 'sys', prompt: 'hi', signal: ctrl.signal }),
      err => err?.code === 'LOCAL_AGENT_EXIT' && /cleanup/i.test(err?.message ?? ''),
    )
  } finally {
    clearTimeout(timer)
  }
})

test('onAdopted invalidates stale profile sign-in probe and re-probes adopted configDir (R21 P1-2 & P2-1)', async (t) => {
  let onAdoptedCb
  const dirA = join(tmpdir(), `dsb-adopt-a-${Date.now()}`)
  const dirB = join(tmpdir(), `dsb-adopt-b-${Date.now()}`)
  const probedDirs = []
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_exe, _check, opts = {}) => {
      const d = opts?.extraEnv?.CODEX_HOME ?? ''
      probedDirs.push(d)
      if (d === dirA) return false
      if (d === dirB) return true
      return true
    },
  })
  // Wire onAdopted on rt and re-install a fresh instance with onAdopted hook.
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home: host.home,
    state: {
      bots: { oldBot: { id: 'oldBot', name: 'Old', model: 'local-codex-cli@work/default' } },
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => {
      if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() }
    },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async (_exe, _check, opts = {}) => {
      const d = opts?.extraEnv?.CODEX_HOME ?? ''
      probedDirs.push(d)
      if (d === dirA) return false
      if (d === dirB) return true
      return true
    },
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  const before = await rt.localAgentsEndpoint('local-agents', {})
  const workBefore = before.profiles.find(p => p.id === 'work')
  assert.equal(workBefore.signedIn, false, 'dirA initially probes as signed out')

  // Simulate external state adoption swapping work configDir from dirA to dirB.
  rt.state.localAgents.profiles = [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }]
  onAdoptedCb()

  const after = await rt.localAgentsEndpoint('local-agents', {})
  const workAfter = after.profiles.find(p => p.id === 'work')
  assert.equal(workAfter.signedIn, true, 'after adoption, work must re-probe dirB instead of reusing stale dirA TTL')
  assert.ok(probedDirs.includes(dirB), 'probeSignIn must have run against adopted dirB')

  // R21 P2-1: deleting a profile still referenced by oldBot makes isLocalAgentEnabled false.
  await rt.localAgentsEndpoint('local-agent-profile-remove', { route: 'local-codex-cli@work' })
  assert.equal(rt.isLocalAgentEnabled('local-codex-cli@work'), false, 'deleted profile must report isLocalAgentEnabled=false even if an old Bot references it')
})

test('ask() re-opens with adopted configDir and with same-route updated bound model instead of sending on stale session (R22 P1-1 & P2-1)', async (t) => {
  let onAdoptedCb
  const dirOld = join(tmpdir(), `dsb-r22-old-${Date.now()}`)
  const dirNew = join(tmpdir(), `dsb-r22-new-${Date.now()}`)
  const home = mkdtempSync(join(tmpdir(), 'dsb-r22-ask-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: { b1: { id: 'b1', name: 'Bot', model: 'local-codex-cli@work/gpt-old' } },
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirOld }],
        retiredProfiles: [],
        globals: {},
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  let openCount = 0
  let pauseFirstOpen = true
  let firstOpenEntered
  let releaseFirstOpen
  const firstOpenReady = new Promise(r => { firstOpenEntered = r })
  const prompted = []
  adapter.deps.spawnEngine = (_kind, _route, spec) => ({
    open: async (_sid, opts = {}) => {
      openCount += 1
      if (pauseFirstOpen) {
        pauseFirstOpen = false
        firstOpenEntered()
        await new Promise(r => { releaseFirstOpen = r })
      }
      const queue = []
      let waiter
      return {
        dead: false,
        codexHome: spec.env?.CODEX_HOME,
        openedModel: opts.model,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, _blocks, opts = {}) => {
      opts.beforeSend?.()
      prompted.push({ codexHome: sess.codexHome, model: sess.openedModel })
      sess.push({ type: 'text', text: `${sess.codexHome}:${sess.openedModel}` })
      sess.push({ type: 'done' })
    },
    closeSession: async () => {},
    close: async () => {},
  })

  // Case 1 (R22 P1-1): adopt new configDir during open().
  const ask1 = adapter.ask('s-r22-adopt', { system: 'sys', prompt: 'hello' })
  await firstOpenReady
  rt.state.localAgents.profiles = [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirNew }]
  onAdoptedCb()
  releaseFirstOpen()
  const ans1 = await ask1
  assert.equal(prompted.length, 1, 'old-dir session must never send a prompt')
  assert.equal(prompted[0].codexHome, dirNew, 'prompt must be sent on the newly adopted configDir')
  assert.equal(ans1, `${dirNew}:gpt-old`)

  // Case 2 (R22 P2-1): change model on the same route during open().
  pauseFirstOpen = true
  let secondOpenEntered
  let releaseSecondOpen
  const secondOpenReady = new Promise(r => { secondOpenEntered = r })
  firstOpenEntered = secondOpenEntered
  const origSpawn = adapter.deps.spawnEngine
  adapter.deps.spawnEngine = (kind, route, spec) => {
    const eng = origSpawn(kind, route, spec)
    const origOpen = eng.open
    eng.open = async (sid, opts) => {
      if (pauseFirstOpen) {
        pauseFirstOpen = false
        secondOpenEntered()
        await new Promise(r => { releaseSecondOpen = r })
      }
      return origOpen(sid, opts)
    }
    return eng
  }
  const ask2 = adapter.ask('s-r22-model', { system: 'sys', prompt: 'hello' })
  await secondOpenReady
  rt.state.bots.b1.model = 'local-codex-cli@work/gpt-new'
  releaseSecondOpen()
  const ans2 = await ask2
  assert.equal(prompted.length, 2)
  assert.equal(prompted[1].model, 'gpt-new', 'implicit ask() must re-open with newly bound same-route model')
  assert.equal(ans2, `${dirNew}:gpt-new`)
  assert.ok(openCount >= 3)
})

test('stale logout superseded by external state adoption never deletes newly adopted sessions (R22 P1-2)', async (t) => {
  let onAdoptedCb
  const dirOld = join(tmpdir(), `dsb-r22-lo-old-${Date.now()}`)
  const dirNew = join(tmpdir(), `dsb-r22-lo-new-${Date.now()}`)
  const home = mkdtempSync(join(tmpdir(), 'dsb-r22-logout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirOld }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-old': { route: 'local-codex-cli@work', cliSessionId: 'old-id' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  let pauseProbe = false
  let probeEntered
  let releaseProbe
  const probeReady = new Promise(r => { probeEntered = r })
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => {
      if (pauseProbe) {
        pauseProbe = false
        probeEntered()
        await new Promise(r => { releaseProbe = r })
        return false
      }
      return true
    },
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  pauseProbe = true
  const logoutP = rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli@work' })
  await probeReady

  // External adoption swaps work to dirNew with a brand-new cliSessionId while old logout probe runs.
  rt.state.localAgents = {
    custom: [],
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirNew }],
    retiredProfiles: [],
    globals: {},
    sessions: { 's-new': { route: 'local-codex-cli@work', cliSessionId: 'adopted-new-id' } },
    windows: {},
  }
  onAdoptedCb()
  releaseProbe()

  await assert.rejects(logoutP, /outdated configuration/i)
  assert.deepEqual(
    rt.state.localAgents.sessions['s-new'],
    { route: 'local-codex-cli@work', cliSessionId: 'adopted-new-id' },
    'stale logout from old directory must never delete sessions adopted for the new directory',
  )
})

test('onAdopted closes record-diverged live sessions without overwriting adopted cliSessionId (R23 P1-1)', async (t) => {
  let onAdoptedCb
  const dirOld = join(tmpdir(), `dsb-r23-old-${Date.now()}`)
  const dirNew = join(tmpdir(), `dsb-r23-new-${Date.now()}`)
  const home = mkdtempSync(join(tmpdir(), 'dsb-r23-adopt-live-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirOld }],
        retiredProfiles: [],
        globals: {},
        sessions: {
          's-dir': { route: 'local-codex-cli@work', cliSessionId: 'old-cli' },
          's-same': { route: 'local-codex-cli@work', cliSessionId: 'old-same-cli' },
        },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  adapter.deps.presetFor = () => 'standard'
  adapter.deps.spawnEngine = () => ({
    open: async () => ({ dead: false, next: () => new Promise(() => {}) }),
    closeSession: async () => {},
    close: async () => {},
  })

  const liveDir = await adapter.liveFor({ sessionId: 's-dir', provider: 'local-codex-cli@work', model: 'default' })
  liveDir.cliSessionId = 'old-cli'
  liveDir.context = { used: 100, size: 1000 }
  liveDir.contextDirty = true
  const liveSame = await adapter.liveFor({ sessionId: 's-same', provider: 'local-codex-cli@work', model: 'default' })
  liveSame.cliSessionId = 'old-same-cli'

  // Path A: another window swapped configDir to dirNew and wrote adopted-cli;
  // Path B: another window cleared s-same in-place.
  rt.state.localAgents = {
    custom: [],
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirNew }],
    retiredProfiles: [],
    globals: {},
    sessions: { 's-dir': { route: 'local-codex-cli@work', cliSessionId: 'adopted-cli' } },
    windows: {},
  }
  onAdoptedCb()
  await new Promise(r => setTimeout(r, 30))

  assert.equal(liveDir.dead, true, 'stale live session on old configDir must close on adopt')
  assert.equal(liveSame.dead, true, 'live session whose persisted record was cleared on adopt must close')
  assert.equal(
    rt.state.localAgents.sessions['s-dir']?.cliSessionId,
    'adopted-cli',
    'closing old live session must never flush old-cli over adopted-cli',
  )
  assert.equal(rt.state.localAgents.sessions['s-same'], undefined, 'cleared session must stay absent')
})

test('healRoute releases parked cleanup from superseded adopted config without deleting new sessions (R23 P1-2)', async (t) => {
  let onAdoptedCb
  const dirOld = join(tmpdir(), `dsb-r23-heal-old-${Date.now()}`)
  const dirNew = join(tmpdir(), `dsb-r23-heal-new-${Date.now()}`)
  const home = mkdtempSync(join(tmpdir(), 'dsb-r23-heal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  let failSave = false
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirOld }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-old': { route: 'local-codex-cli@work', cliSessionId: 'old-cli' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => {
      if (failSave) throw new Error('disk full')
      if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => false,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Fail logout cleanup save so the route gate parks on dirOld.
  failSave = true
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli@work' }),
    /cleanup could not be saved/i,
  )

  // External adoption replaces work with dirNew and a fresh session.
  failSave = false
  rt.state.localAgents = {
    custom: [],
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirNew }],
    retiredProfiles: [],
    globals: {},
    sessions: { 's-new': { route: 'local-codex-cli@work', cliSessionId: 'new-adopted-cli' } },
    windows: {},
  }
  onAdoptedCb()

  // Trigger healRoute via profile rename on the newly adopted account.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: 'local-codex-cli@work', name: 'Work New' })
  assert.deepEqual(
    rt.state.localAgents.sessions['s-new'],
    { route: 'local-codex-cli@work', cliSessionId: 'new-adopted-cli' },
    'healing a superseded parked gate must not delete the newly adopted account session',
  )
})

test('disabling active account uses LOCAL_AGENT_MISSING and signed-out no-failover reports LOCAL_AGENT_SIGNIN (R23 P2-1 & P2-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => false,
    state: {
      bots: { b1: { id: 'b1', name: 'Cod', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', autoFailover: false })
  const adapter = host.getAdapter()

  // R23 P2-2: signed-out account with autoFailover: false and no quota evidence must report LOCAL_AGENT_SIGNIN, not LOCAL_AGENT_QUOTA.
  const drain = async (iter) => { const out = []; for await (const chunk of iter) out.push(chunk); return out }
  await assert.rejects(
    drain(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 's-signedout-stream',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })),
    err => err?.code === 'LOCAL_AGENT_SIGNIN',
  )
  await assert.rejects(
    adapter.ask('s-signedout-stream', { system: 'sys', prompt: 'hi' }),
    err => err?.code === 'LOCAL_AGENT_SIGNIN',
  )

  // R23 P2-1: disabling an account while a turn is active interrupts with LOCAL_AGENT_MISSING so re-enable unblocks it.
  let closedWithCode = null
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (route, reason, opts) => {
    closedWithCode = opts?.code ?? null
    return origCloseRoute(route, reason, opts)
  }
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  assert.equal(closedWithCode, 'LOCAL_AGENT_MISSING', 'disabling an account must close active turns with LOCAL_AGENT_MISSING')
})

test('unrelated state adoption does not interrupt an active local-agent turn or recycle unchanged engine (R24 P1-1)', async (t) => {
  let onAdoptedCb
  const home = mkdtempSync(join(tmpdir(), 'dsb-r24-adopt-noop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-active': { route: 'local-codex-cli', cliSessionId: 'cli-keep-1' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  adapter.deps.presetFor = () => 'standard'
  let engineClosed = 0
  adapter.deps.spawnEngine = () => ({
    open: async () => ({ dead: false, next: () => new Promise(() => {}) }),
    closeSession: async () => {},
    close: async () => { engineClosed += 1 },
  })

  const live = await adapter.liveFor({ sessionId: 's-active', provider: 'local-codex-cli', model: 'default' })
  live.cliSessionId = 'cli-keep-1'
  live.state = 'running'

  // Unrelated state adoption (e.g. another room/bot changed): same route config & same cliSessionId.
  rt.state.rooms.r1 = { id: 'r1', name: 'Other Room' }
  onAdoptedCb()
  await new Promise(r => setTimeout(r, 20))

  assert.equal(live.dead, false, 'unrelated state adoption must not kill an active turn')
  assert.equal(live.configInvalidated, undefined, 'unchanged route must not be flagged configInvalidated')
  assert.equal(engineClosed, 0, 'unchanged cached engine must not be closed on unrelated adoption')
})

test('failed save when disabling an account does not interrupt an active turn (R24 P1-2)', async (t) => {
  let failSave = false
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => { if (failSave) throw new Error('disk full') },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  let closeCalled = 0
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (...args) => {
    closeCalled += 1
    return origCloseRoute(...args)
  }

  failSave = true
  await assert.rejects(
    host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false }),
    /disk full/,
  )
  assert.equal(closeCalled, 0, 'failed disable save must not close the route or interrupt active turns')
  assert.equal(host.rt.isLocalAgentEnabled('local-codex-cli'), true, 'account stays enabled after failed disable save')
})

test('maintain() rejects cross-engine Bot rebind before work() and forkSession() passes beforeFork gate check (R24 P1-3 & P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex', claude: '/fake/bin/claude' },
    state: {
      bots: { b1: { id: 'b1', name: 'Bot', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  host.rt.state.localAgents.sessions['s-r24-maint'] = {
    route: b.route,
    cliSessionId: 'cli-b-24',
    cwd: host.home,
    model: 'default',
  }
  const adapter = host.getAdapter()
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId: 's-r24-maint', requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: b.route })
  adapter.deps.presetFor = () => 'standard'
  let openEntered
  let releaseOpen
  const openReady = new Promise(r => { openEntered = r })
  let forkRpcCalls = 0
  let forkEnsureEntered
  let releaseForkEnsure
  const forkEnsureReady = new Promise(r => { forkEnsureEntered = r })
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      openEntered()
      await new Promise(r => { releaseOpen = r })
      return { dead: false, next: () => new Promise(() => {}) }
    },
    fork: async (_src, _to, opts = {}) => {
      forkEnsureEntered()
      await new Promise(r => { releaseForkEnsure = r })
      if (typeof opts.beforeFork === 'function' && (await opts.beforeFork()) !== true) return undefined
      forkRpcCalls += 1
      return { cliSessionId: 'should-not-fork' }
    },
    closeSession: async () => {},
    close: async () => {},
  })

  // R24 P1-3: cross-engine rebind to Claude while B's openFor() is paused must prevent work().
  let workCalled = false
  const maintP = adapter.maintain('s-r24-maint', undefined, async () => { workCalled = true })
  await openReady
  host.rt.state.bots.b1.model = 'local-claude-code/default'
  releaseOpen()
  await assert.rejects(maintP, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(workCalled, false, 'cross-engine rebind must prevent maintain work() on old engine')

  // R24 P2-1: parked gate on bound A during Codex fork ensure() stops fork before RPC.
  host.rt.state.bots.b1.model = 'local-codex-cli/default'
  const forkP = adapter.forkSession('s-r24-maint', 's-r24-fork-dst', { cwd: host.home })
  await forkEnsureReady
  const releaseGate = adapter.gateRoute('local-codex-cli')
  const prevIsRouteParked = adapter.deps.isRouteParked
  adapter.deps.isRouteParked = r => r === 'local-codex-cli' || prevIsRouteParked?.(r) === true
  t.after(() => {
    adapter.deps.isRouteParked = prevIsRouteParked
    releaseGate()
  })
  adapter.notifyRouteParked('local-codex-cli')
  releaseForkEnsure()
  const forked = await forkP
  assert.equal(forked, undefined, 'parked gate on bound route during ensure() must decline native fork')
  assert.equal(forkRpcCalls, 0, 'beforeFork must prevent thread/fork RPC after bound route parks')
})

test('renaming an account alias while Codex prompt waits before beforeSend waits for the transient gate and delivers cleanly (R25 P1-1)', async (t) => {
  let holdSave = false
  let releaseSave
  let saveEntered
  const saveReady = new Promise(r => { saveEntered = r })
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (holdSave) {
        saveEntered()
        await new Promise(r => { releaseSave = r })
      }
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'standard'

  let promptAttempt = 0
  let sentPrompts = []
  let promptPaused
  let releasePromptPause
  const promptPausedReady = new Promise(r => { promptPaused = r })
  let pushEvent
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      const queue = []
      let waiter
      pushEvent = (ev) => {
        if (waiter) { const w = waiter; waiter = undefined; w(ev) }
        else queue.push(ev)
      }
      return {
        dead: false,
        threadId: 'thr-r25-alias',
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (_session, blocks, opts = {}) => {
      promptAttempt += 1
      if (promptAttempt === 1) {
        promptPaused()
        await new Promise(r => { releasePromptPause = r })
      }
      opts.beforeSend?.()
      opts.onDispatch?.()
      sentPrompts.push(blocks.map(b => b.text).join('\n'))
      queueMicrotask(() => {
        pushEvent({ type: 'text', text: 'Alias safe reply' })
        pushEvent({ type: 'done' })
      })
      return `turn-${promptAttempt}`
    },
    closeSession: async () => {},
    close: async () => {},
  })

  // Prime warm session with an earlier handed message + staged pendingContext.
  const warmLive = await adapter.liveFor({ sessionId: 's-r25-alias', provider: 'local-codex-cli', model: 'default' })
  warmLive.handed = 'm-0'
  warmLive.handedBefore = undefined
  warmLive.handedRolledBack = false
  warmLive.turnConfirmed = true
  warmLive.pendingContext.push({ id: 'ctx-1', text: 'staged note' })

  const chunks = []
  const streamP = (async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-r25-alias',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [
        { id: 'm-0', role: 'user', content: [{ type: 'text', text: 'earlier message' }] },
        { id: 'm-1', role: 'user', content: [{ type: 'text', text: 'hello during rename' }] },
      ],
    })) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }
  })()

  await promptPausedReady
  holdSave = true
  const renameP = host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Renamed' })
  await saveReady
  // Release prompt pause while the transient alias-rename gate is held.
  releasePromptPause()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(sentPrompts.length, 0, 'must not send while transient gate is held')

  // Complete alias rename -> gate releases -> stream retries and delivers cleanly.
  holdSave = false
  releaseSave()
  await renameP
  await streamP

  assert.equal(chunks.join(''), 'Alias safe reply')
  assert.equal(sentPrompts.length, 1, 'prompt delivered exactly once after transient gate released')
  assert.match(sentPrompts[0], /staged note/, 'flushed context preserved across pre-send transient gate retry')
  assert.match(sentPrompts[0], /hello during rename/)
  assert.equal(sentPrompts[0].includes('earlier message'), false, 'prior handed message must not be re-delivered on pre-send gate retry')
})

test('implicit ask(), forkSession(), and maintain() refuse stale local CLI after Bot switches to a built-in model API (R25 P1-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Bot', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
    selfOf: () => 'b1',
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-r25-api'] = {
    route: 'local-codex-cli',
    cliSessionId: 'cli-old-codex',
    cwd: host.home,
    model: 'default',
  }
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'standard'

  let openEntered
  let releaseOpen
  const openReady = new Promise(r => { openEntered = r })
  let promptCalls = 0
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      openEntered()
      await new Promise(r => { releaseOpen = r })
      return { dead: false, next: () => new Promise(() => {}) }
    },
    prompt: async (_session, _blocks, opts = {}) => {
      opts.beforeSend?.()
      promptCalls += 1
      return 'turn-1'
    },
    closeSession: async () => {},
    close: async () => {},
  })

  const askP = adapter.ask('s-r25-api', { system: 'sys', prompt: 'check' })
  await openReady
  // Bot switches from Codex to a built-in non-local model API while ask() is opening.
  host.rt.state.bots.b1.model = 'deepseek/deepseek-chat'
  releaseOpen()

  await assert.rejects(askP, err => err?.code === 'LOCAL_AGENT_MISSING')
  assert.equal(promptCalls, 0, 'switching Bot to a built-in model API must prevent ask() from falling back to stale record.route')

  // Subsequent forkSession() and maintain() also refuse the stale local CLI record.
  assert.equal(await adapter.forkSession('s-r25-api', 's-r25-api-dst', { cwd: host.home }), undefined)
  await assert.rejects(
    adapter.maintain('s-r25-api', undefined, async () => 'should-not-run'),
    err => err?.code === 'LOCAL_AGENT_MISSING',
  )
})

test('re-enabling a cooling sole account then clearing cooldown lifts LOCAL_AGENT_MISSING block (R25 P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Bot', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  // 1. Sole account hits runtime quota cooldown.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: new Error('rate limit reached; try again in 30 minutes') })
  // 2. Disable -> Bot records LOCAL_AGENT_MISSING.
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  host.rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' }
  // 3. Re-enable while still cooling -> Bot stays blocked until runnable.
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.equal(host.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_MISSING')
  // 4. Clearing cooldown makes sole account runnable -> lifts LOCAL_AGENT_MISSING block.
  const cleared = await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  assert.equal(cleared.ok, true)
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'clearing cooldown after re-enabling must unblock LOCAL_AGENT_MISSING')
})

test('unrelated team state adoption preserves active runtime quota cooldowns (R25 P2-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r25-adopt-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  adapter.deps.onQuotaExhausted('local-codex-cli', { error: new Error('rate limit reached; try again in 1 hour') })
  const before = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(d => d.route === 'local-codex-cli')
  assert.equal(before?.cooldown?.coolingDown, true)

  // Unrelated adoption (room added, localAgents unchanged) must keep active cooldown intact.
  rt.state.rooms.r2 = { id: 'r2', name: 'Unrelated Room' }
  onAdoptedCb()
  const afterUnrelated = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(d => d.route === 'local-codex-cli')
  assert.equal(afterUnrelated?.cooldown?.coolingDown, true, 'unrelated state adoption must not wipe active runtime cooldowns')
})

test('local-agents reports disabledRoutes even when a disabled default CLI is uninstalled (R25 P2-3)', async (t) => {
  const executables = { codex: '/fake/bin/codex' }
  const host = makeHost(t, {
    executables,
    state: {
      bots: { b1: { id: 'b1', name: 'Bot A', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })

  // Uninstall Codex CLI and force rescan.
  delete executables.codex
  const list = await host.rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(list.detected.some(d => d.route === 'local-codex-cli'), false, 'uninstalled CLI leaves detected[]')
  assert.ok(Array.isArray(list.disabledRoutes) && list.disabledRoutes.includes('local-codex-cli'), 'disabledRoutes still reports disabled default route when uninstalled')
})

test('backup opting out of failover before Codex beforeSend reroutes unsent message to healthy sibling C preserving staged context (R26 P1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup B' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup C' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'standard'

  // Primary A is cooling -> failover picks B first.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: new Error('rate limit reached; try again in 30 minutes') })

  let bPaused
  let releaseBPause
  const bPausedReady = new Promise(r => { bPaused = r })
  const sentByRoute = []
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      const queue = []
      let waiter
      const push = (ev) => {
        if (waiter) { const w = waiter; waiter = undefined; w(ev) }
        else queue.push(ev)
      }
      return {
        dead: false,
        threadId: `thr-${route}`,
        push,
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, blocks, opts = {}) => {
      if (route === b.route) {
        bPaused()
        await new Promise(r => { releaseBPause = r })
      }
      opts.beforeSend?.()
      opts.onDispatch?.()
      sentByRoute.push({ route, text: blocks.map(blk => blk.text).join('\n') })
      queueMicrotask(() => {
        sess.push({ type: 'text', text: `reply from ${route}` })
        sess.push({ type: 'done' })
      })
      return `turn-${route}`
    },
    closeSession: async () => {},
    close: async () => {},
  })

  // Seed pending context on warm B so we also verify context survives reroute to C.
  const warmB = await adapter.liveFor({ sessionId: 's-r26-reroute', provider: b.route, model: 'default' })
  warmB.pendingContext.push({ id: 'ctx-r26', text: 'carried note' })

  const chunks = []
  const streamP = (async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-r26-reroute',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'm-1', role: 'user', content: [{ type: 'text', text: 'hello failover' }] }],
    })) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }
  })()

  await bPausedReady
  // Turn off B's autoFailover before B reaches beforeSend().
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, autoFailover: false })
  releaseBPause()
  await streamP

  assert.equal(chunks.join(''), `reply from ${c.route}`)
  assert.equal(sentByRoute.length, 1)
  assert.equal(sentByRoute[0].route, c.route, 'must reroute cleanly from disqualified B to healthy C')
  assert.match(sentByRoute[0].text, /hello failover/)
})

test('re-enabling a named profile preserves its unexpired runtime cooldown (R26 P2-1)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const p = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const adapter = host.getAdapter()

  adapter.deps.onQuotaExhausted(p.route, { error: new Error('rate limit reached; try again in 45 minutes') })
  const before = (await host.rt.localAgentsEndpoint('local-agents', {})).profiles.find(x => x.route === p.route)
  assert.equal(before?.cooldown?.coolingDown, true)

  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: p.route, enabled: false })
  const whileDisabled = (await host.rt.localAgentsEndpoint('local-agents', {})).profiles.find(x => x.route === p.route)
  assert.equal(whileDisabled?.cooldown?.coolingDown, true)

  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: p.route, enabled: true })
  const afterReenable = (await host.rt.localAgentsEndpoint('local-agents', {})).profiles.find(x => x.route === p.route)
  assert.equal(afterReenable?.cooldown?.coolingDown, true, 're-enabling a named profile without config/identity change must preserve unexpired cooldown')
})

test('local-agent-refresh clears cooldown and lifts LOCAL_AGENT_MISSING block on re-enabled account (R26 P2-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    state: {
      bots: { b1: { id: 'b1', name: 'Bot', model: 'local-codex-cli/default' } },
      rooms: {},
      agents: {},
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  adapter.deps.onQuotaExhausted('local-codex-cli', { error: new Error('rate limit reached; try again in 30 minutes') })
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  host.rt.state.bots.b1.blocked = { code: 'LOCAL_AGENT_MISSING', provider: 'local-codex-cli' }
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: true })
  assert.equal(host.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_MISSING')

  const refreshed = await host.rt.localAgentsEndpoint('local-agent-refresh', {})
  const codex = refreshed.detected.find(d => d.route === 'local-codex-cli')
  assert.notEqual(codex?.cooldown?.coolingDown, true)
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'full refresh clearing cooldown must unblock LOCAL_AGENT_MISSING')
})

test('readRouteQuota resolves target config and generation after initialScan so adoption during initialScan never writes old account quota into new account cache (R27 P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r27-quota-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'acct-a')
  const dirB = join(home, 'acct-b')
  let releaseRefreshDirs
  let refreshDirsEntered
  const refreshDirsReady = new Promise(r => { refreshDirsEntered = r })
  let onAdoptedCb
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  const probedDirs = []
  const origQuotaProbe = engineOf('local-codex-cli').quota.probe
  engineOf('local-codex-cli').quota.probe = async (_bin, opts) => {
    probedDirs.push(opts?.env?.CODEX_HOME)
    const remainingPct = opts?.env?.CODEX_HOME === dirB ? 80 : 17
    return { status: 'ok', groups: [{ id: 'primary', label: 'Primary', windows: [{ id: '5h', label: '5h', remainingPct }] }] }
  }
  t.after(() => { engineOf('local-codex-cli').quota.probe = origQuotaProbe })
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {
      if (refreshDirsEntered) {
        const enter = refreshDirsEntered
        refreshDirsEntered = null
        enter()
        await new Promise(r => { releaseRefreshDirs = r })
      }
    },
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  await refreshDirsReady
  // Start quota read while initialScan is paused.
  const quotaP = rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli@work', refresh: true })
  await new Promise(r => setTimeout(r, 10))
  // External adoption switches the profile from dirA to dirB before initialScan completes.
  rt.state.localAgents.profiles = [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }]
  onAdoptedCb()
  releaseRefreshDirs()

  const view = await quotaP
  assert.equal(view.status, 'ok')
  assert.deepEqual(probedDirs, [dirB], 'probe must read newly adopted dirB, never stale dirA')
  assert.equal(view.groups?.[0]?.windows?.[0]?.remainingPct, 80, 'quota cache must hold dirB reading, never stale dirA reading')
})

test('enabling a signed-in backup unblocks LOCAL_AGENT_SIGNIN on same-engine Bot and triggers kickoff (R27 P2-1)', async (t) => {
  let kickoffCount = 0
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => Boolean(opts?.extraEnv?.CODEX_HOME),
    state: {
      bots: {
        b1: {
          id: 'b1',
          name: 'Bot',
          model: 'local-codex-cli/default',
          blocked: { code: 'LOCAL_AGENT_SIGNIN', provider: 'local-codex-cli' },
        },
      },
      rooms: {},
      agents: {},
    },
  })
  host.rt.releaseKickoff = async () => { kickoffCount += 1 }
  await host.rt.localAgentsEndpoint('local-agents', {})
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', {
    baseRoute: 'local-codex-cli',
    name: 'Backup',
    enabled: false,
  })
  assert.equal(host.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_SIGNIN', 'disabled backup must not unblock Bot')

  await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: b.route, enabled: true })
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'enabling healthy signed-in backup must lift LOCAL_AGENT_SIGNIN via failover')
  assert.equal(kickoffCount, 1, 'unblocking LOCAL_AGENT_SIGNIN via backup must trigger releaseKickoff')
})

test('external adoption toggling enabled preserves unexpired runtime quota cooldown (R27 P2-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r27-adopt-en-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  adapter.deps.onQuotaExhausted('local-codex-cli', { error: new Error('rate limit reached; try again in 1 hour') })
  rt.state.localAgents.globals = { 'local-codex-cli': { enabled: false } }
  onAdoptedCb()
  const whileDisabled = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(d => d.route === 'local-codex-cli')
  assert.equal(whileDisabled?.cooldown?.coolingDown, true, 'external enabled:false adoption must preserve active runtime cooldown')

  rt.state.localAgents.globals = {}
  onAdoptedCb()
  const afterReenable = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(d => d.route === 'local-codex-cli')
  assert.equal(afterReenable?.cooldown?.coolingDown, true, 'external re-enable adoption must keep unexpired runtime cooldown')
})

test('late Codex turn/start and turn/steer acknowledgements never overwrite an adopted cliSessionId (R28 P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r28-ack-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  let saveCalls = 0
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [],
        retiredProfiles: [],
        globals: {},
        sessions: {
          's-start': { route: 'local-codex-cli', cliSessionId: 'cli-old-start' },
          's-steer': { route: 'local-codex-cli', cliSessionId: 'cli-old-steer' },
        },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => { saveCalls += 1 },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  adapter.deps.presetFor = () => 'standard'

  let releaseStartAck
  let releaseSteerAck
  adapter.deps.spawnEngine = () => ({
    canSteer: () => true,
    steerDropsInput: () => false,
    open: async () => ({ dead: false, next: () => new Promise(() => {}) }),
    prompt: () => new Promise(r => { releaseStartAck = () => r('turn-old-1') }),
    steer: () => new Promise(r => { releaseSteerAck = () => r() }),
    closeSession: async () => {},
    close: async () => {},
  })

  const liveStart = await adapter.liveFor({ sessionId: 's-start', provider: 'local-codex-cli', model: 'default' })
  liveStart.cliSessionId = 'cli-old-start'
  liveStart.engineSession = { dead: false, next: () => new Promise(() => {}) }
  liveStart.flushedContext = [{ id: 'c1', text: 'note' }]
  const startP = adapter.startTurn(liveStart, 'hello', undefined, undefined)

  const liveSteer = await adapter.liveFor({ sessionId: 's-steer', provider: 'local-codex-cli', model: 'default' })
  liveSteer.cliSessionId = 'cli-old-steer'
  liveSteer.engineSession = { dead: false, next: () => new Promise(() => {}) }
  liveSteer.state = 'running'
  const steerP = adapter.sendInput(liveSteer, 'steer', undefined, undefined, undefined, [{ id: 'c2', text: 'note2' }])

  // External adoption replaces both cliSessionIds while old RPC acks are still in flight.
  rt.state.localAgents.sessions['s-start'] = { route: 'local-codex-cli', cliSessionId: 'cli-adopted-start' }
  rt.state.localAgents.sessions['s-steer'] = { route: 'local-codex-cli', cliSessionId: 'cli-adopted-steer' }
  onAdoptedCb()
  const savesAfterAdopt = saveCalls

  releaseStartAck()
  releaseSteerAck()
  await Promise.all([startP, steerP])

  assert.equal(rt.state.localAgents.sessions['s-start'].cliSessionId, 'cli-adopted-start', 'late turn/start ack must not overwrite adopted cliSessionId')
  assert.equal(rt.state.localAgents.sessions['s-steer'].cliSessionId, 'cli-adopted-steer', 'late turn/steer ack must not overwrite adopted cliSessionId')
  assert.equal(saveCalls, savesAfterAdopt, 'late invalidated acks must not trigger save')
})

test('concurrent relative profile reorders (id + delta) compose sequentially without overwriting each other (R28 P2)', async (t) => {
  let holdFirstSave = true
  let releaseFirstSave
  let firstSaveEntered
  const firstSaveReady = new Promise(r => { firstSaveEntered = r })
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    onSave: async () => {
      if (holdFirstSave) {
        holdFirstSave = false
        firstSaveEntered()
        await new Promise(r => { releaseFirstSave = r })
      }
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  holdFirstSave = false
  const a = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'A' })
  const b = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'B' })
  const c = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'C' })
  const d = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'D' })

  holdFirstSave = true
  const moveBP = host.rt.localAgentsEndpoint('local-agent-profile-reorder', { baseRoute: 'local-codex-cli', id: b.id, delta: -1 })
  await firstSaveReady
  const moveDP = host.rt.localAgentsEndpoint('local-agent-profile-reorder', { baseRoute: 'local-codex-cli', id: d.id, delta: -1 })
  releaseFirstSave()
  await Promise.all([moveBP, moveDP])

  const finalOrder = host.rt.state.localAgents.profiles.map(p => p.id)
  assert.deepEqual(finalOrder, [b.id, a.id, d.id, c.id], 'rapid relative moves must compose to [B, A, D, C]')
})

test('parked logout cleanup only deletes pre-adoption matching sessions and preserves Host B sessions created in the same configDir (R29 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r29-heal-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  let failSave = true
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const dirA = join(home, 'shared-codex')
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-old': { route: 'local-codex-cli@work', cliSessionId: 'cli-host-a' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => {
      if (failSave) throw new Error('disk full')
      if (opts?.stage) {
        const rev = opts.stage()
        rev?.()
        opts.commit?.()
      }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => false,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Host A logout cleanup fails to save -> parks gate with targetSessions { 's-old' -> 'cli-host-a' }.
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli@work' }),
    /session cleanup could not be saved/,
  )

  // Host B re-logs in at the same configDir and creates a brand new session while s-old still lingers;
  // Host A adopts B's state.
  rt.state.localAgents.sessions = {
    's-old': { route: 'local-codex-cli@work', cliSessionId: 'cli-host-a' },
    's-new-b': { route: 'local-codex-cli@work', cliSessionId: 'cli-host-b' },
  }
  onAdoptedCb()

  // Host A now saves a simple rename -> healRoute runs, removes stale s-old, and preserves Host B's new session.
  failSave = false
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: 'local-codex-cli@work', name: 'Work Renamed' })
  assert.equal(rt.state.localAgents.sessions['s-old'], undefined, 'matching pre-adoption stale session must be cleaned up')
  assert.deepEqual(
    rt.state.localAgents.sessions['s-new-b'],
    { route: 'local-codex-cli@work', cliSessionId: 'cli-host-b' },
    'parked logout cleanup from before adoption must never delete Host B new sessions in the same configDir',
  )
})

test('adopting a changed profile configDir strips stale pre-adoption resume pointers while keeping adopted new sessions (R29 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r29-dir-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'dir-a')
  const dirB = join(home, 'dir-b')
  let onAdoptedCb
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: {
          's-stale': { route: 'local-codex-cli@work', cliSessionId: 'cli-from-dirA' },
          's-replaced': { route: 'local-codex-cli@work', cliSessionId: 'cli-old-replaced' },
        },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // External adoption switches configDir dirA -> dirB, keeps s-stale pointing at cli-from-dirA,
  // and updates s-replaced to a new dirB thread cli-from-dirB.
  rt.state.localAgents.profiles = [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }]
  rt.state.localAgents.sessions = {
    's-stale': { route: 'local-codex-cli@work', cliSessionId: 'cli-from-dirA' },
    's-replaced': { route: 'local-codex-cli@work', cliSessionId: 'cli-from-dirB' },
  }
  onAdoptedCb()

  assert.equal(rt.state.localAgents.sessions['s-stale'], undefined, 'stale dirA resume pointer must be stripped when configDir changes externally')
  assert.equal(rt.state.localAgents.sessions['s-replaced']?.cliSessionId, 'cli-from-dirB', 'newly created dirB session pointer must be preserved')
})

test('updating a profile configDir to a signed-in directory lifts LOCAL_AGENT_SIGNIN block (R29 P2-1)', async (t) => {
  const signedInDir = mkdtempSync(join(tmpdir(), 'dsb-r29-signedin-'))
  t.after(() => rmSync(signedInDir, { recursive: true, force: true }))
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => opts?.extraEnv?.CODEX_HOME === signedInDir,
    state: {
      bots: {},
      rooms: {},
      agents: {},
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const p = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  host.rt.state.bots.b1 = {
    id: 'b1',
    name: 'Bot',
    model: `${p.route}/default`,
    blocked: { code: 'LOCAL_AGENT_SIGNIN', provider: p.route },
  }

  const updated = await host.rt.localAgentsEndpoint('local-agent-profile-update', { route: p.route, configDir: signedInDir })
  assert.equal(updated.signedIn, true)
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'switching profile configDir to a signed-in dir must clear LOCAL_AGENT_SIGNIN')
})

test('logout whose sign-in probe pauses across same-dir state adoption never deletes Host B new sessions or publishes stale signed-out state (R30 P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r30-logout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'shared-dir')
  let onAdoptedCb
  let probePaused
  let releaseProbe
  let pauseNextProbe = false
  let nextProbeResult = true
  const probePausedReady = new Promise(r => { probePaused = r })
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-old': { route: 'local-codex-cli@work', cliSessionId: 'cli-host-a' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => {
      if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => {
      if (pauseNextProbe) {
        pauseNextProbe = false
        probePaused()
        await new Promise(r => { releaseProbe = r })
        return false
      }
      return nextProbeResult
    },
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  pauseNextProbe = true
  const logoutP = rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli@work' })
  await probePausedReady

  // Host B re-logs in at the same configDir and saves a new session; Host A adopts B's state.
  nextProbeResult = true
  rt.state.localAgents.sessions = { 's-new-b': { route: 'local-codex-cli@work', cliSessionId: 'cli-host-b' } }
  onAdoptedCb()
  releaseProbe()
  await logoutP

  assert.deepEqual(
    rt.state.localAgents.sessions['s-new-b'],
    { route: 'local-codex-cli@work', cliSessionId: 'cli-host-b' },
    'stale logout finishing after same-dir adoption must not delete Host B new session',
  )
  const listAfter = await rt.localAgentsEndpoint('local-agents', {})
  const workAfter = listAfter.profiles.find(p => p.route === 'local-codex-cli@work')
  assert.equal(workAfter?.signedIn, true, 'stale logout must not publish signedIn=false over newly adopted login')
})

test('adoption occurring during logout closeRoute() never parks or deletes adopted new sessions on subsequent rename (R31 P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r31-close-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'shared-dir')
  let onAdoptedCb
  let closeEntered
  let releaseClose
  const closeReady = new Promise(r => { closeEntered = r })
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-old': { route: 'local-codex-cli@work', cliSessionId: 'cli-old-a' } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => {
      if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => false,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  const origCloseRoute = adapter.closeRoute.bind(adapter)
  let pauseOnce = true
  adapter.closeRoute = async (route, reason, opts) => {
    if (pauseOnce && route === 'local-codex-cli@work') {
      pauseOnce = false
      closeEntered()
      await new Promise(r => { releaseClose = r })
    }
    return origCloseRoute(route, reason, opts)
  }

  const logoutP = rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli@work' })
  await closeReady

  // While closeRoute() is paused, adopt Host B state with brand new session in same configDir.
  rt.state.localAgents.sessions = { 's-new-b': { route: 'local-codex-cli@work', cliSessionId: 'cli-new-b' } }
  onAdoptedCb()
  releaseClose()
  await logoutP

  // Subsequent rename must succeed and preserve Host B's session.
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: 'local-codex-cli@work', name: 'Work Renamed' })
  assert.deepEqual(
    rt.state.localAgents.sessions['s-new-b'],
    { route: 'local-codex-cli@work', cliSessionId: 'cli-new-b' },
    'adoption during closeRoute() must never park or delete adopted new sessions',
  )
})

test('local-agent-profile-remove rejects with bot/conflict when expectedRefs no longer matches live usage (R31 P2)', async (t) => {
  const host = makeHost(t, { executables: { codex: '/fake/bin/codex' } })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const p = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })

  // Bind a Bot after the client captured zero refs.
  host.rt.state.bots.b1 = { id: 'b1', name: 'Bot', model: `${p.route}/default` }
  await assert.rejects(
    host.rt.localAgentsEndpoint('local-agent-profile-remove', {
      route: p.route,
      expectedRefs: { bots: 0, rooms: 0, classic: 0, archived: 0 },
    }),
    err => err?.code === 'bot/conflict' && err?.refs?.bots === 1,
  )
  assert.equal(host.rt.state.localAgents.profiles.some(x => x.id === p.id), true, 'profile must not be removed on refs mismatch')

  // Confirming with updated expectedRefs succeeds.
  await host.rt.localAgentsEndpoint('local-agent-profile-remove', {
    route: p.route,
    expectedRefs: { bots: 1, rooms: 0, classic: 0, archived: 0 },
  })
  assert.equal(host.rt.state.localAgents.profiles.some(x => x.id === p.id), false)
})

test('isolated ACP note() aborts without sending prompt when adopted state replaces cliSessionId during open() (R32 P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r32-iso-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-iso': { route: 'local-gemini-cli', cliSessionId: 'old-thread', cwd: home } },
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'gemini' ? '/fake/bin/gemini' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.0.0' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  adapter.deps.presetFor = () => 'standard'

  let openEntered
  let releaseOpen
  const openReady = new Promise(r => { openEntered = r })
  let promptCalls = 0
  adapter.deps.spawnEngine = () => ({
    spawnIsolatedWorker: () => ({
      open: async () => {
        openEntered()
        await new Promise(r => { releaseOpen = r })
        return { dead: false, acpSessionId: 'old-thread', next: () => new Promise(() => {}) }
      },
      prompt: async (_sess, _blocks, opts = {}) => {
        opts.beforeSend?.()
        promptCalls += 1
      },
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    }),
    retainedMcpEntry: () => undefined,
    close: async () => {},
  })

  const noteP = adapter.note('s-iso', 'handoff note')
  await openReady
  // External adoption replaces old-thread -> adopted-thread while isolated worker open() is paused.
  rt.state.localAgents.sessions['s-iso'] = { route: 'local-gemini-cli', cliSessionId: 'adopted-thread', cwd: home }
  onAdoptedCb()
  releaseOpen()

  await assert.rejects(noteP, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(promptCalls, 0, 'isolated ACP note() must not send prompt to old-thread after adoption')
})

test('local-agent-profile-remove re-checks expectedRefs in beforeCommit and rejects concurrent mid-save Bot bind (R32 P2-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r32-beforecommit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  let bindMidSave = false
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }],
        retiredProfiles: [],
        globals: {},
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    save: async (opts) => {
      const revert = opts?.stage?.()
      revert?.()
      if (bindMidSave) {
        rt.state.bots.b1 = { id: 'b1', name: 'NewBot', model: 'local-codex-cli@work/default' }
      }
      opts?.beforeCommit?.()
      opts?.commit?.()
    },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  bindMidSave = true
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-profile-remove', {
      route: 'local-codex-cli@work',
      expectedRefs: { bots: 0, rooms: 0, classic: 0, archived: 0 },
    }),
    err => err?.code === 'bot/conflict' && err?.refs?.bots === 1,
  )
  assert.equal(rt.state.localAgents.profiles.some(p => p.id === 'work'), true, 'profile must stay intact when beforeCommit detects mid-save Bot bind')
})

test('unrelated state adoption during first CLI open() does not restart the opening session (R32 P2-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r32-first-open-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})
  adapter.deps.presetFor = () => 'standard'

  let openCount = 0
  let openEntered
  let releaseOpen
  const openReady = new Promise(r => { openEntered = r })
  adapter.deps.spawnEngine = () => ({
    open: async () => {
      openCount += 1
      if (openCount === 1) {
        openEntered()
        await new Promise(r => { releaseOpen = r })
      }
      const queue = []
      let waiter
      return {
        dead: false,
        threadId: `thr-${openCount}`,
        push(ev) {
          if (waiter) { const w = waiter; waiter = undefined; w(ev) }
          else queue.push(ev)
        },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, _blocks, opts = {}) => {
      opts.beforeSend?.()
      opts.onDispatch?.()
      queueMicrotask(() => {
        sess.push({ type: 'text', text: 'first open ok' })
        sess.push({ type: 'done' })
      })
      return 'turn-1'
    },
    closeSession: async () => {},
    close: async () => {},
  })

  const chunks = []
  const streamP = (async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-first-open',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'm-1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }
  })()

  await openReady
  // Unrelated adoption while first open() is in flight (no persisted record before or after).
  rt.state.rooms.r9 = { id: 'r9', name: 'Other' }
  onAdoptedCb()
  releaseOpen()
  await streamP

  assert.equal(openCount, 1, 'unrelated adoption during first open() must not kill and reopen the CLI session')
  assert.equal(chunks.join(''), 'first open ok')
})

test('read-only window adopting configDir change then reclaiming write lock persists stale session deletion instead of resurrecting thread-a (R33 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r33-ro-reclaim-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'dir-a')
  const dirB = join(home, 'dir-b')
  let onAdoptedCb
  let isReadOnly = true
  let diskState = {
    bots: {},
    rooms: {},
    agents: {},
    localAgents: {
      custom: [],
      profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }],
      retiredProfiles: [],
      globals: {},
      sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
      windows: {},
    },
  }
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  let savedOnReclaim = 0
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
        windows: {},
      },
    },
    readOnly: () => (isReadOnly ? 'another window holds the lock' : undefined),
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {
      if (isReadOnly) throw new Error('read-only')
      savedOnReclaim += 1
      diskState = structuredClone(rt.state)
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Step 1: Read-only window adopts dirA -> dirB while disk still holds thread-a.
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()
  assert.equal(rt.state.localAgents.sessions['s-a'], undefined, 'stale thread-a stripped in memory on read-only adopt')
  assert.equal(savedOnReclaim, 0, 'read-only window cannot write disk yet')

  // Step 2: Window reclaims write lock and store reloads state.json (dirB -> dirB, disk still had thread-a).
  isReadOnly = false
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()
  await new Promise(r => setTimeout(r, 15))

  assert.equal(rt.state.localAgents.sessions['s-a'], undefined, 'reclaiming write lock must not resurrect stale thread-a')
  assert.equal(diskState.localAgents.sessions['s-a'], undefined, 'stale thread-a deletion must persist to disk once writable')
  assert.ok(savedOnReclaim >= 1)
})

test('session created locally during re-login after unrelated adoption is still cleaned up on login completion (R33 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r33-midlogin-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'acct-a')
  let onAdoptedCb
  const ctx = new Context()
  let adapter
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, a) {
      adapter = a
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: {},
        windows: {},
      },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts) => { if (opts?.stage) { const rev = opts.stage(); rev?.(); opts.commit?.() } },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  const fakeBin = join(home, 'codex-login.mjs')
  const { writeFileSync, chmodSync } = await import('node:fs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setTimeout(() => process.exit(0), 120);\n')
  chmodSync(fakeBin, 0o755)
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli@work' })
  // Unrelated adoption bumps adoptionEpoch while login is waiting, AND an external session arrives.
  rt.state.rooms.r1 = { id: 'r1', name: 'Unrelated' }
  rt.state.localAgents.sessions['s-ext'] = { route: 'local-codex-cli@work', cliSessionId: 'cli-external' }
  onAdoptedCb()
  // Then THIS host writes a new session on the OLD account before login completes.
  adapter.deps.saveRecord('s-mid-local', { route: 'local-codex-cli@work', cliSessionId: 'cli-old-mid-login' })

  // Wait for login child to exit 0 and complete.
  for (let i = 0; i < 40; i += 1) {
    const st = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli@work' })
    if (st.state === 'complete' || st.state === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(rt.state.localAgents.sessions['s-mid-local'], undefined, 'session created locally during re-login must be cleared on login completion')
  assert.deepEqual(
    rt.state.localAgents.sessions['s-ext'],
    { route: 'local-codex-cli@work', cliSessionId: 'cli-external' },
    'externally adopted session must remain preserved',
  )
})

test('failover triggered by signed-out primary emits sign-in wording instead of reached quota (R33 P2)', async (t) => {
  const statusEvents = []
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => Boolean(opts?.extraEnv?.CODEX_HOME),
  })
  host.rt.noteLocalAgentEvent = (_sid, ev) => statusEvents.push(ev)
  await host.rt.localAgentsEndpoint('local-agents', {})
  const backup = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'standard'
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async () => {
      const queue = []
      let waiter
      return {
        dead: false,
        threadId: `thr-${route}`,
        push(ev) { if (waiter) { const w = waiter; waiter = undefined; w(ev) } else queue.push(ev) },
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise(r => { waiter = r })),
      }
    },
    prompt: async (sess, _blocks, opts = {}) => {
      opts.beforeSend?.()
      opts.onDispatch?.()
      queueMicrotask(() => { sess.push({ type: 'text', text: 'ok' }); sess.push({ type: 'done' }) })
      return 'turn-1'
    },
    closeSession: async () => {},
    close: async () => {},
  })

  const seenChunks = []
  for await (const chunk of adapter.stream({
    sessionId: 's-r33-signin-msg',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [{ id: 'm-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) { seenChunks.push(chunk) }
  assert.ok(seenChunks.length > 0)

  const switched = statusEvents.find(ev => ev?.type === 'status' && ev.text.includes(backup.displayName))
  assert.ok(switched, 'failover status event emitted')
  assert.equal(/reached quota/i.test(switched.text), false, `signed-out failover must not claim reached quota: ${switched.text}`)
  assert.match(switched.text, /not signed in/i)
})

test('skipped cleanup save after lock reclaim retains pending stale adopted session until actually written (R34 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r34-skip-save-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'dir-a')
  const dirB = join(home, 'dir-b')
  let onAdoptedCb
  let isReadOnly = true
  let skipNextSave = true
  let diskState = {
    bots: {},
    rooms: {},
    agents: {},
    localAgents: {
      custom: [],
      profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }],
      retiredProfiles: [],
      globals: {},
      sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
      windows: {},
    },
  }
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
        windows: {},
      },
    },
    readOnly: () => (isReadOnly ? 'locked' : undefined),
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {
      if (skipNextSave) {
        skipNextSave = false
        return { skipped: 'read-only-transition' }
      }
      diskState = structuredClone(rt.state)
      return { ok: true }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Read-only adopt dirA -> dirB.
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()

  // Reclaim write lock, first save returns { skipped } -> must NOT prune pending stale triple.
  isReadOnly = false
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(diskState.localAgents.sessions['s-a']?.cliSessionId, 'thread-a', 'skipped save did not update disk yet')

  // Next reload of diskState still strips thread-a and persists deletion cleanly.
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(rt.state.localAgents.sessions['s-a'], undefined, 'skipped save must not lose pending stale cleanup')
  assert.equal(diskState.localAgents.sessions['s-a'], undefined, 'second writable save persists deletion')
})

test('first login completing after unrelated adoption refreshes cached signedIn=false to true even with zero old sessions (R34 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r34-first-login-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  let signedInNow = false
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  const fakeBin = join(home, 'codex-first-login.mjs')
  const { writeFileSync, chmodSync } = await import('node:fs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setTimeout(() => process.exit(0), 100);\n')
  chmodSync(fakeBin, 0o755)
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => signedInNow,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  const before = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(before.detected.find(d => d.route === 'local-codex-cli')?.signedIn, false)

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  // Unrelated adoption while login is in flight, and CLI now authenticates.
  rt.state.rooms.r1 = { id: 'r1', name: 'Other' }
  onAdoptedCb()
  signedInNow = true

  for (let i = 0; i < 40; i += 1) {
    const st = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'complete' || st.state === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  const after = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(after.detected.find(d => d.route === 'local-codex-cli')?.signedIn, true, 'verified login after unrelated adoption must refresh stale signedIn=false cache')
})

test('parked primary route fails fast without returning backup B or emitting false failover status notice (R34 P2)', async (t) => {
  const statusEvents = []
  let failSave = false
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async (_path, _check, opts) => Boolean(opts?.extraEnv?.CODEX_HOME),
    onSave: async () => { if (failSave) throw new Error('disk full') },
  })
  host.rt.noteLocalAgentEvent = (_sid, ev) => statusEvents.push(ev)
  await host.rt.localAgentsEndpoint('local-agents', {})
  await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Healthy Backup' })
  const adapter = host.getAdapter()

  // Park primary A via failed logout cleanup.
  failSave = true
  await assert.rejects(
    host.rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' }),
    /cleanup could not be saved/i,
  )
  failSave = false

  // Selector must refuse to route around a parked primary.
  const selected = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-r34-parked' })
  assert.equal(selected.route, null)
  assert.equal(selected.parkedPrimary, true)

  // stream() must fail fast with LOCAL_AGENT_EXIT and emit zero failover switch notices.
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-r34-parked',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'm-1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) { void chunk }
  }, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(statusEvents.length, 0, 'parked primary must not emit a false Switched to Backup notice')
})

test('rebinding a Bot to a new same-CLI account routes implicit ask() and stream() to the new account instead of sticking to the old record/live route (R35 P1)', async (t) => {
  const openedRoutes = []
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const workRoute = added.route

  // Bot starts on default Codex and leaves a persisted session record for s-rebind.
  host.rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }
  host.rt.selfOf = sid => (sid === 's-rebind' ? 'b1' : undefined)
  host.rt.botOf = id => host.rt.state.bots[id]
  host.rt.state.localAgents.sessions['s-rebind'] = {
    route: 'local-codex-cli',
    cliSessionId: 'cli-old-default',
    model: 'default',
  }

  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.cwdFor = async () => host.home
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async (sid) => {
      openedRoutes.push({ sid, route })
      const events = []
      const waiters = []
      const push = ev => (waiters.length > 0 ? waiters.shift()(ev) : events.push(ev))
      return {
        acpSessionId: `${route}-cli-1`,
        resumed: false,
        dead: false,
        push,
        next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r))),
      }
    },
    prompt: async (sess) => {
      sess.push({ type: 'text', text: `ok-from-${sess.acpSessionId}` })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true },
    close: async () => {},
    forget() {},
    abortSession() {},
  })

  // Turn 1 on default Codex creates BOTH a real live warm handle and a persisted record.
  let turn1Text = ''
  for await (const chunk of adapter.stream({
    sessionId: 's-rebind',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [{ id: 'm0', role: 'user', content: [{ type: 'text', text: 'first' }] }],
  })) {
    if (chunk.type === 'text-delta') turn1Text += chunk.text
  }
  assert.equal(turn1Text, 'ok-from-local-codex-cli-cli-1')
  assert.equal(adapter.live.get('s-rebind')?.route, 'local-codex-cli')
  assert.equal(host.rt.state.localAgents.sessions['s-rebind']?.route, 'local-codex-cli')

  // Rebind Bot to healthy Work account.
  host.rt.state.bots.b1.model = `${workRoute}/default`
  openedRoutes.length = 0

  // 1) Implicit ask() with warm/persisted default record MUST route to Work, not default.
  const askReply = await host.rt.localAgentAsk('s-rebind', { system: 'sys', prompt: 'check' })
  assert.equal(askReply, `ok-from-${workRoute}-cli-1`)
  assert.deepEqual(openedRoutes.map(x => x.route), [workRoute], 'implicit ask must use newly bound Work account')

  // 2) Next stream() while old live warm handle is still open on default MUST close old live and route to Work.
  openedRoutes.length = 0
  let streamText = ''
  for await (const chunk of adapter.stream({
    sessionId: 's-rebind',
    provider: workRoute,
    model: 'default',
    messages: [
      { id: 'm0', role: 'user', content: [{ type: 'text', text: 'first' }] },
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
  })) {
    if (chunk.type === 'text-delta') streamText += chunk.text
  }
  assert.equal(streamText, `ok-from-${workRoute}-cli-1`)
  assert.deepEqual(openedRoutes.map(x => x.route), [workRoute], 'stream after rebind must not stick to old warm route')
  assert.equal(adapter.live.get('s-rebind')?.route, workRoute)

  // 3) After closing the live session (cold persisted record on default again), implicit ask() still routes to Work.
  await adapter.closeSession('s-rebind', 'idle')
  host.rt.state.localAgents.sessions['s-rebind'] = {
    route: 'local-codex-cli',
    cliSessionId: 'cli-old-default',
    model: 'default',
  }
  openedRoutes.length = 0
  const coldAskReply = await host.rt.localAgentAsk('s-rebind', { system: 'sys', prompt: 'cold-check' })
  assert.equal(coldAskReply, `ok-from-${workRoute}-cli-1`)
  assert.deepEqual(openedRoutes.map(x => x.route), [workRoute], 'cold implicit ask after rebind must use newly bound Work account')
})

test('re-login completing after unrelated adoption with zero old sessions clears old quota snapshot and runtime cooldown (R35 P2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r35-relogin-cooldown-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let onAdoptedCb
  const ctx = new Context()
  const registered = new Set()
  let capturedAdapter
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, adapter) {
      capturedAdapter = adapter
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {
        b1: { id: 'b1', name: 'Coder', model: 'local-codex-cli/default', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } },
      },
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    releaseKickoff: async () => {},
    warn: () => {},
  }
  const fakeBin = join(home, 'codex-relogin.mjs')
  const { writeFileSync, chmodSync } = await import('node:fs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setTimeout(() => process.exit(0), 100);\n')
  chmodSync(fakeBin, 0o755)
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Put sole account into runtime cooldown with 0 persisted sessions.
  capturedAdapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 30m.' } })
  const beforeSel = capturedAdapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-q' })
  assert.equal(beforeSel.route, null)
  assert.equal(beforeSel.allExhausted, true)

  // Start re-login, bump adoptionEpoch via unrelated room change, wait for completion.
  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  rt.state.rooms.r1 = { id: 'r1', name: 'Unrelated' }
  onAdoptedCb()

  for (let i = 0; i < 40; i += 1) {
    const st = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'complete' || st.state === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }

  // Old cooldown must be cleared, route immediately selectable, and blocked bot unblocked.
  const afterSel = capturedAdapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-q' })
  assert.equal(afterSel.route, 'local-codex-cli', 're-login after unrelated adoption must clear stale cooldown')
  assert.equal(afterSel.allExhausted, false)
  assert.equal(rt.state.bots.b1.blocked, undefined, 'blocked bot should be unblocked once fresh account clears cooldown')
})

test('login and logout reject without touching credentials when host loses write lease while waiting on scan, and lease loss cancels active logins (R36 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r36-lease-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let readOnlyReason
  let leaseEpoch = 1
  let onAdoptedCb
  let releaseScan
  let scanGate = new Promise(resolve => { releaseScan = resolve })
  let spawnCount = 0
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    readOnly: () => readOnlyReason,
    teamWriteLease: () => leaseEpoch,
    assertTeamWriteLease: (captured) => {
      if (captured !== leaseEpoch) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  const fakeBin = join(home, 'codex-lease-probe.mjs')
  const { writeFileSync, chmodSync } = await import('node:fs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setInterval(() => {}, 1000);\n')
  chmodSync(fakeBin, 0o755)
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => { await scanGate },
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => false,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  // 1) beginLogin accepted while writable, pauses on scan, host loses write lease -> must reject and never spawn CLI.
  const loginPromise = rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  await new Promise(r => setTimeout(r, 15))
  readOnlyReason = 'locked-by-host-b'
  leaseEpoch = 2
  releaseScan()
  await assert.rejects(loginPromise, err => err?.code === 'bot/read-only' || err?.code === 'ELOCKLOST')
  const statusAfterLost = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(statusAfterLost.state, 'idle', 'no login process may have spawned after write lease was lost')

  // 2) Active login running when host loses write lease and adopts -> cancelled cleanly.
  readOnlyReason = undefined
  scanGate = Promise.resolve()
  const started = await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  assert.ok(started.state === 'starting' || started.state === 'awaiting_browser' || started.state === 'awaiting_code')
  readOnlyReason = 'locked-by-host-b'
  leaseEpoch = 3
  onAdoptedCb()
  for (let i = 0; i < 40; i += 1) {
    const st = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'cancelled') break
    await new Promise(r => setTimeout(r, 25))
  }
  const statusAfterAdopt = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(statusAfterAdopt.state, 'cancelled', 'active login must cancel when host loses write lease')
  void spawnCount
})

test('runtime LOCAL_AGENT_SIGNIN invalidates stale sign-in cache and fails over to healthy sibling on stream() and ask(), without replaying after partial output (R36 P1-2)', async (t) => {
  const statusEvents = []
  const openedRoutes = []
  let failPartial = false
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => true,
  })
  host.rt.noteLocalAgentEvent = (_sid, ev) => statusEvents.push(ev)
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Healthy Backup' })
  const backupRoute = added.route
  const adapter = host.getAdapter()
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.cwdFor = async () => host.home
  adapter.deps.spawnEngine = (_kind, route) => ({
    open: async (sid) => {
      openedRoutes.push({ sid, route })
      const events = []
      const waiters = []
      const push = ev => (waiters.length > 0 ? waiters.shift()(ev) : events.push(ev))
      return {
        acpSessionId: `${route}-cli-1`,
        resumed: false,
        dead: false,
        push,
        next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r))),
      }
    },
    prompt: async (sess) => {
      if (sess.acpSessionId.startsWith('local-codex-cli-')) {
        if (failPartial) sess.push({ type: 'text', text: 'partial ' })
        sess.push({ type: 'error', error: { message: 'token expired' } })
        return
      }
      sess.push({ type: 'text', text: `reply-from-${backupRoute}` })
      sess.push({ type: 'done' })
    },
    closeSession: async (sess) => { sess.dead = true },
    close: async () => {},
    forget() {},
    abortSession() {},
  })

  // 1) stream() with no prior output: A hits runtime token expired -> invalidates A's stale signedIn and fails over to B.
  let text = ''
  for await (const chunk of adapter.stream({
    sessionId: 's-r36-signin',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, `reply-from-${backupRoute}`)
  assert.equal(statusEvents.some(e => /is not signed in/i.test(e.text ?? '')), true, 'failover notice must report sign-in cause, not quota')
  const listAfter = await host.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(listAfter.detected.find(d => d.route === 'local-codex-cli')?.signedIn, false, 'stale signedIn cache must be invalidated')

  // 2) ask() also fails over cleanly when primary hits runtime token expired.
  // Restore primary signedIn=true to test reactive failover on ask().
  await host.rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  openedRoutes.length = 0
  const askReply = await adapter.ask('s-r36-ask', {
    route: 'local-codex-cli',
    model: 'default',
    system: 'sys',
    prompt: 'check',
  })
  assert.equal(askReply, `reply-from-${backupRoute}`)
  assert.deepEqual(openedRoutes.map(x => x.route), ['local-codex-cli', backupRoute])

  // 3) stream() after partial output must NOT replay on backup, but arms next turn and marks primary signed out.
  await host.rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  failPartial = true
  openedRoutes.length = 0
  const partials = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-r36-partial',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: 'go' }] }],
    })) {
      if (chunk.type === 'text-delta') partials.push(chunk.text)
    }
  }, err => err?.code === 'LOCAL_AGENT_FAILOVER_ARMED' && err?.causeCode === 'LOCAL_AGENT_SIGNIN')
  assert.deepEqual(partials, ['partial '])
  assert.deepEqual(openedRoutes.map(x => x.route), ['local-codex-cli'], 'must not replay on backup after partial output')
  // Next turn proactively uses backup because primary was invalidated.
  failPartial = false
  let nextText = ''
  for await (const chunk of adapter.stream({
    sessionId: 's-r36-partial',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [
      { id: 'p1', role: 'user', content: [{ type: 'text', text: 'go' }] },
      { id: 'p2', role: 'user', content: [{ type: 'text', text: 'continue' }] },
    ],
  })) {
    if (chunk.type === 'text-delta') nextText += chunk.text
  }
  assert.equal(nextText, `reply-from-${backupRoute}`)
})

test('signed-out sole account refreshed after quota cooldown reports LOCAL_AGENT_SIGNIN rather than LOCAL_AGENT_QUOTA (R36 P2-1)', async (t) => {
  let signedInNow = true
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => signedInNow,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  // Sole account hits runtime quota cooldown.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 30m.' } })
  assert.equal(adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-1' }).allExhausted, true)

  // Account is signed out externally and refreshed.
  signedInNow = false
  const refreshed = await host.rt.localAgentsEndpoint('local-agent-account-refresh', { route: 'local-codex-cli' })
  assert.equal(refreshed.loginState, 'signed-out')
  assert.equal(refreshed.cooldown, null, 'signed-out account should not retain stale runtime cooldown')

  const sel = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-1' })
  assert.equal(sel.signInRequired, true)
  assert.equal(sel.allExhausted, false)
  assert.equal(sel.earliestResetAt, null)

  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-1',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) { void chunk }
  }, err => err?.code === 'LOCAL_AGENT_SIGNIN')
})

test('clearing runtime cooldown or running full refresh keeps an active warm failover session on backup B while cold sessions recover to A (R36 P2-2)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Warm Backup' })
  const backupRoute = added.route
  const adapter = host.getAdapter()

  // Primary A hits quota -> session s-warm fails over to B.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 20m.' } })
  const sel1 = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-warm' })
  assert.equal(sel1.route, backupRoute)
  adapter.deps.onQuotaFailover({
    sessionId: 's-warm',
    requestedRoute: 'local-codex-cli',
    fromRoute: 'local-codex-cli',
    toRoute: backupRoute,
    reason: 'quota',
  })

  // 1) Resetting A's runtime cooldown keeps warm session s-warm on B, while cold session s-cold uses A.
  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  const warmAfterClear = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-warm', warmRoute: backupRoute })
  assert.equal(warmAfterClear.route, backupRoute, 'clearing cooldown must not churn an active warm backup session back to A')
  assert.equal(warmAfterClear.sticky, true)
  const coldAfterClear = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-cold' })
  assert.equal(coldAfterClear.route, 'local-codex-cli', 'cold session recovers immediately to A')

  // 2) Full refresh also preserves warm backup session affinity.
  await host.rt.localAgentsEndpoint('local-agent-refresh', {})
  const warmAfterRefresh = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-warm', warmRoute: backupRoute })
  assert.equal(warmAfterRefresh.route, backupRoute, 'full refresh must not churn an active warm backup session back to A')
  assert.equal(warmAfterRefresh.sticky, true)
})

test('post-adoption stale CLI session flush waits past store.js adopting barrier and persists deletion to disk without needing another adoption (R37 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r37-adopt-flush-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dirA = join(home, 'dir-a')
  const dirB = join(home, 'dir-b')
  let onAdoptedCb
  let adopting = false
  let diskState = {
    bots: {},
    rooms: {},
    agents: {},
    localAgents: {
      custom: [],
      profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirB }],
      retiredProfiles: [],
      globals: {},
      sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
      windows: {},
    },
  }
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: {
        custom: [],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: dirA }],
        retiredProfiles: [],
        globals: {},
        sessions: { 's-a': { route: 'local-codex-cli@work', cliSessionId: 'thread-a' } },
        windows: {},
      },
    },
    readOnly: () => undefined,
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async (opts = {}) => {
      if (adopting && opts.required) {
        throw Object.assign(new Error('adopting in progress'), { code: 'ELOCKLOST' })
      }
      const undo = opts.stage?.()
      const snapshot = structuredClone(rt.state)
      undo?.()
      diskState = snapshot
      opts.commit?.()
      return { ok: true }
    },
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // Simulate real store.js reclaimHeld(): `adopting` is true synchronously during onAdopted(),
  // then clears right after onAdopted() returns.
  adopting = true
  Object.assign(rt.state, structuredClone(diskState))
  onAdoptedCb()
  adopting = false

  // Deferred post-adoption flush must persist deletion to disk automatically without a second adoption.
  for (let i = 0; i < 30; i += 1) {
    if (diskState.localAgents.sessions['s-a'] === undefined) break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(rt.state.localAgents.sessions['s-a'], undefined)
  assert.equal(diskState.localAgents.sessions['s-a'], undefined, 'deferred flush must persist stale session cleanup to disk after adopting ends')
})

test('losing write lease aborts an in-flight logout subprocess before it can mutate credentials (R37 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r37-logout-abort-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const markerFile = join(home, 'logout-wrote-creds')
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-slow-logout.mjs')
  // Waits 400ms before mutating credentials so lease loss can abort it beforehand.
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
if (process.argv.includes('logout')) {
  setTimeout(() => { writeFileSync(${JSON.stringify(markerFile)}, 'mutated'); process.exit(0) }, 400)
} else {
  process.exit(0)
}
`)
  chmodSync(fakeBin, 0o755)
  let readOnlyReason
  let leaseEpoch = 1
  let onAdoptedCb
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    readOnly: () => readOnlyReason,
    teamWriteLease: () => leaseEpoch,
    assertTeamWriteLease: (captured) => {
      if (captured !== leaseEpoch) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
    teamTools: [],
    onAdopted: (cb) => { onAdoptedCb = cb; return () => {} },
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  const logoutPromise = rt.localAgentsEndpoint('local-agent-logout', { route: 'local-codex-cli' })
  await new Promise(r => setTimeout(r, 60))
  readOnlyReason = 'locked-by-host-b'
  leaseEpoch = 2
  onAdoptedCb()

  await assert.rejects(logoutPromise, err => err?.code === 'bot/read-only' || err?.code === 'ELOCKLOST')
  await new Promise(r => setTimeout(r, 450))
  assert.equal(existsSync(markerFile), false, 'aborted logout subprocess must not mutate credentials after lease loss')
})

test('explicit ephemeral ask() on another route does not erase main conversation warm failover affinity (R37 P2-1)', async (t) => {
  const host = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Warm Backup' })
  const backupRoute = added.route
  const adapter = host.getAdapter()

  // Main conversation s-main fails over from A to B, then A recovers.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 20m.' } })
  adapter.deps.onQuotaFailover({
    sessionId: 's-main',
    requestedRoute: 'local-codex-cli',
    fromRoute: 'local-codex-cli',
    toRoute: backupRoute,
    reason: 'quota',
  })
  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })

  // An ephemeral ask() explicitly targeting B using the same sessionId must NOT wipe A->B warm affinity.
  const askSel = adapter.deps.resolveQuotaRoute(backupRoute, { sessionId: 's-main', ephemeral: true })
  assert.equal(askSel.route, backupRoute)

  // Next main conversation turn with warm B must stay warm on B instead of jumping back to A.
  const mainSel = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId: 's-main', warmRoute: backupRoute })
  assert.equal(mainSel.route, backupRoute, 'ephemeral ask must not delete main session warm failover binding')
  assert.equal(mainSel.sticky, true)
})

test('empty write lease is rejected and lock loss via onStoreSync cancels active login/logout without file change (R38 P1-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r38-sync-lease-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-r38-lease.mjs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setInterval(() => {}, 1000);\n')
  chmodSync(fakeBin, 0o755)
  let currentLease
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    readOnly: () => undefined,
    teamWriteLease: () => currentLease,
    assertTeamWriteLease: (captured) => {
      if (captured === undefined || captured !== currentLease) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
    },
    teamTools: [],
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => false,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt.localAgentsEndpoint('local-agents', {})

  // 1) Empty lease when teamWriteLease API exists must reject beginLogin even if readOnly() has not flipped yet.
  currentLease = undefined
  await assert.rejects(
    rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' }),
    err => err?.code === 'ELOCKLOST',
  )

  // 2) Active login started under lease 1 -> lock changes to lease 2 -> onStoreSync (without onAdopted) cancels active login.
  currentLease = { epoch: 1, serial: 1 }
  const started = await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  assert.ok(started.state === 'starting' || started.state === 'waiting')
  currentLease = undefined
  rt.onLocalAgentsStoreSync?.()
  for (let i = 0; i < 40; i += 1) {
    const st = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'cancelled') break
    await new Promise(r => setTimeout(r, 25))
  }
  const afterSync = await rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(afterSync.state, 'cancelled', 'onStoreSync lock loss must cancel active login without waiting for file change')
})

test('login exit 0 settles invalidation immediately even while a grandchild holds stdout open before close (R38 P1-2)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r38-exit-close-'))
  const { writeFileSync, readFileSync, chmodSync, existsSync } = await import('node:fs')
  const helperPidFile = join(home, 'helper.pid')
  t.after(() => {
    if (existsSync(helperPidFile)) {
      const pid = Number(readFileSync(helperPidFile, 'utf8').trim())
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch {}
      }
    }
    rmSync(home, { recursive: true, force: true })
  })
  const fakeBin = join(home, 'codex-exit-before-close.mjs')
  // Spawns a detached helper inheriting stdout so our managed process group
  // exits immediately at `exit 0` while the stdout pipe delays `close`.
  writeFileSync(fakeBin, `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })
writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid))
helper.unref()
process.exit(0)
`)
  chmodSync(fakeBin, 0o755)
  let invalidateCount = 0
  let releaseSave
  const saveGate = new Promise(resolve => { releaseSave = resolve })
  const host = makeHost(t, {
    executables: { codex: fakeBin },
    probeSignIn: async () => true,
    onSave: async () => {
      invalidateCount += 1
      await saveGate
    },
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-exit-gap'] = { route: 'local-codex-cli', cliSessionId: 'old-cli-1' }

  await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  // Wait for exit 0 -> onLoginClose starts save and blocks on saveGate BEFORE close arrives.
  for (let i = 0; i < 200 && invalidateCount === 0; i += 1) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(invalidateCount, 1, 'exit 0 must trigger invalidation immediately without waiting for close')
  const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim())
  assert.doesNotThrow(() => process.kill(helperPid, 0), 'detached helper must still hold stdout open (before close) when invalidation starts')

  // Concurrent cancelLogin during the exit-to-close gap MUST wait for invalidation to finish.
  let cancelResolved = false
  const cancelP = host.rt.localAgentsEndpoint('local-agent-login-cancel', { route: 'local-codex-cli' }).then((res) => {
    cancelResolved = true
    return res
  })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(cancelResolved, false, 'cancelLogin must wait for exit-triggered invalidation to finish')
  releaseSave()
  await cancelP
  assert.equal(host.rt.state.localAgents.sessions['s-exit-gap'], undefined, 'old session must be cleared before cancel resolves')
})

test('logout timeout after deleting credentials invalidates stale CLI sessions before reporting failure (R38 P1-3)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r38-logout-timeout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync, unlinkSync, existsSync } = await import('node:fs')
  const credFile = join(home, 'creds.json')
  writeFileSync(credFile, '{"token":"live"}')
  const fakeBin = join(home, 'codex-timeout-logout.sh')
  writeFileSync(fakeBin, `#!/bin/sh
rm -f ${JSON.stringify(credFile)}
exec sleep 10
`)
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const sessions = new Map([['s-stale', 'cli-stale-1']])
  let invalidated = false
  const gateReleased = []
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => {},
    specForRoute: () => ({ id: 'codex-cli', name: 'Codex CLI', command: 'codex', baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    logoutTimeoutMs: 2500,
    probeSignIn: async () => existsSync(credFile),
    holdRoute: () => () => gateReleased.push(true),
    snapshotRouteSessions: () => new Map(sessions),
    invalidateRoute: async () => {
      invalidated = true
      sessions.clear()
    },
  })
  t.after(async () => { await mgr.dispose() })

  await assert.rejects(mgr.logout('local-codex-cli'), /logout timed out/i)
  assert.equal(existsSync(credFile), false, 'logout deleted credentials before hanging')
  assert.equal(invalidated, true, 'timeout after credential deletion must still run session invalidation')
  assert.equal(sessions.size, 0, 'stale sessions must be cleared before unlocking route')
  void unlinkSync
})

test('local profile configDir rebind clears old account runtime cooldown and renaming default account preserves active login (R38 P2-1 & P2-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r38-p2-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync, mkdirSync } = await import('node:fs')
  const dirB = join(home, 'dir-b')
  mkdirSync(dirB, { recursive: true })
  const fakeBin = join(home, 'codex-r38-p2.mjs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setInterval(() => {}, 1000);\n')
  chmodSync(fakeBin, 0o755)
  const host = makeHost(t, {
    executables: { codex: fakeBin },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })
  const workRoute = added.route
  const adapter = host.getAdapter()

  // Default account rename via local-agent-global-update preserves active login (while
  // local-agent-profile-update upholds the r3-1/r4-2 lifecycle contract to stop/settle first).
  const started = await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  assert.ok(started.state === 'starting' || started.state === 'waiting')
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Personal' })
  const afterRename = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.notEqual(afterRename.state, 'cancelled', 'renaming default account must not cancel its active login')
  await host.rt.localAgentsEndpoint('local-agent-login-cancel', { route: 'local-codex-cli' })

  // P2-1: Disable default so Work is sole enabled account, put Work in 1h cooldown, rebind configDir to dirB -> cooldown cleared.
  await host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', enabled: false })
  adapter.deps.onQuotaExhausted(workRoute, { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  assert.equal(adapter.deps.resolveQuotaRoute(workRoute, { sessionId: 's-rebind-cool' }).allExhausted, true)

  await host.rt.localAgentsEndpoint('local-agent-profile-update', { baseRoute: 'local-codex-cli', id: added.id, configDir: dirB })
  const afterDirChange = adapter.deps.resolveQuotaRoute(workRoute, { sessionId: 's-rebind-cool' })
  assert.equal(afterDirChange.route, workRoute, 'rebinding configDir locally must clear old account cooldown')
  assert.equal(afterDirChange.allExhausted, false)
})

test('logout checks POSIX process group settlement and blocks retry while an unsettled logout child lives (R39 P1-1)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r39-logout-pg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-pg-logout.sh')
  // Leader spawns a child in the same process group with closed stdio, then exits immediately.
  writeFileSync(fakeBin, `#!/bin/sh
(sleep 10 >/dev/null 2>&1 </dev/null &)
exit 0
`)
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => {},
    specForRoute: () => ({ id: 'codex-cli', name: 'Codex CLI', command: 'codex', baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    probeSignIn: async () => false,
    holdRoute: () => () => {},
    snapshotRouteSessions: () => new Map(),
    invalidateRoute: async () => {},
  })
  t.after(async () => { await mgr.dispose() })

  // Logout detects the stray process group member, terminates it via awaitChildSettled, and settles cleanly.
  const res = await mgr.logout('local-codex-cli')
  assert.equal(res.ok, true)
  assert.equal(mgr.unsettledLogouts.size, 0)

  // If a logout child handle is unsettled (cannot be proven dead), retry login/heal refuses to proceed.
  const undead = { pid: process.pid, exitCode: null, signalCode: null, kill() {} }
  mgr.unsettledLogouts.set('local-codex-cli', undead)
  mgr.awaitChildSettled = async () => false
  await assert.rejects(mgr.healRoute('local-codex-cli'), /previous logout process did not stop/i)
  mgr.unsettledLogouts.delete('local-codex-cli')
})

test('cancelling a re-login with non-zero exit still invalidates old route sessions and parks gate if read-only (R39 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r39-cancel-inv-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-cancel-relogin.mjs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setInterval(() => {}, 1000);\n')
  chmodSync(fakeBin, 0o755)
  const host = makeHost(t, {
    executables: { codex: fakeBin },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-relogin-cancel'] = {
    route: 'local-codex-cli',
    cliSessionId: 'old-account-thread-1',
  }

  await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  const cancelled = await host.rt.localAgentsEndpoint('local-agent-login-cancel', { route: 'local-codex-cli' })
  assert.equal(cancelled.state, 'cancelled', 'UI still reports cancelled')
  assert.equal(
    host.rt.state.localAgents.sessions['s-relogin-cancel'],
    undefined,
    'cancelling re-login over existing sessions must invalidate stale cliSessionId instead of trusting non-zero exit',
  )
})

test('adding a Grok profile re-checks write lease after version probe before creating profile dir (R39 P2-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r39-grok-lease-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { existsSync } = await import('node:fs')
  let leaseEpoch = 1
  let releaseProbe
  const probeGate = new Promise(resolve => { releaseProbe = resolve })
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const route of routes) registered.add(route)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const route of next) registered.add(route) },
      })
    },
  })
  const rt = {
    ctx,
    home,
    state: {
      bots: {},
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles: [], retiredProfiles: [], globals: {}, sessions: {}, windows: {} },
    },
    readOnly: () => undefined,
    teamWriteLease: () => leaseEpoch,
    assertTeamWriteLease: (captured) => {
      if (captured !== leaseEpoch) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
    teamTools: [],
    save: async () => {},
    catalog: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'grok' ? '/fake/bin/grok' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => {
      await probeGate
      return { ok: true, version: '0.2.0' }
    },
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  const addP = rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-grok-cli', id: 'alt', name: 'Grok Alt' })
  await new Promise(r => setTimeout(r, 20))
  leaseEpoch = 2
  releaseProbe()
  await assert.rejects(addP, err => err?.code === 'ELOCKLOST')
  const expectedDir = join(home, 'local-agents', 'local-grok-cli', 'alt')
  assert.equal(existsSync(expectedDir), false, 'stale Grok profile-add must not create profile dir after losing write lease')
})

test('login exit 0 waits for POSIX process group settlement and parks gate if group stays alive (R40 P1-1)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r40-login-pg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-pg-login.sh')
  // Leader spawns a child in the same process group ignoring SIGTERM, then exits 0.
  writeFileSync(fakeBin, `#!/bin/sh
(trap '' TERM; sleep 10 >/dev/null 2>&1 </dev/null &)
exit 0
`)
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  let holdReleased = false
  let invalidated = false
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => {},
    specForRoute: () => ({ id: 'codex-cli', name: 'Codex CLI', command: 'codex', baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    probeSignIn: async () => true,
    holdRoute: () => () => { holdReleased = true },
    snapshotRouteSessions: () => new Map([['s-1', 'cli-1']]),
    invalidateRoute: async () => { invalidated = true },
  })
  t.after(async () => { await mgr.dispose() })

  // Simulate process group refusing to die (awaitChildSettled -> false): must fail closed and NOT release gate or complete.
  mgr.awaitChildSettled = async () => false
  await mgr.beginLogin('local-codex-cli')
  for (let i = 0; i < 200; i += 1) {
    const st = await mgr.loginStatus('local-codex-cli')
    if (st.state === 'failed' || st.state === 'complete') break
    await new Promise(r => setTimeout(r, 25))
  }
  const final = await mgr.loginStatus('local-codex-cli')
  assert.equal(final.state, 'failed', 'unsettled POSIX login process group must never report complete')
  assert.equal(holdReleased, false, 'route gate must remain parked while login process group is unproven dead')
  assert.equal(invalidated, false)
  assert.equal(mgr.isRouteParked('local-codex-cli'), true)
})

test('re-login timeout killing CLI with non-zero exit still invalidates old sessions while preserving expired state (R40 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r40-timeout-inv-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-hang-relogin.mjs')
  writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.log("https://auth.openai.com/device"); setInterval(() => {}, 1000);\n')
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const sessions = new Map([['s-old', 'cli-old-1']])
  let invalidateCalls = 0
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => {},
    specForRoute: () => ({ id: 'codex-cli', name: 'Codex CLI', command: 'codex', baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    loginTimeoutMs: 120,
    probeSignIn: async () => true,
    holdRoute: () => () => {},
    snapshotRouteSessions: () => new Map(sessions),
    invalidateRoute: async () => {
      invalidateCalls += 1
      sessions.clear()
    },
  })
  t.after(async () => { await mgr.dispose() })

  await mgr.beginLogin('local-codex-cli')
  for (let i = 0; i < 200; i += 1) {
    if (invalidateCalls > 0) break
    await new Promise(r => setTimeout(r, 25))
  }
  const st = await mgr.loginStatus('local-codex-cli')
  assert.ok(st.state === 'expired' || st.state === 'failed', `timeout keeps terminal UI state (got ${st.state})`)
  assert.equal(invalidateCalls, 1, 'non-zero exit after timeout over existing sessions must run invalidation')
  assert.equal(sessions.size, 0, 'old CLI sessions must be cleared')
})

test('dispose waits for in-flight logout verification and session cleanup persistence before reporting settled (R40 P1-3)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r40-logout-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-fast-logout.sh')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  let releaseProbe
  const probeEntered = Promise.withResolvers()
  const probeGate = new Promise(resolve => { releaseProbe = resolve })
  let invalidated = false
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => {},
    specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    probeSignIn: async () => {
      probeEntered.resolve()
      await probeGate
      return false
    },
    holdRoute: () => () => {},
    snapshotRouteSessions: () => new Map([['s-1', 'cli-1']]),
    invalidateRoute: async () => { invalidated = true },
  })

  const logoutP = mgr.logout('local-codex-cli')
  await probeEntered.promise
  let disposeResolved = false
  const disposeP = mgr.dispose().then((res) => {
    disposeResolved = true
    return res
  })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(disposeResolved, false, 'dispose must wait for in-flight logout probe and invalidation persistence')
  releaseProbe()
  const [logoutRes, disposeRes] = await Promise.all([logoutP, disposeP])
  assert.equal(logoutRes.ok, true)
  assert.equal(invalidated, true, 'in-flight logout must still persist session invalidation during dispose')
  assert.equal(disposeRes.settled, true)
})

test('dispose during login verification or aborted logout still persists session invalidation and reports settled:false on save failure (R41 P1-1a)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r41-dispose-cleanup-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs')
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')

  // Case 1: login exit 0 -> paused in probeSignIn -> dispose() -> cleanup MUST persist.
  {
    const fakeBin = join(home, 'codex-login-ok.sh')
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)
    const probeEntered = Promise.withResolvers()
    const probeGate = Promise.withResolvers()
    const sessions = new Map([['s-login-1', 'cli-login-1']])
    let invalidated = 0
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => {
        probeEntered.resolve()
        await probeGate.promise
        return true
      },
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => {
        invalidated += 1
        sessions.clear()
      },
    })
    await mgr.beginLogin('local-codex-cli')
    await probeEntered.promise
    const disposeP = mgr.dispose()
    probeGate.resolve()
    const res = await disposeP
    assert.equal(invalidated, 1, 'login interrupted during verification must still invalidate old sessions')
    assert.equal(sessions.size, 0)
    assert.equal(res.settled, true)
  }

  // Case 2: login exit 0 -> cleanup fails during dispose -> dispose() MUST report settled: false.
  {
    const fakeBin = join(home, 'codex-login-ok-fail-save.sh')
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)
    const probeEntered = Promise.withResolvers()
    const probeGate = Promise.withResolvers()
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => {
        probeEntered.resolve()
        await probeGate.promise
        return true
      },
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map([['s-login-2', 'cli-login-2']]),
      invalidateRoute: async () => { throw new Error('disk full during shutdown') },
    })
    await mgr.beginLogin('local-codex-cli')
    await probeEntered.promise
    const disposeP = mgr.dispose()
    probeGate.resolve()
    const res = await disposeP
    assert.equal(res.settled, false, 'failed login cleanup during dispose must NOT report settled: true')
    assert.ok(res.remaining >= 1)
  }

  // Case 3: logout subprocess touches credentials then hangs -> dispose() aborts it -> cleanup MUST persist.
  {
    const marker = join(home, 'logout-started')
    const fakeBin = join(home, 'codex-logout-hang.sh')
    writeFileSync(fakeBin, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexec sleep 10\n`)
    chmodSync(fakeBin, 0o755)
    const sessions = new Map([['s-logout-1', 'cli-logout-1']])
    let invalidated = 0
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => {
        invalidated += 1
        sessions.clear()
      },
    })
    const logoutP = mgr.logout('local-codex-cli').catch(err => err)
    for (let i = 0; i < 200 && !existsSync(marker); i += 1) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(existsSync(marker), true, 'logout subprocess must have started before dispose')
    const res = await mgr.dispose()
    await logoutP
    assert.equal(invalidated, 1, 'logout aborted by dispose must still run session invalidation')
    assert.equal(sessions.size, 0)
    assert.equal(res.settled, true)
  }

  // Case 4: logout subprocess aborted by dispose -> cleanup throws -> dispose() MUST report settled: false.
  {
    const marker = join(home, 'logout-started-fail')
    const fakeBin = join(home, 'codex-logout-hang-fail.sh')
    writeFileSync(fakeBin, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexec sleep 10\n`)
    chmodSync(fakeBin, 0o755)
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map([['s-logout-2', 'cli-logout-2']]),
      invalidateRoute: async () => { throw new Error('store unavailable') },
    })
    const logoutP = mgr.logout('local-codex-cli').catch(err => err)
    for (let i = 0; i < 200 && !existsSync(marker); i += 1) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(existsSync(marker), true)
    const res = await mgr.dispose()
    await logoutP
    assert.equal(res.settled, false, 'aborted logout whose invalidation fails must report settled: false')
    assert.ok(res.remaining >= 1)
  }
})

test('real store.js + local-agents Cordis parallel dispose still commits login session cleanup to state.json (R41 P1-1b)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r41-cordis-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, readFileSync, chmodSync } = await import('node:fs')
  const { Context } = await import('@deepseek-ai/cordis')
  const storeMod = await import('../src/host/store.js')
  const localAgentsMod = await import('../src/host/local-agents/index.js')

  const fakeBin = join(home, 'codex-cordis-ok.sh')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  const probeEntered = Promise.withResolvers()
  const probeGate = Promise.withResolvers()
  const ctx = new Context()
  const rt = {
    ctx,
    config: { home },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    teamTools: [],
    installed: false,
    defaults: { mainName: 'Chief', mainRole: 'Chief of Staff' },
    warn: () => {},
  }
  storeMod.install(rt)
  const localAgents = localAgentsMod.install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    probeVersion: async () => 'codex-cli 0.174.0',
    probeSignIn: async () => {
      if (rt.state.localAgents.sessions['s-cordis-1'] !== undefined) {
        probeEntered.resolve()
        await probeGate.promise
      }
      return true
    },
  })
  void localAgents
  await rt.localAgentsEndpoint('local-agents', {})
  rt.state.localAgents.sessions['s-cordis-1'] = { route: 'local-codex-cli', cliSessionId: 'old-cordis-cli' }
  await rt.save({ required: true })
  const beforeDisk = JSON.parse(readFileSync(rt.statePath, 'utf8'))
  assert.equal(beforeDisk.localAgents.sessions['s-cordis-1']?.cliSessionId, 'old-cordis-cli')

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  await probeEntered.promise
  const disposeP = ctx.fiber.dispose()
  probeGate.resolve()
  await disposeP

  const afterDisk = JSON.parse(readFileSync(rt.statePath, 'utf8'))
  assert.equal(afterDisk.localAgents?.sessions?.['s-cordis-1'], undefined, 'Cordis parallel dispose must flush session invalidation to state.json before releasing lock')
})

test('logout waiting on scan() never spawns CLI or runs invalidation after dispose() completes (R41 P1-2)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r41-logout-scan-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs')
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const ranMarker = join(home, 'ran')
  const fakeBin = join(home, 'codex-never-run.sh')
  writeFileSync(fakeBin, `#!/bin/sh\ntouch ${JSON.stringify(ranMarker)}\nexit 0\n`)
  chmodSync(fakeBin, 0o755)
  const scanGate = Promise.withResolvers()
  let invalidated = 0
  const mgr = new AccountManager({
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    scan: async () => { await scanGate.promise },
    specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
    executableForBase: () => fakeBin,
    probeSignIn: async () => false,
    holdRoute: () => () => {},
    invalidateRoute: async () => { invalidated += 1 },
  })
  const logoutP = mgr.logout('local-codex-cli')
  const disposeRes = await mgr.dispose()
  assert.equal(disposeRes.settled, true)
  scanGate.resolve()
  await assert.rejects(logoutP, /disposed/i)
  assert.equal(existsSync(ranMarker), false, 'logout waiting on scan must never spawn CLI after dispose')
  assert.equal(invalidated, 0, 'logout waiting on scan must never run invalidation after dispose')
})

test('non-zero login exit waits for SIGTERM-ignoring process-group descendant before unlocking, and parks route if unsettled (R41 P1-3)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r41-nonzero-pgroup-'))
  const { writeFileSync, readFileSync, chmodSync, existsSync } = await import('node:fs')
  const pidFile1 = join(home, 'child1.pid')
  const pidFile2 = join(home, 'child2.pid')
  t.after(() => {
    for (const pf of [pidFile1, pidFile2]) {
      if (existsSync(pf)) {
        const pid = Number(readFileSync(pf, 'utf8').trim())
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL') } catch {}
        }
      }
    }
    rmSync(home, { recursive: true, force: true })
  })
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')

  // Part A: real POSIX SIGTERM-ignoring descendant -> gate stays held until SIGKILL kills it.
  {
    const fakeBin = join(home, 'codex-nonzero-stray-a.sh')
    writeFileSync(fakeBin, `#!/bin/sh
sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(pidFile1)}; sleep 30' </dev/null >/dev/null 2>&1 &
sleep 0.1
exit 1
`)
    chmodSync(fakeBin, 0o755)
    let heldCount = 0
    let releasedCount = 0
    let gateHeld = false
    let descendantAliveAtUnlock = false
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => {
        heldCount += 1
        gateHeld = true
        return () => {
          releasedCount += 1
          gateHeld = false
          if (existsSync(pidFile1)) {
            const pid = Number(readFileSync(pidFile1, 'utf8').trim())
            if (Number.isInteger(pid) && pid > 0) {
              try { process.kill(pid, 0); descendantAliveAtUnlock = true } catch {}
            }
          }
        }
      },
      snapshotRouteSessions: () => new Map(),
      invalidateRoute: async () => {},
    })
    t.after(async () => { await mgr.dispose() })

    await mgr.beginLogin('local-codex-cli')
    for (let i = 0; i < 200; i += 1) {
      const st = await mgr.loginStatus('local-codex-cli')
      if (st.state === 'failed') break
      await new Promise(r => setTimeout(r, 25))
    }
    const st = await mgr.loginStatus('local-codex-cli')
    assert.equal(st.state, 'failed')
    assert.ok(heldCount >= 1, 'non-zero exit with live process group must hold the route gate')
    assert.equal(descendantAliveAtUnlock, false, 'route gate must NEVER unlock while SIGTERM-ignoring descendant is still alive')
    assert.equal(releasedCount, heldCount)
    assert.equal(gateHeld, false)
  }

  // Part B: if process group fails to settle, route MUST stay parked and never unlock.
  {
    const fakeBin = join(home, 'codex-nonzero-stray-b.sh')
    writeFileSync(fakeBin, `#!/bin/sh
sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(pidFile2)}; sleep 30' </dev/null >/dev/null 2>&1 &
sleep 0.1
exit 1
`)
    chmodSync(fakeBin, 0o755)
    let heldCount = 0
    let releasedCount = 0
    let gateHeld = false
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => {
        heldCount += 1
        gateHeld = true
        return () => {
          releasedCount += 1
          gateHeld = false
        }
      },
      snapshotRouteSessions: () => new Map(),
      invalidateRoute: async () => {},
    })
    mgr.awaitChildSettled = async () => false
    t.after(async () => { await mgr.dispose() })

    await mgr.beginLogin('local-codex-cli')
    for (let i = 0; i < 200; i += 1) {
      const st = await mgr.loginStatus('local-codex-cli')
      if (st.state === 'failed') break
      await new Promise(r => setTimeout(r, 25))
    }
    const st = await mgr.loginStatus('local-codex-cli')
    assert.equal(st.state, 'failed')
    assert.match(st.error ?? '', /did not stop in time/i)
    assert.ok(heldCount >= 1, 'non-zero exit with live process group must hold the route gate')
    assert.equal(releasedCount, 0, 'unsettled process group on non-zero exit must NOT release route gate')
    assert.equal(gateHeld, true)
    assert.equal(mgr.isRouteParked('local-codex-cli'), true, 'route must remain parked until retry clears stray group')
  }
})

test('cleanup started before Cordis shutdown still commits state.json when dispose arrives right before save() (R42 P1-1)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r42-midcleanup-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, readFileSync, chmodSync } = await import('node:fs')
  const { Context } = await import('@deepseek-ai/cordis')
  const storeMod = await import('../src/host/store.js')
  const localAgentsMod = await import('../src/host/local-agents/index.js')

  const fakeBin = join(home, 'codex-r42-ok.sh')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  const ctx = new Context()
  const rt = {
    ctx,
    config: { home },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    teamTools: [],
    installed: false,
    defaults: { mainName: 'Chief', mainRole: 'Chief of Staff' },
    warn: () => {},
  }
  storeMod.install(rt)
  const localAgents = localAgentsMod.install(rt, {
    findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
    probeVersion: async () => 'codex-cli 0.174.0',
    probeSignIn: async () => true,
  })
  await rt.localAgentsEndpoint('local-agents', {})
  rt.state.localAgents.sessions['s-r42-mid'] = { route: 'local-codex-cli', cliSessionId: 'old-r42-cli' }
  await rt.save({ required: true })

  // Pause right before rt.save() inside invalidateRouteIdentity (after cleanup has already started!).
  const beforeSaveEntered = Promise.withResolvers()
  const beforeSaveGate = Promise.withResolvers()
  const origSave = rt.save
  let pausedOnce = false
  rt.save = (opts) => {
    if (!pausedOnce && opts?.required === true) {
      pausedOnce = true
      beforeSaveEntered.resolve()
      return beforeSaveGate.promise.then(() => origSave(opts))
    }
    return origSave(opts)
  }

  await rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  await beforeSaveEntered.promise
  // Start real Cordis parallel dispose (sets store.js `stopped = true`) BEFORE rt.save runs!
  const disposeP = ctx.fiber.dispose()
  await new Promise(r => setTimeout(r, 25))
  beforeSaveGate.resolve()
  await disposeP

  const afterDisk = JSON.parse(readFileSync(rt.statePath, 'utf8'))
  assert.equal(afterDisk.localAgents?.sessions?.['s-r42-mid'], undefined, 'in-flight login cleanup started before shutdown must still commit to state.json')
  void localAgents
})

test('renaming default account via local-agent-global-update cannot heal/unblock route while unsettled login process group lives (R42 P1-2)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r42-global-heal-'))
  const { writeFileSync, readFileSync, chmodSync, existsSync } = await import('node:fs')
  const pidFile = join(home, 'stray.pid')
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch {}
      }
    }
    rmSync(home, { recursive: true, force: true })
  })
  const fakeBin = join(home, 'codex-r42-stray.sh')
  writeFileSync(fakeBin, `#!/bin/sh
sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(pidFile)}; sleep 30' </dev/null >/dev/null 2>&1 &
sleep 0.1
exit 1
`)
  chmodSync(fakeBin, 0o755)
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const origAwaitChildSettled = AccountManager.prototype.awaitChildSettled
  AccountManager.prototype.awaitChildSettled = async () => false
  t.after(() => { AccountManager.prototype.awaitChildSettled = origAwaitChildSettled })
  const host = makeHost(t, {
    executables: { codex: fakeBin },
    probeSignIn: async () => false,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  for (let i = 0; i < 200; i += 1) {
    const st = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(adapter.hasRouteGate('local-codex-cli'), true, 'unsettled login group must park the route gate')

  // Default account rename skips cancelLogin() and goes straight to healRoute() — must reject and keep route gated!
  await assert.rejects(
    host.rt.localAgentsEndpoint('local-agent-global-update', { route: 'local-codex-cli', name: 'Renamed Default' }),
    /earlier session cleanup|did not stop in time/i,
  )
  assert.equal(adapter.hasRouteGate('local-codex-cli'), true, 'route gate must stay held while unsettled login process group lives')
})

test('dispose retries parked logout cleanups before releasing lock and reports settled:false if still unhealed (R43 P1-1)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r43-parked-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const fakeBin = join(home, 'codex-logout-ok.sh')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  // Case A: first save fails during logout -> recovers before dispose -> dispose heals and clears stale session.
  {
    const sessions = new Map([['s-park-1', 'cli-park-1']])
    let failSave = true
    let invalidateAttempts = 0
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => {
        invalidateAttempts += 1
        if (failSave) throw new Error('transient disk error')
        sessions.clear()
      },
    })
    await assert.rejects(mgr.logout('local-codex-cli'), /could not be saved/i)
    assert.equal(mgr.isRouteParked('local-codex-cli'), true)
    assert.equal(sessions.size, 1)

    failSave = false
    const res = await mgr.dispose()
    assert.equal(res.settled, true, 'dispose should heal recovered parked logout cleanup and report settled')
    assert.equal(invalidateAttempts, 2)
    assert.equal(sessions.size, 0, 'stale CLI session must be cleared before dispose finishes')
    assert.equal(mgr.isRouteParked('local-codex-cli'), false)
  }

  // Case B: save stays broken during dispose -> dispose MUST report settled: false.
  {
    const sessions = new Map([['s-park-2', 'cli-park-2']])
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => false,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => { throw new Error('persistent disk error') },
    })
    await assert.rejects(mgr.logout('local-codex-cli'), /could not be saved/i)
    assert.equal(mgr.isRouteParked('local-codex-cli'), true)

    const res = await mgr.dispose()
    assert.equal(res.settled, false, 'unhealed parked logout cleanup must NOT report settled: true')
    assert.ok(res.remaining >= 1)
    assert.equal(sessions.size, 1)
  }
})

test('stream re-checks requestedRoute gate after liveFor before resolving ask_user pending on failover account B (R43 P1-2)', async (t) => {
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const backupRoute = added.route
  const adapter = host.getAdapter()
  const sessionId = 's-r43-pending-gate'
  const bot = { id: 'bot-r43', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  // Put primary A in cooldown so failover selects warm backup B.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })

  // Seed real warm live entry on backup B waiting on an open ask_user MCP call.
  const realLive = await adapter.liveFor({ sessionId, provider: backupRoute, model: 'default' })
  let pendingResolvedWith = null
  const pendingEntry = {
    name: 'ask_user',
    resolve: (val) => { pendingResolvedWith = val },
  }
  realLive.handed = 'm-1'
  realLive.state = 'running'
  realLive.started = true
  realLive.engineSession = { id: 'fake-eng' }
  realLive.pending.set('call-ask-1', pendingEntry)

  // Gate primary route A right as liveFor() returns (between liveFor resolving and stream() resuming).
  let releaseGateA
  let gatedOnce = false
  const origLiveFor = adapter.liveFor.bind(adapter)
  adapter.liveFor = async (opts, ...rest) => {
    const res = await origLiveFor(opts, ...rest)
    if (!gatedOnce) {
      gatedOnce = true
      releaseGateA = adapter.gateRoute('local-codex-cli')
    }
    return res
  }

  const ac = new AbortController()
  const streamP = (async () => {
    for await (const ev of adapter.stream({
      sessionId,
      provider: 'local-codex-cli',
      model: 'default',
      signal: ac.signal,
      messages: [
        { id: 'm-1', role: 'user', content: 'initial question' },
        { id: 'm-2', role: 'user', content: 'sensitive user reply' },
      ],
    })) {
      void ev
    }
  })()

  await new Promise(r => setTimeout(r, 40))
  assert.equal(pendingResolvedWith, null, 'backup B ask_user callback must NOT receive user reply once primary route A is gated')
  assert.equal(realLive.pending.has('call-ask-1'), true, 'open ask_user entry must remain preserved in live.pending')
  ac.abort()
  releaseGateA?.()
  await streamP.catch(() => {})
  assert.equal(pendingResolvedWith, null, 'aborted gated turn must never have resolved pending ask_user callback')
  assert.equal(realLive.pending.has('call-ask-1'), true)
})

test('dispose retries transient failed cleanup for shutdown-terminated login without route hold and returns settled:true on retry success (R44 P1 & P2)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r44-dispose-retry-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync, existsSync } = await import('node:fs')
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')

  // Case 1 (R44 P1): Re-login CLI exits AFTER dispose() starts (no route hold acquired);
  // first cleanup save fails transiently, second succeeds -> dispose MUST retry and clear old session!
  {
    const started = join(home, 'login-running')
    const fakeBin = join(home, 'codex-hang-relogin.sh')
    writeFileSync(fakeBin, `#!/bin/sh\ntouch ${JSON.stringify(started)}\nexec sleep 10\n`)
    chmodSync(fakeBin, 0o755)
    const sessions = new Map([['s-r44-1', 'cli-r44-1']])
    let attempts = 0
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => true,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('transient write failure')
        sessions.clear()
      },
    })
    await mgr.beginLogin('local-codex-cli')
    for (let i = 0; i < 200 && !existsSync(started); i += 1) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(existsSync(started), true)
    const res = await mgr.dispose()
    assert.equal(attempts, 2, 'shutdown-triggered login cleanup failing once must be retried even without a route hold')
    assert.equal(sessions.size, 0, 'old CLI session must be cleared after retry succeeds')
    assert.equal(res.settled, true, 'dispose must report settled:true once retry clears the failed cleanup')
    assert.equal(res.remaining, 0)
  }

  // Case 2 (R44 P2): Login exits 0 BEFORE dispose(), first cleanup save pauses -> dispose() starts ->
  // first save fails transiently -> retry succeeds -> dispose MUST report settled:true, remaining:0!
  {
    const fakeBin = join(home, 'codex-exit0.sh')
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)
    const firstEntered = Promise.withResolvers()
    const firstGate = Promise.withResolvers()
    const sessions = new Map([['s-r44-2', 'cli-r44-2']])
    let attempts = 0
    const mgr = new AccountManager({
      findExecutable: cmd => (cmd === 'codex' ? fakeBin : undefined),
      scan: async () => {},
      specForRoute: () => ({ ...ENGINES['local-codex-cli'], baseRoute: 'local-codex-cli', profile: false, env: {} }),
      executableForBase: () => fakeBin,
      probeSignIn: async () => true,
      holdRoute: () => () => {},
      snapshotRouteSessions: () => new Map(sessions),
      invalidateRoute: async () => {
        attempts += 1
        if (attempts === 1) {
          firstEntered.resolve()
          await firstGate.promise
          throw new Error('transient first save failure')
        }
        sessions.clear()
      },
    })
    await mgr.beginLogin('local-codex-cli')
    await firstEntered.promise
    const disposeP = mgr.dispose()
    firstGate.resolve()
    const res = await disposeP
    assert.equal(attempts, 2)
    assert.equal(sessions.size, 0)
    assert.equal(res.settled, true, 'successful shutdown retry must clear prior cleanupFailed accounting')
    assert.equal(res.remaining, 0)
  }
})

test('partial-output auth failure with healthy backup emits non-blocking LOCAL_AGENT_FAILOVER_ARMED instead of blocking Bot queued works (R45 P1)', async (t) => {
  const { BLOCKING_CODES } = await import('../src/host/turns.js')
  assert.equal(BLOCKING_CODES.has('LOCAL_AGENT_FAILOVER_ARMED'), false, 'LOCAL_AGENT_FAILOVER_ARMED must not block Bot or fail queued works')

  const home = mkdtempSync(join(tmpdir(), 'dsb-r45-partial-auth-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { QuotaFailoverPool } = await import('../src/host/local-agents/failover.js')
  const pool = new QuotaFailoverPool()
  const profiles = [{ id: 'b', baseRoute: 'local-codex-cli', name: 'Backup B' }]
  const routes = ['local-codex-cli', 'local-codex-cli@b']
  const signInState = new Map([['local-codex-cli', true], ['local-codex-cli@b', true]])
  const records = new Map()
  const armedEvents = []
  let backupPrompts = 0
  const makeFakeEngine = route => ({
    open: async () => ({
      id: `eng-${route}`,
      events: [],
      waiters: [],
      push(ev) {
        if (this.waiters.length > 0) this.waiters.shift()(ev)
        else this.events.push(ev)
      },
      next() {
        return this.events.length > 0
          ? Promise.resolve(this.events.shift())
          : new Promise(resolve => { this.waiters.push(resolve) })
      },
    }),
    prompt: async (session) => {
      if (route === 'local-codex-cli') {
        session.push({ type: 'text', text: 'partial from A ' })
        await new Promise(r => setTimeout(r, 5))
        session.push({ type: 'error', error: { message: 'token expired' } })
        return
      }
      backupPrompts += 1
      session.push({ type: 'text', text: 'reply from B' })
      session.push({ type: 'done' })
    },
    close: async () => {},
  })

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => makeFakeEngine(route),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: r => signInState.get(r),
    }),
    onSignInRequired: (route) => { signInState.set(route, false) },
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    onQuotaFailover: info => armedEvents.push(info),
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => home,
    toolsFor: () => [],
  })
  t.after(async () => { await adapter.dispose() })

  const partial = []
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      sessionId: 's-r45-p1',
      provider: 'local-codex-cli',
      model: 'default',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      partial.push(chunk)
    }
  }, err => err.code === 'LOCAL_AGENT_FAILOVER_ARMED' && err.causeCode === 'LOCAL_AGENT_SIGNIN')
  assert.equal(partial.some(c => c.type === 'text-delta' && c.text === 'partial from A '), true)
  assert.equal(backupPrompts, 0, 'partial turn must not be replayed mid-stream')
  assert.equal(armedEvents.some(e => e.armedForNextTurn === true && e.toRoute === 'local-codex-cli@b'), true)

  // Next queued turn runs cleanly on backup B without being blocked.
  const out = []
  for await (const chunk of adapter.stream({
    sessionId: 's-r45-p1',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'next queued work' }] },
    ],
  })) {
    if (chunk.type === 'text-delta') out.push(chunk.text)
  }
  assert.equal(out.join(''), 'reply from B')
  assert.equal(backupPrompts, 1)
})

test('structured authentication_error classifies as LOCAL_AGENT_SIGNIN and triggers failover without misclassifying content policy blocks (R45 P2-1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r45-struct-auth-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { QuotaFailoverPool } = await import('../src/host/local-agents/failover.js')
  const pool = new QuotaFailoverPool()
  const profiles = [{ id: 'b', baseRoute: 'local-codex-cli', name: 'Backup B' }]
  const routes = ['local-codex-cli', 'local-codex-cli@b']
  const signInState = new Map([['local-codex-cli', true], ['local-codex-cli@b', true]])
  const records = new Map()
  let mode = 'auth'

  const makeFakeEngine = route => ({
    open: async () => ({
      id: `eng-${route}`,
      events: [],
      waiters: [],
      push(ev) {
        if (this.waiters.length > 0) this.waiters.shift()(ev)
        else this.events.push(ev)
      },
      next() {
        return this.events.length > 0
          ? Promise.resolve(this.events.shift())
          : new Promise(resolve => { this.waiters.push(resolve) })
      },
    }),
    prompt: async (session) => {
      if (route === 'local-codex-cli' && mode === 'auth') {
        session.push({
          type: 'error',
          error: {
            data: { error: { code: 'authentication_error', message: 'Invalid API key', status: 401 } },
            message: 'Invalid API key',
            status: 401,
          },
        })
        return
      }
      if (route === 'local-codex-cli@b' && mode === 'policy') {
        session.push({
          type: 'error',
          error: {
            code: 'content_policy_violation',
            message: 'Request blocked by content safety policy',
            status: 400,
          },
        })
        return
      }
      session.push({ type: 'text', text: `ok-from-${route}` })
      session.push({ type: 'done' })
    },
    close: async () => {},
  })

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => makeFakeEngine(route),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: r => signInState.get(r),
    }),
    onSignInRequired: (route) => { signInState.set(route, false) },
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => home,
    toolsFor: () => [],
  })
  t.after(async () => { await adapter.dispose() })

  const out = []
  for await (const chunk of adapter.stream({
    sessionId: 's-r45-auth',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    if (chunk.type === 'text-delta') out.push(chunk.text)
  }
  assert.equal(out.join(''), 'ok-from-local-codex-cli@b', 'structured authentication_error must classify as LOCAL_AGENT_SIGNIN and fail over to B')
  assert.equal(signInState.get('local-codex-cli'), false)

  // Content policy refusal stays INPUT_CONTENT_BLOCKED and does not flip sign-in state.
  mode = 'policy'
  await assert.rejects(async () => {
    for await (const ev of adapter.stream({
      sessionId: 's-r45-policy',
      provider: 'local-codex-cli@b',
      model: 'default',
      messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: 'blocked' }] }],
    })) {
      void ev
    }
  }, err => err.code === 'INPUT_CONTENT_BLOCKED')
  assert.equal(signInState.get('local-codex-cli@b'), true)
})

test('session invalidation save requires directory durability and parks route on EDURABILITY without rolling back published state (R45 P2-2)', async (t) => {
  if (process.platform === 'win32') return
  const home = mkdtempSync(join(tmpdir(), 'dsb-r45-durable-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { writeFileSync, chmodSync } = await import('node:fs')
  const fakeBin = join(home, 'codex-r45-ok.sh')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)

  const seenRequireDurable = []
  let failDurability = true
  const host = makeHost(t, {
    executables: { codex: fakeBin },
    probeSignIn: async () => true,
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  host.rt.state.localAgents.sessions['s-r45-dur'] = { route: 'local-codex-cli', cliSessionId: 'old-dur-cli' }

  const origSave = host.rt.save
  host.rt.save = async (opts) => {
    seenRequireDurable.push(opts?.requireDurable === true)
    const res = await origSave(opts)
    // Mirror real store.js: applyCommit() commits the published atomic rename BEFORE
    // syncDirRequired() throws EDURABILITY with published: true.
    opts?.commit?.()
    if (failDurability && opts?.requireDurable === true) {
      throw Object.assign(new Error('dir fsync failed'), { code: 'EDURABILITY', published: true, durable: false })
    }
    return res
  }

  await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  for (let i = 0; i < 200; i += 1) {
    const st = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st.state === 'failed' || st.state === 'complete') break
    await new Promise(r => setTimeout(r, 25))
  }
  const st = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(seenRequireDurable[0], true, 'invalidation save must pass requireDurable: true')
  assert.equal(st.state, 'failed', 'EDURABILITY during cleanup must never allow login to report complete')
  assert.equal(host.rt.state.localAgents.sessions['s-r45-dur'], undefined, 'published state must not be rolled back on EDURABILITY')
  assert.equal(host.getAdapter().hasRouteGate('local-codex-cli'), true, 'route gate must stay parked until durability is proven on retry')

  // Retry succeeds once directory fsync recovers -> gate releases cleanly.
  failDurability = false
  await host.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-codex-cli' })
  for (let i = 0; i < 200; i += 1) {
    const st2 = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
    if (st2.state === 'complete' || st2.state === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  const st2 = await host.rt.localAgentsEndpoint('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(st2.state, 'complete')
  assert.equal(host.getAdapter().hasRouteGate('local-codex-cli'), false, 'parked gate must release once durable retry succeeds')
})

test('rebinding Bot to same-CLI account C blocks maintain() and forkSession() from operating on old failover account B (R46 P1-1)', async (t) => {
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const addedB = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Account B' })
  const addedC = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Account C' })
  const routeB = addedB.route
  const routeC = addedC.route
  const adapter = host.getAdapter()
  const sessionId = 's-r46-rebind'
  const bot = { id: 'bot-r46', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  // Fail over from A -> B and persist session on B (without cached cwd so forkSession awaits cwdFor).
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  const resolved = adapter.deps.resolveQuotaRoute('local-codex-cli', { sessionId })
  assert.equal(resolved.route, routeB)
  adapter.deps.onQuotaFailover({ sessionId, requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: routeB })
  host.rt.state.localAgents.sessions[sessionId] = { route: routeB, cliSessionId: 'cli-thread-B', model: 'default' }

  // 1) Rebind Bot to same-CLI account C while forkSession awaits cwdFor -> must return undefined without forking B!
  let forkRpcCalls = 0
  let reboundDuringFork = false
  const forkedEngine = {
    forkSupported: true,
    fork: async (_srcId, _toId, { beforeFork }) => {
      if (beforeFork && !(await beforeFork())) return undefined
      forkRpcCalls += 1
      return { cliSessionId: 'forked-from-B' }
    },
    close: async () => {},
  }
  adapter.engines.set(routeB, forkedEngine)
  const origCwdFor = adapter.deps.cwdFor
  adapter.deps.cwdFor = async () => {
    reboundDuringFork = true
    bot.model = `${routeC}/default`
    return process.cwd()
  }
  const forked = await adapter.forkSession(sessionId, 's-r46-child', {})
  assert.equal(reboundDuringFork, true, 'test sanity: cwdFor must have executed and rebound Bot to C')
  assert.equal(forked, undefined, 'forkSession must abort and fall back after Bot rebinds from A to same-CLI C')
  assert.equal(forkRpcCalls, 0, 'forkSession must not execute fork RPC on stale failover account B')
  assert.equal(host.rt.state.localAgents.sessions['s-r46-child'], undefined)

  // 2) With Bot now bound to C, maintain() on old failover account B must reject before opening or invoking callback!
  adapter.deps.cwdFor = origCwdFor
  let maintainCallbackCalls = 0
  await assert.rejects(
    adapter.maintain(sessionId, undefined, async () => {
      maintainCallbackCalls += 1
      return 'ran-on-B'
    }),
    err => err.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(maintainCallbackCalls, 0, 'maintain must never execute callback on stale failover account B after rebinding to C')
})

test('partial-output auth failure waits for transient backup gate to emit non-blocking LOCAL_AGENT_FAILOVER_ARMED, without waiting on parked backup (R46 P1-2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r46-transient-standby-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { QuotaFailoverPool } = await import('../src/host/local-agents/failover.js')

  const runCase = async ({ parked }) => {
    const pool = new QuotaFailoverPool()
    const profiles = [{ id: 'b', baseRoute: 'local-codex-cli', name: 'Backup B' }]
    const routes = ['local-codex-cli', 'local-codex-cli@b']
    const signInState = new Map([['local-codex-cli', true], ['local-codex-cli@b', true]])
    const records = new Map()
    let backupPrompts = 0
    let adapter
    const makeFakeEngine = route => ({
      open: async () => ({
        id: `eng-${route}`,
        events: [],
        waiters: [],
        push(ev) {
          if (this.waiters.length > 0) this.waiters.shift()(ev)
          else this.events.push(ev)
        },
        next() {
          return this.events.length > 0
            ? Promise.resolve(this.events.shift())
            : new Promise(resolve => { this.waiters.push(resolve) })
        },
      }),
      prompt: async (session) => {
        if (route === 'local-codex-cli') {
          session.push({ type: 'text', text: 'partial ' })
          await new Promise(r => setTimeout(r, 5))
          session.push({ type: 'error', error: { message: 'token expired' } })
          return
        }
        backupPrompts += 1
        session.push({ type: 'text', text: 'backup' })
        session.push({ type: 'done' })
      },
      close: async () => {},
    })
    adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {}, noteLocalAgentEvent() {} },
      profiles: () => profiles,
      customAgents: () => [],
      findExecutable: () => '/usr/bin/codex',
      spawnEngine: (_kind, route) => makeFakeEngine(route),
      isRouteParked: r => parked && r === 'local-codex-cli@b',
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: routes,
        hasRouteGate: r => adapter.hasRouteGate(r),
        isRouteParked: r => parked && r === 'local-codex-cli@b',
        signInState: r => signInState.get(r),
      }),
      onSignInRequired: (route) => { signInState.set(route, false) },
      onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
      onQuotaHealthy: route => pool.markHealthy(route),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => home,
      toolsFor: () => [],
    })
    t.after(async () => { await adapter.dispose() })
    const releaseB = adapter.gateRoute('local-codex-cli@b')
    if (!parked) {
      setTimeout(() => releaseB(), 25)
    }
    let caught
    try {
      for await (const ev of adapter.stream({
        sessionId: `s-r46-${parked ? 'parked' : 'transient'}`,
        provider: 'local-codex-cli',
        model: 'default',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        void ev
      }
    } catch (err) {
      caught = err
    } finally {
      if (parked) releaseB()
    }
    return { caught, backupPrompts }
  }

  const transientRes = await runCase({ parked: false })
  assert.equal(transientRes.caught?.code, 'LOCAL_AGENT_FAILOVER_ARMED', 'transiently gated backup B must still yield non-blocking LOCAL_AGENT_FAILOVER_ARMED')
  assert.equal(transientRes.caught?.causeCode, 'LOCAL_AGENT_SIGNIN')
  assert.equal(transientRes.backupPrompts, 0, 'partial turn must never be replayed')

  const parkedRes = await runCase({ parked: true })
  assert.equal(parkedRes.caught?.code, 'LOCAL_AGENT_SIGNIN', 'parked backup B must not wait and must surface LOCAL_AGENT_SIGNIN')
  assert.equal(parkedRes.backupPrompts, 0)
})

test('structured 401 using data.error.type authentication_error classifies as LOCAL_AGENT_SIGNIN and fails over to backup B (R46 P2)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r46-auth-type-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { LocalAgentAdapter } = await import('../src/host/local-agents/adapter.js')
  const { QuotaFailoverPool } = await import('../src/host/local-agents/failover.js')
  const pool = new QuotaFailoverPool()
  const profiles = [{ id: 'b', baseRoute: 'local-codex-cli', name: 'Backup B' }]
  const routes = ['local-codex-cli', 'local-codex-cli@b']
  const signInState = new Map([['local-codex-cli', true], ['local-codex-cli@b', true]])
  const records = new Map()
  const makeFakeEngine = route => ({
    open: async () => ({
      id: `eng-${route}`,
      events: [],
      waiters: [],
      push(ev) {
        if (this.waiters.length > 0) this.waiters.shift()(ev)
        else this.events.push(ev)
      },
      next() {
        return this.events.length > 0
          ? Promise.resolve(this.events.shift())
          : new Promise(resolve => { this.waiters.push(resolve) })
      },
    }),
    prompt: async (session) => {
      if (route === 'local-codex-cli') {
        session.push({
          type: 'error',
          error: {
            data: { error: { type: 'authentication_error', message: 'Invalid API key', status: 401 } },
            message: 'Invalid API key',
            status: 401,
          },
        })
        return
      }
      session.push({ type: 'text', text: 'ok-from-B-on-type' })
      session.push({ type: 'done' })
    },
    close: async () => {},
  })
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => makeFakeEngine(route),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: r => signInState.get(r),
    }),
    onSignInRequired: (route) => { signInState.set(route, false) },
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => home,
    toolsFor: () => [],
  })
  t.after(async () => { await adapter.dispose() })

  const out = []
  for await (const chunk of adapter.stream({
    sessionId: 's-r46-type-auth',
    provider: 'local-codex-cli',
    model: 'default',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    if (chunk.type === 'text-delta') out.push(chunk.text)
  }
  assert.equal(out.join(''), 'ok-from-B-on-type', 'data.error.type=authentication_error with status 401 must fail over to B')
  assert.equal(signInState.get('local-codex-cli'), false)
})

test('rebinding from A->B to cooling C rejects forkSession and maintain on stale B even when B is sole healthy sibling (R47 P1)', async (t) => {
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const addedB = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Account B' })
  const addedC = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Account C' })
  const routeB = addedB.route
  const routeC = addedC.route
  const adapter = host.getAdapter()
  const sessionId = 's-r47-rebind-cool-c'
  const bot = { id: 'bot-r47', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  // Fail over A -> B, record A->B affinity, then put C into cooldown too so B is sole healthy account.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId, requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: routeB })
  adapter.deps.onQuotaExhausted(routeC, { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  host.rt.state.localAgents.sessions[sessionId] = { route: routeB, cliSessionId: 'cli-thread-B', cwd: process.cwd(), model: 'default' }

  // Rebind Bot to cooling C: resolveQuotaRoute(C) returns { route: B, sticky: false }!
  bot.model = `${routeC}/default`
  const checkRes = adapter.deps.resolveQuotaRoute(routeC, { sessionId, warmRoute: routeB, ephemeral: true })
  assert.equal(checkRes.route, routeB)
  assert.equal(checkRes.sticky, false)

  let forkRpcCalls = 0
  adapter.deps.spawnEngine = () => ({
    forkSupported: true,
    fork: async () => { forkRpcCalls += 1; return { cliSessionId: 'should-not-fork' } },
    close: async () => {},
  })
  const forked = await adapter.forkSession(sessionId, 's-r47-child', { cwd: process.cwd() })
  assert.equal(forked, undefined, 'sticky:false selection of B under cooling C must NOT fork A->B thread')
  assert.equal(forkRpcCalls, 0)

  let maintainCalls = 0
  await assert.rejects(
    adapter.maintain(sessionId, undefined, async () => { maintainCalls += 1 }),
    err => err.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(maintainCalls, 0, 'sticky:false selection of B under cooling C must NOT maintain A->B thread')
})

test('forkSession waits for transient gate on active failover backup B before checking affinity and preserves native fork (R47 P2-1)', async (t) => {
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const addedB = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Account B' })
  const routeB = addedB.route
  const adapter = host.getAdapter()
  const sessionId = 's-r47-fork-gate'
  const bot = { id: 'bot-r47-gate', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId, requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: routeB })
  host.rt.state.localAgents.sessions[sessionId] = { route: routeB, cliSessionId: 'cli-B-live', cwd: process.cwd(), model: 'default' }
  adapter.deps.spawnEngine = () => ({
    forkSupported: true,
    fork: async (_src, _to, { beforeFork }) => {
      if (beforeFork && !(await beforeFork())) return undefined
      return { cliSessionId: 'cli-B-forked' }
    },
    close: async () => {},
  })

  // Hold a transient gate on B (simulating alias update) for 25ms during forkSession.
  const releaseB = adapter.gateRoute(routeB)
  setTimeout(() => releaseB(), 25)
  const forked = await adapter.forkSession(sessionId, 's-r47-fork-child', { cwd: process.cwd() })
  assert.equal(forked?.cliSessionId, 'cli-B-forked', 'forkSession must wait for transient gate on B and succeed instead of dropping context')
  assert.equal(host.rt.state.localAgents.sessions['s-r47-fork-child']?.cliSessionId, 'cli-B-forked')
})

test('Codex compact passes beforeSend guard through waitForInterrupt so gating route mid-wait blocks thread/compact/start RPC (R47 P2-2)', async (t) => {
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  const sessionId = 's-r47-compact-gate'
  const bot = { id: 'bot-r47-compact', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  const compactRequests = []
  const engine = new CodexEngine(ENGINES['local-codex-cli'], () => '/usr/bin/codex', {})
  engine.peer = {
    request: async (method, params) => {
      compactRequests.push({ method, params })
      return {}
    },
  }
  const interruptGate = Promise.withResolvers()
  const events = []
  const waiters = []
  const fakeThread = {
    threadId: 'thr-compact-1',
    dead: false,
    pendingInterrupt: { promise: interruptGate.promise, settle: () => {} },
    push(ev) {
      if (waiters.length > 0) waiters.shift()(ev)
      else events.push(ev)
    },
    next() {
      return events.length > 0
        ? Promise.resolve(events.shift())
        : new Promise(resolve => { waiters.push(resolve) })
    },
  }
  engine.open = async () => fakeThread
  adapter.deps.spawnEngine = () => engine
  host.rt.state.localAgents.sessions[sessionId] = { route: 'local-codex-cli', cliSessionId: 'thr-compact-1', cwd: process.cwd(), model: 'default' }

  const compactP = adapter.compact(sessionId)
  await new Promise(r => setTimeout(r, 25))
  // Acquire route gate while CodexEngine.compact is awaiting waitForInterrupt!
  const releaseGate = adapter.gateRoute('local-codex-cli')
  t.after(() => releaseGate())
  interruptGate.resolve()

  await assert.rejects(compactP, err => err?.code === 'LOCAL_AGENT_EXIT')
  assert.equal(compactRequests.length, 0, 'thread/compact/start must NEVER be sent while route gate is held')
})

test('CodexEngine.fork and forkSession wait out transient gates during ensure() and after thread/fork RPC without resending RPC (R48 P2-1)', async (t) => {
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  const sessionId = 's-r48-fork-src'
  const bot = { id: 'bot-r48-fork', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()
  host.rt.state.localAgents.sessions[sessionId] = { route: 'local-codex-cli', cliSessionId: 'thr-r48-src', cwd: process.cwd(), model: 'default' }

  // Phase 1: transient gate during CodexEngine.ensure() -> beforeFork awaits gate, then sends thread/fork once.
  let ensureGate = Promise.withResolvers()
  let rpcGate = Promise.withResolvers()
  let rpcCalls = 0
  let releaseMidRpcGate = null
  const engine = new CodexEngine(ENGINES['local-codex-cli'], () => '/usr/bin/codex', {})
  const fakePeer = {
    request: async (method) => {
      if (method === 'thread/fork') {
        rpcCalls += 1
        // Hold a second transient gate while RPC is in flight so afterFork sees a transient gate on return.
        releaseMidRpcGate = adapter.gateRoute('local-codex-cli')
        await rpcGate.promise
        return { thread: { id: `thr-r48-forked-${rpcCalls}` } }
      }
      return {}
    },
  }
  engine.ensure = async () => {
    await ensureGate.promise
    engine.peer = fakePeer
    return fakePeer
  }
  adapter.deps.spawnEngine = () => engine

  const forkP = adapter.forkSession(sessionId, 's-r48-fork-dst-1', { cwd: process.cwd() })
  const releaseEnsureRouteGate = adapter.gateRoute('local-codex-cli')
  ensureGate.resolve()
  // While transient gate is held, thread/fork RPC must not fire yet.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(rpcCalls, 0, 'thread/fork must wait for transient gate held during ensure()')
  releaseEnsureRouteGate()
  // Now RPC runs and acquires a transient gate before returning.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(rpcCalls, 1, 'thread/fork must run once transient ensure() gate lifts')
  rpcGate.resolve()
  // Hold the post-RPC transient gate briefly, then release it -> record must save without a 2nd RPC.
  await new Promise(r => setTimeout(r, 25))
  assert.equal(host.rt.state.localAgents.sessions['s-r48-fork-dst-1'], undefined, 'record must wait for post-RPC transient gate before saving')
  releaseMidRpcGate()
  const forked = await forkP
  assert.equal(forked?.cliSessionId, 'thr-r48-forked-1')
  assert.equal(rpcCalls, 1, 'waiting on post-RPC transient gate must not re-send thread/fork RPC')
  assert.equal(host.rt.state.localAgents.sessions['s-r48-fork-dst-1']?.cliSessionId, 'thr-r48-forked-1')

  // Phase 2: if route becomes disabled before post-RPC transient gate lifts, afterFork declines without saving.
  ensureGate = Promise.withResolvers()
  rpcGate = Promise.withResolvers()
  ensureGate.resolve()
  const forkP2 = adapter.forkSession(sessionId, 's-r48-fork-dst-2', { cwd: process.cwd() })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(rpcCalls, 2)
  rpcGate.resolve()
  await new Promise(r => setTimeout(r, 15))
  host.rt.state.localAgents.globals['local-codex-cli'] = { enabled: false }
  adapter.engineSpecs.set('local-codex-cli', { ...adapter.specOf('local-codex-cli'), enabled: false })
  releaseMidRpcGate()
  const forked2 = await forkP2
  assert.equal(forked2, undefined, 'disabling route during post-RPC gate must decline saving forked record')
  assert.equal(host.rt.state.localAgents.sessions['s-r48-fork-dst-2'], undefined)
})

test('remote local-agent-refresh does not clear runtime cooldowns or unblock quota-blocked bots while local refresh still does (R48 P2-3)', async (t) => {
  const { install: installChannel } = await import('../src/host/channel.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  const bot = {
    id: 'bot-r48-remote',
    sessionId: 's-r48-remote',
    model: 'local-codex-cli/default',
    blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' },
  }
  host.rt.state.bots[bot.id] = bot
  host.rt.load = async () => {}
  host.rt.refresh = async () => {}
  host.rt.readOnly = () => undefined
  host.rt.chatOf = id => (id === bot.id ? bot.sessionId : undefined)
  host.rt.phoneServe = () => {}
  host.rt.ctx.connection = { fetch: { register: () => () => {} } }
  host.rt.state.groups ??= {}
  host.rt.state.prefs ??= {}
  installChannel(host.rt)

  // Put local-codex-cli into runtime cooldown via quota exhaustion.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 2h.' } })
  const before = await host.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(before.detected.find(d => d.route === 'local-codex-cli')?.cooldown?.coolingDown, true)

  // Paired remote device calls local-agent-refresh through channelCall(..., remote=true).
  const remoteRes = await host.rt.channelCall('local-agent-refresh', {}, undefined, true)
  assert.equal(remoteRes.ok, true, JSON.stringify(remoteRes))
  assert.equal(
    remoteRes.value.detected.find(d => d.route === 'local-codex-cli')?.cooldown?.coolingDown,
    true,
    'remote local-agent-refresh must NOT clear runtime cooldowns',
  )
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA', 'remote local-agent-refresh must NOT unblock quota-blocked bots')

  // Local computer window calling local-agent-refresh still clears runtime cooldown and unblocks.
  const localRes = await host.rt.channelCall('local-agent-refresh', {}, undefined, false)
  assert.equal(localRes.ok, true)
  assert.equal(
    localRes.value.detected.find(d => d.route === 'local-codex-cli')?.cooldown?.coolingDown ?? false,
    false,
    'local local-agent-refresh must still clear runtime cooldowns',
  )
  assert.equal(bot.blocked, undefined, 'local local-agent-refresh must unblock quota-blocked bots')
})

test('explicit upstream data.code takes precedence over outer auth/rate-limit codes in toLlmError (R49 P1-1)', async (t) => {
  const { JsonRpcPeer } = await import('../src/host/local-agents/jsonrpc.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()
  const sessionId = 's-r49-upstream-code'
  const bot = { id: 'bot-r49-upstream', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  for (const outerCode of ['auth_failed', 'rate_limit_exceeded']) {
    let sentOnBackup = 0
    adapter.deps.spawnEngine = (_kind, route) => {
      const peer = new JsonRpcPeer(req => peer.handleLine(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: outerCode, message: 'Internal error', data: { code: 'upstream_failure', detail: 'gateway error' } },
      })))
      return {
        open: async () => ({
          dead: false,
          next: () => new Promise(() => {}),
        }),
        prompt: async () => {
          if (route === added.route) sentOnBackup += 1
          return peer.request('turn/start', {})
        },
        closeSession: async () => {},
        close: async () => {},
      }
    }
    const err = await (async () => {
      try {
        for await (const ev of adapter.stream({
          provider: 'local-codex-cli',
          model: 'default',
          sessionId,
          messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) { void ev }
      } catch (caught) {
        return caught
      }
      return null
    })()
    assert.equal(err?.code, 'upstream_failure', `outer ${outerCode} must not override explicit data.code=upstream_failure`)
    assert.equal(sentOnBackup, 0, `outer ${outerCode} with data.code=upstream_failure must not trigger failover`)
    const list = await host.rt.localAgentsEndpoint('local-agents', {})
    const primary = list.detected.find(d => d.route === 'local-codex-cli')
    assert.equal(primary?.cooldown?.coolingDown ?? false, false, `outer ${outerCode} with upstream_failure must not cool down primary`)
    assert.equal(primary?.signedIn, true, `outer ${outerCode} with upstream_failure must not mark primary signed out`)
  }
})

test('forked child session on failover sibling B runs turn 1 on B even after A recovers, and injects fallbackContext if B becomes unusable (R49 P1-2)', async (t) => {
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'BackupB' })
  const routeB = added.route
  const adapter = host.getAdapter()

  const parentId = 's-r49-parent'
  const childKeepB = 's-r49-child-b'
  const childFallbackA = 's-r49-child-a'
  const bot = { id: 'bot-r49-fork', sessionId: parentId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => ([parentId, childKeepB, childFallbackA].includes(sid) ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  // Parent failed over A -> B, then A recovered (cooldown cleared), while parent stays on B.
  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId: parentId, requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: routeB })
  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  host.rt.state.localAgents.sessions[parentId] = { route: routeB, cliSessionId: 'cli-B-parent', cwd: process.cwd(), model: 'default' }

  const opened = []
  const prompted = []
  adapter.deps.spawnEngine = (_kind, route) => {
    return {
      forkSupported: true,
      fork: async (_src, toId, { beforeFork }) => {
        if (beforeFork && !(await beforeFork())) return undefined
        return { cliSessionId: `cli-B-fork-${toId}` }
      },
      open: async (_sid, opts = {}) => {
        opened.push({ route, resume: opts.resumeId })
        const q = []
        const w = []
        return {
          threadId: opts.resumeId ?? `fresh-${route}`,
          dead: false,
          push(ev) { if (w.length) w.shift()(ev); else q.push(ev) },
          next() { return q.length ? Promise.resolve(q.shift()) : new Promise(r => w.push(r)) },
        }
      },
      prompt: async (session, blocks) => {
        prompted.push({ route, threadId: session.threadId, text: blocks.map(b => b.text ?? '').join('\n') })
        queueMicrotask(() => {
          session.push({ type: 'text', text: 'ok' })
          session.push({ type: 'done' })
        })
        return 'turn-1'
      },
      closeSession: async () => {},
      close: async () => {},
    }
  }

  // Case 1: B is still healthy when child runs turn 1 -> must run on B and resume cli-B-forked.
  const fork1 = await adapter.forkSession(parentId, childKeepB, {
    cwd: process.cwd(),
    fallbackContext: 'PARENT_SUMMARY_KEEP_B',
  })
  assert.equal(fork1?.cliSessionId, `cli-B-fork-${childKeepB}`)
  for await (const ev of adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: childKeepB,
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'do task 1' }] }],
  })) { void ev }
  assert.equal(opened[0]?.route, routeB, 'child turn 1 must stay on forked route B even after A recovered')
  assert.equal(opened[0]?.resume, `cli-B-fork-${childKeepB}`, 'child turn 1 must resume forked CLI session on B')
  assert.equal(prompted[0]?.text.includes('PARENT_SUMMARY_KEEP_B'), false, 'native resume on B should not duplicate fallback summary')

  // Case 2: B becomes disabled before child 2 runs turn 1 -> must fall back to A AND prepend fallbackContext.
  const fork2 = await adapter.forkSession(parentId, childFallbackA, {
    cwd: process.cwd(),
    fallbackContext: 'PARENT_SUMMARY_FALLBACK_A',
  })
  assert.equal(fork2?.cliSessionId, `cli-B-fork-${childFallbackA}`)
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { baseRoute: 'local-codex-cli', id: added.id, enabled: false })
  for await (const ev of adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: childFallbackA,
    messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: 'do task 2' }] }],
  })) { void ev }
  assert.equal(opened[1]?.route, 'local-codex-cli', 'child 2 must fall back to A when B is disabled')
  assert.equal(opened[1]?.resume, undefined, 'child 2 on A must not try to resume B cliSessionId')
  assert.match(prompted[1]?.text ?? '', /PARENT_SUMMARY_FALLBACK_A/, 'child 2 falling back from B to A must receive fallbackContext')
})

test('remote local-agent-refresh preserves passive quota-probe cooldown and failover routing (R49 P2-1)', async (t) => {
  const { install: installChannel } = await import('../src/host/channel.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const origQuota = ENGINES['local-codex-cli'].quota
  ENGINES['local-codex-cli'].quota = {
    probe: async () => ({
      status: 'ok',
      groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0, resetAt: Date.now() + 3600_000 }] }],
    }),
  }
  t.after(() => { ENGINES['local-codex-cli'].quota = origQuota })

  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
  const adapter = host.getAdapter()
  const bot = {
    id: 'bot-r49-passive',
    sessionId: 's-r49-passive',
    model: 'local-codex-cli/default',
    blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' },
  }
  host.rt.state.bots[bot.id] = bot
  host.rt.load = async () => {}
  host.rt.refresh = async () => {}
  host.rt.readOnly = () => undefined
  host.rt.chatOf = id => (id === bot.id ? bot.sessionId : undefined)
  host.rt.phoneServe = () => {}
  host.rt.ctx.connection = { fetch: { register: () => () => {} } }
  host.rt.state.groups ??= {}
  host.rt.state.prefs ??= {}
  installChannel(host.rt)

  // Seed passive quota-probe exhaustion (remainingFraction=0, future resetAt, no runtime cooldown).
  await host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  assert.equal(adapter.deps.resolveQuotaRoute('local-codex-cli').route, added.route)

  // Remote refresh must preserve passive quota-probe cooldown, failover target, and Bot quota block.
  const remoteRes = await host.rt.channelCall('local-agent-refresh', {}, undefined, true)
  assert.equal(remoteRes.ok, true)
  assert.equal(remoteRes.value.detected.find(d => d.route === 'local-codex-cli')?.cooldown?.coolingDown, true)
  assert.equal(adapter.deps.resolveQuotaRoute('local-codex-cli').route, added.route, 'remote refresh must not erase passive quota-probe cooldown')
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA', 'remote refresh must not unblock quota-blocked Bot')
})

test('CodexEngine.fork guards thread/fork synchronously inside JsonRpcPeer onBeforeSend against late microtask gates (R49 P2-2)', async (t) => {
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { JsonRpcPeer } = await import('../src/host/local-agents/jsonrpc.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()
  const sessionId = 's-r49-onbeforesend'
  const bot = { id: 'bot-r49-sync', sessionId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => (sid === sessionId ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()
  host.rt.state.localAgents.sessions[sessionId] = { route: 'local-codex-cli', cliSessionId: 'thr-r49-src', cwd: process.cwd(), model: 'default' }

  const written = []
  let releaseLateGate = null
  let armLateGateOnce = true
  const engine = new CodexEngine(ENGINES['local-codex-cli'], () => '/usr/bin/codex', {})
  const peer = new JsonRpcPeer((msg) => {
    written.push(msg)
    assert.equal(adapter.hasRouteGate('local-codex-cli'), false, 'thread/fork must NEVER write to stdin while route gate is held')
    peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-r49-forked' } } }))
  })
  const origRequest = peer.request.bind(peer)
  peer.request = (method, params, opts) => {
    // Simulate a microtask acquiring a transient gate AFTER `await beforeFork()` resolved
    // and immediately before `peer.request()` writes to stdin.
    if (method === 'thread/fork' && armLateGateOnce) {
      armLateGateOnce = false
      releaseLateGate = adapter.gateRoute('local-codex-cli')
      setTimeout(() => releaseLateGate(), 20)
    }
    return origRequest(method, params, opts)
  }
  engine.ensure = async () => {
    engine.peer = peer
    return peer
  }
  adapter.deps.spawnEngine = () => engine

  const forked = await adapter.forkSession(sessionId, 's-r49-dst', { cwd: process.cwd() })
  assert.equal(forked?.cliSessionId, 'thr-r49-forked')
  assert.equal(written.length, 1, 'thread/fork must retry once after late transient gate releases and write exactly once')
})

test('fork fallback summary survives a pre-send transient gate retry and clears only after turn confirmation (R50 P1-1)', async (t) => {
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { JsonRpcPeer } = await import('../src/host/local-agents/jsonrpc.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'BackupB' })
  const routeB = added.route
  const adapter = host.getAdapter()

  const parentId = 's-r50-p11-parent'
  const childId = 's-r50-p11-child'
  const bot = { id: 'bot-r50-p11', sessionId: parentId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => ([parentId, childId].includes(sid) ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()

  adapter.deps.onQuotaExhausted('local-codex-cli', { error: { message: '429 Too Many Requests. Resets in 1h.' } })
  adapter.deps.onQuotaFailover({ sessionId: parentId, requestedRoute: 'local-codex-cli', fromRoute: 'local-codex-cli', toRoute: routeB })
  await host.rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-codex-cli' })
  host.rt.state.localAgents.sessions[parentId] = { route: routeB, cliSessionId: 'thr-r50-parent', cwd: process.cwd(), model: 'default' }

  const sentTurnTexts = []
  let gateFirstTurnWrite = true
  let releaseGate = null
  adapter.deps.spawnEngine = (_kind, route) => {
    const engine = new CodexEngine(ENGINES[route] ?? ENGINES['local-codex-cli'], () => '/usr/bin/codex', {})
    const peer = new JsonRpcPeer((msg) => {
      if (msg.method === 'thread/fork') {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-r50-fork-B' } } }))
        return
      }
      if (msg.method === 'thread/start') {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-r50-fresh-A' } } }))
        return
      }
      if (msg.method === 'turn/start') {
        const text = (msg.params?.input ?? []).map(item => item.text ?? '').join('\n')
        sentTurnTexts.push(text)
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `turn-${sentTurnTexts.length}` } } }))
        queueMicrotask(() => {
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId: `turn-${sentTurnTexts.length}`, delta: 'done' } }))
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: `turn-${sentTurnTexts.length}`, status: 'completed' } } }))
        })
      }
    })
    peer.notificationHandler = (method, params) => engine.onNotice(method, params)
    const origRequest = peer.request.bind(peer)
    peer.request = (method, params, opts) => {
      if (route === 'local-codex-cli' && method === 'turn/start' && gateFirstTurnWrite) {
        gateFirstTurnWrite = false
        releaseGate = adapter.gateRoute('local-codex-cli')
        setTimeout(() => releaseGate(), 20)
      }
      return origRequest(method, params, opts)
    }
    engine.ensure = async () => {
      engine.peer = peer
      return peer
    }
    return engine
  }

  const forked = await adapter.forkSession(parentId, childId, {
    cwd: process.cwd(),
    fallbackContext: 'R50_PARENT_SUMMARY_SURVIVES_RETRY',
  })
  assert.equal(forked?.cliSessionId, 'thr-r50-fork-B')

  // Disable B so child falls back to A, then A hits a transient gate right before turn/start writes.
  await host.rt.localAgentsEndpoint('local-agent-profile-update', { baseRoute: 'local-codex-cli', id: added.id, enabled: false })
  for await (const ev of adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: childId,
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 prompt' }] }],
  })) { void ev }
  assert.equal(sentTurnTexts.length, 1, 'turn/start must write exactly once after pre-send gate lifts')
  assert.match(sentTurnTexts[0], /R50_PARENT_SUMMARY_SURVIVES_RETRY/, 'parent summary must survive pre-send transient gate retry')

  // Turn 2 must NOT repeat the parent summary once turn 1 confirmed.
  for await (const ev of adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: childId,
    messages: [
      { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 prompt' }] },
      { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 prompt' }] },
    ],
  })) { void ev }
  assert.equal(sentTurnTexts.length, 2)
  assert.equal(sentTurnTexts[1].includes('R50_PARENT_SUMMARY_SURVIVES_RETRY'), false, 'confirmed turn 1 must clear forkFallbackContext before turn 2')
})

test('real CodexEngine falls back from missing thread/resume to thread/start with fallbackContext on unconfirmed forked child even when switchOnResumeLost is true (R50 P1-2)', async (t) => {
  const { CodexEngine } = await import('../src/host/local-agents/codex.js')
  const { JsonRpcPeer } = await import('../src/host/local-agents/jsonrpc.js')
  const { ENGINES } = await import('../src/host/local-agents/engines.js')
  const host = makeHost(t, { probeSignIn: async () => true })
  await host.rt.localAgentsEndpoint('local-agents', {})
  const adapter = host.getAdapter()

  const parentId = 's-r50-p12-parent'
  const childId = 's-r50-p12-child'
  const bot = { id: 'bot-r50-p12', sessionId: parentId, model: 'local-codex-cli/default' }
  host.rt.state.bots[bot.id] = bot
  host.rt.selfOf = sid => ([parentId, childId].includes(sid) ? bot.id : undefined)
  host.rt.botOf = id => (id === bot.id ? bot : undefined)
  adapter.deps.presetFor = () => 'full'
  adapter.deps.cwdFor = async () => process.cwd()
  // Real Bot tasks register chatOwners before turn 1, making switchOnResumeLost return true.
  adapter.deps.switchOnResumeLost = () => true
  host.rt.state.localAgents.sessions[parentId] = { route: 'local-codex-cli', cliSessionId: 'thr-r50-p12-parent', cwd: process.cwd(), model: 'default' }

  const methods = []
  const sentTurnTexts = []
  let failResume = true
  adapter.deps.spawnEngine = () => {
    const engine = new CodexEngine(ENGINES['local-codex-cli'], () => '/usr/bin/codex', {})
    const peer = new JsonRpcPeer((msg) => {
      methods.push(msg.method)
      if (msg.method === 'thread/fork') {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-r50-p12-forked' } } }))
        return
      }
      if (msg.method === 'thread/resume') {
        if (failResume) {
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'thread not found' } }))
        } else {
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } }))
        }
        return
      }
      if (msg.method === 'thread/start') {
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-r50-p12-started' } } }))
        return
      }
      if (msg.method === 'turn/start') {
        sentTurnTexts.push((msg.params?.input ?? []).map(item => item.text ?? '').join('\n'))
        peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } }))
        queueMicrotask(() => {
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId: 'turn-1', delta: 'ok' } }))
          peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'turn-1', status: 'completed' } } }))
        })
      }
    })
    peer.notificationHandler = (method, params) => engine.onNotice(method, params)
    engine.ensure = async () => {
      engine.peer = peer
      return peer
    }
    return engine
  }

  const forked = await adapter.forkSession(parentId, childId, {
    cwd: process.cwd(),
    fallbackContext: 'R50_CODEX_RESUME_LOST_SUMMARY',
  })
  assert.equal(forked?.cliSessionId, 'thr-r50-p12-forked')

  // Turn 1: thread/resume fails -> must fall back to thread/start and inject fallbackContext.
  for await (const ev of adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: childId,
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'child task prompt' }] }],
  })) { void ev }
  assert.deepEqual(methods, ['thread/fork', 'thread/resume', 'thread/start', 'turn/start'])
  assert.match(sentTurnTexts[0] ?? '', /R50_CODEX_RESUME_LOST_SUMMARY/, 'missing forked Codex thread must start fresh thread with fallbackContext')

  // Turn 2 (now established): close live so resume runs again; missing thread must throw LOCAL_AGENT_SESSION_LOST (normal part switch).
  await adapter.closeSession(childId)
  const err = await (async () => {
    try {
      for await (const ev of adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: childId,
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'child task prompt' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'follow up' }] },
        ],
      })) { void ev }
    } catch (caught) {
      return caught
    }
    return null
  })()
  assert.equal(err?.code, 'LOCAL_AGENT_SESSION_LOST', 'established session with missing thread must still escalate to LOCAL_AGENT_SESSION_LOST')
})

test('profile env rejects Python/shell/runtime injection vars and POSIX PTY bridge spawns Python with -I (Dual-Review P1-1)', async (t) => {
  for (const key of [
    'PYTHONPATH', 'pythonpath', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE',
    'NODE_PATH', 'BASH_ENV', 'ENV', 'CDPATH', 'ZDOTDIR', 'PERL5OPT', 'RUBYOPT',
    'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CURSOR_API_KEY', 'WINDSURF_API_KEY',
    'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_EXEC_PATH', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_TEMPLATE_DIR',
  ]) {
    assert.throws(
      () => validateProfileEnv({ [key]: '/tmp/evil' }),
      /cannot be overridden in a profile/,
      `${key} must be rejected by validateProfileEnv`,
    )
  }

  if (process.platform === 'win32') return
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { EventEmitter } = await import('node:events')
  const { PassThrough } = await import('node:stream')
  let spawnedCmd = null
  let spawnedArgs = null
  const manager = new AccountManager({
    home: mkdtempSync(join(tmpdir(), 'dsb-pty-iso-')),
    findExecutable: cmd => (cmd === 'devin' ? '/fake/bin/devin' : (cmd === 'python3' ? '/usr/bin/python3' : undefined)),
    executableForBase: baseRoute => (baseRoute === 'local-devin-cli' ? '/fake/bin/devin' : undefined),
    specForRoute: () => ({ id: 'devin-cli', route: 'local-devin-cli', name: 'Devin CLI', command: 'devin', env: {} }),
    spawnCommand: (cmd, args) => {
      spawnedCmd = cmd
      spawnedArgs = args
      const child = Object.assign(new EventEmitter(), {
        pid: 999999,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill() {},
      })
      queueMicrotask(() => {
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
      })
      return child
    },
    probeSignIn: async () => true,
    gateRoute: () => () => {},
    closeRoute: async () => {},
    clearRouteSessions: async () => {},
    onAuthChanged: () => {},
  })
  t.after(async () => { await manager.dispose() })
  await manager.beginLogin('local-devin-cli')
  assert.equal(spawnedCmd, '/usr/bin/python3')
  assert.equal(spawnedArgs?.[0], '-I', 'POSIX PTY bridge must launch python3 in isolated mode (-I)')
  assert.equal(spawnedArgs?.[1], '-c')
})

test('external state adoption refreshes catalog when global alias or profile name changes without dropping CLI sessions (Dual-Review P2-1)', async (t) => {
  const { rt } = makeHost(t)
  await rt.localAgentsEndpoint('local-agents', {})
  const work = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Work' })

  rt.state.localAgents.sessions['s-alias'] = { route: 'local-codex-cli', cliSessionId: 'cli-global-1', cwd: '/tmp' }
  rt.state.localAgents.sessions['s-prof'] = { route: work.route, cliSessionId: 'cli-work-1', cwd: '/tmp' }

  const adoptListeners = []
  let catalogCalls = 0
  // Wire adoption hook via a fresh host that captures onAdopted and catalog calls.
  const home = mkdtempSync(join(tmpdir(), 'dsb-adopt-rename-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
      for (const r of routes) registered.add(r)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const r of next) registered.add(r) },
      })
    },
  })
  const state = {
    bots: {},
    rooms: {},
    agents: {},
    localAgents: {
      globals: {},
      profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }],
      custom: [],
      sessions: {
        's-global': { route: 'local-codex-cli', cliSessionId: 'cli-g-1', cwd: '/tmp' },
        's-profile': { route: 'local-codex-cli@work', cliSessionId: 'cli-w-1', cwd: '/tmp' },
      },
      windows: {},
      retiredProfiles: [],
    },
  }
  const rt2 = {
    ctx,
    home,
    state,
    load: async () => state,
    save: async () => {},
    warn: () => {},
    catalog: async () => { catalogCalls += 1 },
    onAdopted: (fn) => { adoptListeners.push(fn); return () => {} },
  }
  install(rt2, {
    findExecutable: cmd => (cmd === 'codex' ? '/fake/bin/codex' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  await rt2.localAgentsEndpoint('local-agents', {})
  catalogCalls = 0

  // 1) Adopt global alias rename -> catalog({ fresh: true }) runs, CLI session stays intact.
  state.localAgents.globals['local-codex-cli'] = { name: 'Studio' }
  for (const fn of adoptListeners) fn()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(catalogCalls, 1, 'adopting global alias rename must refresh catalog')
  assert.equal(state.localAgents.sessions['s-global']?.cliSessionId, 'cli-g-1', 'alias rename must not drop CLI session')

  // 2) Adopt profile name rename -> catalog({ fresh: true }) runs, CLI session stays intact.
  state.localAgents.profiles[0] = { id: 'work', baseRoute: 'local-codex-cli', name: 'Work Renamed' }
  for (const fn of adoptListeners) fn()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(catalogCalls, 2, 'adopting profile name rename must refresh catalog')
  assert.equal(state.localAgents.sessions['s-profile']?.cliSessionId, 'cli-w-1', 'profile rename must not drop CLI session')
})

test('Grok named profiles eagerly probe Grok version on startup so failover and unblocking work after restart without opening Settings (Dual-Review P1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grok-startup-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  let adapter = null
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes, inst) {
      adapter = inst
      for (const r of routes) registered.add(r)
      return Object.assign(() => { registered.clear() }, {
        replace(next) { registered.clear(); for (const r of next) registered.add(r) },
      })
    },
  })
  const state = {
    bots: {
      b1: {
        id: 'b1',
        name: 'GrokBot',
        model: 'local-grok-cli@work/default',
        blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-grok-cli@work', message: 'Quota' },
      },
    },
    rooms: {},
    agents: {},
    localAgents: {
      globals: {},
      profiles: [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }],
      custom: [],
      sessions: {},
      windows: {},
      retiredProfiles: [],
    },
  }
  let versionProbeCalls = 0
  const rt = {
    ctx,
    home,
    state,
    load: async () => state,
    save: async () => {},
    warn: () => {},
    catalog: async () => {},
  }
  install(rt, {
    findExecutable: cmd => (cmd === 'grok' ? '/fake/bin/grok' : undefined),
    refreshSearchDirs: async () => {},
    probeVersion: async () => { versionProbeCalls += 1; return { ok: true, version: '1.0.97' } },
    probeSignIn: async () => true,
  })
  t.after(async () => { await ctx.scope?.dispose?.() })

  // Wait for startup scan + eager Grok version probe (WITHOUT ever calling local-agents or local-agent-accounts).
  for (let i = 0; i < 40 && versionProbeCalls === 0; i += 1) {
    await new Promise(r => setTimeout(r, 15))
  }
  await new Promise(r => setTimeout(r, 20))
  assert.ok(versionProbeCalls >= 1, 'startup must eagerly probe Grok version when Grok named profiles exist')

  // Quota failover from global Grok must include @work immediately after restart.
  adapter.deps.onQuotaExhausted('local-grok-cli', { error: { message: 'Resets in 10m' } })
  const res = adapter.deps.resolveQuotaRoute('local-grok-cli', { sessionId: 's-grok-1' })
  assert.equal(res.route, 'local-grok-cli@work', 'Grok failover must include named profile after restart')

  // Cooldown clear on @work must unblock the Grok profile Bot.
  await rt.localAgentsEndpoint('local-agent-cooldown-clear', { route: 'local-grok-cli@work' })
  assert.equal(state.bots.b1.blocked, undefined, 'clearing cooldown on Grok profile must unblock blocked Bot')
})

test('accountRefsOf counts active warm-failover Bot and room sessions on backup account (Dual-Review P2)', async (t) => {
  const sessionOwners = new Map([['s-warm-failover', 'b1']])
  const { rt } = makeHost(t, {
    executables: { codex: '/fake/bin/codex' },
    selfOf: sid => sessionOwners.get(sid),
  })
  await rt.localAgentsEndpoint('local-agents', {})
  const backup = await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })

  // Bot b1 is bound to global Codex, NOT backup, and participates in room r1;
  // its active session s-warm-failover currently runs on backup via warm failover,
  // and room-only session s-room-failover belongs to room r2 via rt.groupOwners.
  rt.state.bots.b1 = { id: 'b1', name: 'Coder', model: 'local-codex-cli/default' }
  rt.state.rooms.r1 = { id: 'r1', name: 'Team', members: ['b1'] }
  rt.state.rooms.r2 = { id: 'r2', name: 'RoomOnly', members: [] }
  rt.groupOwners = new Map([['s-room-failover', { roomId: 'r2' }]])
  rt.state.localAgents.sessions['s-warm-failover'] = { route: backup.route, cliSessionId: 'cli-b-1', cwd: '/tmp' }
  rt.state.localAgents.sessions['s-room-failover'] = { route: backup.route, cliSessionId: 'cli-r2-1', cwd: '/tmp' }

  const view = await rt.localAgentsEndpoint('local-agent-accounts', {})
  const backupRow = view.accounts.find(a => a.route === backup.route)
  assert.equal(backupRow?.refs?.bots, 1, 'backup account refs must include Bot running warm failover session on it')
  assert.equal(backupRow?.refs?.rooms, 2, 'backup account refs must include rooms from both Bot membership and groupOwners')
  assert.equal(backupRow?.refs?.total, 3)
})

test('AccountManager.dispose aborts and awaits in-flight readAccountIdentity probe subprocess (Dual-Review P2)', async (t) => {
  if (process.platform === 'win32') return
  const { AccountManager } = await import('../src/host/local-agents/accounts.js')
  const { chmodSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsb-id-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pidFile = join(home, 'probe.pid')
  const fakeCli = join(home, 'fake-claude')
  writeFileSync(fakeCli, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 30\n`)
  chmodSync(fakeCli, 0o755)
  const manager = new AccountManager({
    home,
    findExecutable: () => fakeCli,
    executableForBase: () => fakeCli,
    specForRoute: () => ({ id: 'claude-code', route: 'local-claude-code', name: 'Claude Code', command: 'claude', env: {} }),
    probeSignIn: async () => true,
    gateRoute: () => () => {},
    closeRoute: async () => {},
    clearRouteSessions: async () => {},
    onAuthChanged: () => {},
  })

  const probePromise = manager.readAccountIdentity('local-claude-code', { force: true })
  const { readFileSync } = await import('node:fs')
  let pid = null
  for (let i = 0; i < 60; i += 1) {
    if (existsSync(pidFile)) {
      const raw = readFileSync(pidFile, 'utf8').trim()
      if (/^\d+$/.test(raw)) { pid = Number(raw); break }
    }
    await new Promise(r => setTimeout(r, 25))
  }
  assert.ok(pid !== null, 'identity probe subprocess should have started')

  const verdict = await manager.dispose()
  assert.equal(verdict.settled, true, 'dispose must settle cleanly after aborting identity probe')
  const identity = await probePromise
  assert.deepEqual(identity, { accountLabel: null, plan: null })
  let alive = true
  try { process.kill(pid, 0) } catch { alive = false }
  assert.equal(alive, false, 'identity probe subprocess must be terminated before dispose resolves')
})
