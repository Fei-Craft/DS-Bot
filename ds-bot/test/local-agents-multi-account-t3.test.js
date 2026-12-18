import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { install } from '../src/host/local-agents/index.js'
import { engineOf, validateGlobalConfig, validateProfile } from '../src/host/local-agents/engines.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

function makeHost(t, { executables = { codex: '/fake/bin/codex', agy: '/fake/bin/agy' }, signedInMap = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-la-t3-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = new Context()
  const registered = new Set()
  ctx.provide('llm')
  ctx.set('llm', {
    listProviders: () => [...registered].map(id => ({ id })),
    registerAdapter(routes) {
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
    state: { bots: {}, rooms: {}, agents: {} },
    teamTools: [],
    save: async () => {
      if (failNextSave) {
        failNextSave = false
        throw new Error('disk full')
      }
      saveCalls += 1
    },
    catalog: async () => {},
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: () => undefined,
    warn: () => {},
  }
  install(rt, {
    findExecutable: cmd => executables[cmd],
    refreshSearchDirs: async () => {},
    probeVersion: async () => ({ ok: true, version: '1.5.24' }),
    probeSignIn: async (path, _check, opts) => {
      const key = opts?.extraEnv?.CODEX_HOME ?? path
      return Object.hasOwn(signedInMap, key) ? signedInMap[key] : true
    },
  })
  t.after(async () => { await ctx.scope?.dispose?.() })
  return {
    rt,
    registered,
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
