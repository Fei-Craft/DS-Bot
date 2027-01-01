import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ENGINES,
  engineOf,
  isProfileRoute,
  signInFor,
  signedInFor,
  splitProfileRoute,
  supportsProfiles,
  supportsSecretEnv,
} from '../src/host/local-agents/engines.js'
import { AccountManager, readFileAccountIdentity } from '../src/host/local-agents/accounts.js'
import {
  isClaudeCustomProvider,
  isCodexCustomProvider,
  isCustomProviderRoute,
  needsCodexVersionForProjectConfig,
} from '../src/host/local-agents/quota.js'
import { encodeWslRoute, isWslRoute } from '../src/shared/wsl-route.js'
import {
  UBUNTU_CLAUDE_ROUTE,
  UBUNTU_CODEX_ROUTE,
  UBUNTU_OPENCODE_ROUTE,
} from './fixtures/wsl-agents/samples.js'

test('engineOf clones base spec for WSL routes without mutating ENGINES, strips host quota/profiles/secrets, and formats safe sign-in commands', () => {
  const claudeSpec = engineOf(UBUNTU_CLAUDE_ROUTE)
  assert.ok(claudeSpec)
  assert.equal(claudeSpec.name, 'Claude Code · WSL · Ubuntu')
  assert.deepEqual(claudeSpec.wsl, {
    distribution: 'Ubuntu',
    engineRoute: 'local-claude-code',
    provider: UBUNTU_CLAUDE_ROUTE,
  })
  assert.equal(claudeSpec.supportsSecretEnv, false)
  assert.equal(supportsSecretEnv(claudeSpec), false)
  assert.equal(claudeSpec.quota, undefined)
  assert.equal(claudeSpec.profileEnv, undefined)
  assert.equal(claudeSpec.defaultConfigDir, undefined)
  // Base ENGINES entry remains unpolluted.
  assert.equal(ENGINES['local-claude-code'].wsl, undefined)
  assert.equal(ENGINES['local-claude-code'].supportsSecretEnv, true)

  const agyRoute = encodeWslRoute('My Ubuntu 24.04', 'antigravity')
  const agySpec = engineOf(agyRoute)
  assert.equal(agySpec.name, 'Antigravity · WSL · My Ubuntu 24.04')
  // WSL signInFor quotes distro names with spaces and uses safe Linux command literal.
  const agySignIn = signInFor(agySpec, '/home/user/.local/bin/agy', { platform: 'win32', version: '1.5.30' })
  assert.ok(agySignIn.startsWith("wsl -d 'My Ubuntu 24.04' --exec /bin/sh -c "))
  assert.ok(agySignIn.includes('PATH="${1%/*}:$PATH"'))
  assert.ok(agySignIn.endsWith("-- '/home/user/.local/bin/agy' login"))
  assert.ok(signInFor(agySpec, "/home/it's here/agy", { version: '1.5.30' }).endsWith("-- '/home/it''s here/agy' login"))
  // WSL signedInFor strips macKeychain and winCred probes so Windows Credential Manager is never queried.
  const agyCheck = signedInFor(agySpec, '/home/user/.local/bin/agy', { platform: 'win32', version: '1.5.30' })
  for (let cur = agyCheck; cur !== undefined; cur = cur.fallback) {
    assert.equal(cur.macKeychain, undefined)
    assert.equal(cur.winCred, undefined)
  }

  // Qoder CN alias resolves to CN sign-in/check inside Linux.
  const qoderRoute = encodeWslRoute('Ubuntu', 'qoder')
  const qoderSpec = engineOf(qoderRoute)
  const qoderCnSignIn = signInFor(qoderSpec, '/home/user/.local/bin/qoderclicn', { platform: 'win32' })
  assert.ok(qoderCnSignIn.endsWith("-- '/home/user/.local/bin/qoderclicn'"))
})

test('WSL routes are blocked from profiles, Windows AccountManager flows, Windows file identity, and host custom-provider/quota probes', async () => {
  for (const route of [UBUNTU_CLAUDE_ROUTE, UBUNTU_CODEX_ROUTE, UBUNTU_OPENCODE_ROUTE]) {
    assert.equal(isWslRoute(route), true)
    assert.equal(splitProfileRoute(route), null)
    assert.equal(splitProfileRoute(`${route}@work`), null)
    assert.equal(isProfileRoute(route), false)
    assert.equal(supportsProfiles(route), false)

    const spec = engineOf(route)
    assert.deepEqual(readFileAccountIdentity(spec), { accountLabel: null, plan: null })
    assert.equal(needsCodexVersionForProjectConfig(spec), false)
    assert.equal(isCodexCustomProvider(spec), false)
    assert.equal(isClaudeCustomProvider(spec), false)
    assert.equal(isCustomProviderRoute(spec), false)
  }

  let baseExecLookups = 0
  let spawned = 0
  const manager = new AccountManager({
    specForRoute: route => engineOf(route),
    executableForBase: () => {
      baseExecLookups += 1
      return 'C:\\Windows\\System32\\claude.exe'
    },
    spawn: () => {
      spawned += 1
      throw new Error('must never spawn Windows CLI for WSL route')
    },
  })

  // executableOf must not fall back to Windows baseRoute via spec.id.
  assert.equal(manager.executableOf(engineOf(UBUNTU_CLAUDE_ROUTE)), undefined)
  assert.equal(manager.executableOf(engineOf(UBUNTU_CODEX_ROUTE)), undefined)
  assert.equal(baseExecLookups, 0)

  // Direct login/logout calls must be rejected as unsupported without touching Windows CLIs.
  await assert.rejects(
    () => manager.beginLogin(UBUNTU_CLAUDE_ROUTE),
    err => err.code === 'bot/unsupported',
  )
  await assert.rejects(
    () => manager.logout(UBUNTU_CODEX_ROUTE),
    err => err.code === 'bot/unsupported',
  )
  assert.equal(spawned, 0)
  assert.equal(baseExecLookups, 0)
})
