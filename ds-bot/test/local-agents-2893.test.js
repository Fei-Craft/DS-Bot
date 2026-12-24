import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cmdkeyHasTarget, cmdkeyHasTargetSuffix, probeSignIn } from '../src/host/local-agents/discover.js'
import { ENGINES, signedInFor } from '../src/host/local-agents/engines.js'

// `cmdkey /list` output as Windows prints it: one indented block per credential.
const listing = (...targets) => `\nCurrently stored credentials:\n\n${targets
  .map(target => `    Target: LegacyGeneric:target=${target}\n    Type: Generic\n    User: someone\n\n`)
  .join('')}`

test('cmdkeyHasTargetSuffix matches the account inside a target and keeps exact matching intact (#2893)', () => {
  const copilot = listing('https://github.com:octocat:github.copilot-cli')
  assert.equal(cmdkeyHasTargetSuffix(copilot, ':github.copilot-cli'), true)
  assert.equal(cmdkeyHasTarget(copilot, 'https://github.com:octocat:github.copilot-cli'), true, 'exact match still works')

  // Any account signing in through the CLI counts; the login is not known up front.
  assert.equal(cmdkeyHasTargetSuffix(listing('https://github.com:someone-else:github.copilot-cli'), ':github.copilot-cli'), true)
  assert.equal(cmdkeyHasTargetSuffix(listing('https://github.com/octocat:github.copilot-cli'), ':github.copilot-cli'), true)

  // Second entry in a longer listing, and a localized label.
  assert.equal(cmdkeyHasTargetSuffix(listing('git:https://github.com', 'https://github.com:octocat:github.copilot-cli'), ':github.copilot-cli'), true)
  assert.equal(cmdkeyHasTargetSuffix('\n当前保存的凭据:\n\n    目标: LegacyGeneric:target=https://github.com:octocat:github.copilot-cli\n    类型: 普通\n', ':github.copilot-cli'), true)

  // Misses: another CLI, an empty listing, and the User line never counts as a target.
  assert.equal(cmdkeyHasTargetSuffix(listing('gemini:antigravity'), ':github.copilot-cli'), false)
  assert.equal(cmdkeyHasTargetSuffix('\nCurrently stored credentials:\n\n* NONE *\n', ':github.copilot-cli'), false)
  assert.equal(cmdkeyHasTargetSuffix('\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=unrelated:entry\n    Type: Generic\n    User: LegacyGeneric:target=https://github.com:octocat:github.copilot-cli\n', ':github.copilot-cli'), false)
  assert.equal(cmdkeyHasTargetSuffix(copilot, ''), false)

  // Suffix matching never loosens the exact matcher.
  assert.equal(cmdkeyHasTarget(copilot, 'github.copilot-cli'), false)
})

test('GitHub Copilot reports signed in from its Windows Credential Manager entry (#2893)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2893-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const engine = ENGINES['local-copilot-cli']
  assert.notEqual(engine.signedIn, undefined, 'copilot-cli must declare a signedIn probe')
  // The probe itself is inconclusive off Windows; the engine must then expose no
  // check at all so the page keeps saying "Sign-in unknown" instead of signed out.
  assert.equal(signedInFor(engine, engine.command, { platform: 'win32' }), engine.signedIn)
  assert.equal(signedInFor(engine, engine.command, { platform: 'linux' }), undefined, 'linux has no usable probe')
  assert.equal(signedInFor(engine, engine.command, { platform: 'darwin' }), undefined, 'darwin has no usable probe')

  const fromStdout = (output, code = 0) => t.mock.fn((_file, _args, options) => spawn(
    process.execPath,
    ['-e', 'process.stdout.write(process.argv[1]); process.exit(Number(process.argv[2]))', output, String(code)],
    options,
  ))
  const probe = (spawnWinCred, extra = {}) => probeSignIn(engine.command, engine.signedIn, {
    home, platform: 'win32', env: {}, spawnWinCred, ...extra,
  })

  assert.equal(await probe(fromStdout(listing('https://github.com:octocat:github.copilot-cli'))), true)
  assert.equal(await probe(fromStdout(listing('https://github.com:another-login:github.copilot-cli'))), true, 'another GitHub account counts too')

  // Inconclusive cases stay null, never false: a missing entry, a failed cmdkey, no cmdkey at all.
  assert.equal(await probe(fromStdout(listing('gemini:antigravity'))), null)
  assert.equal(await probe(fromStdout('', 1)), null)
  assert.equal(await probe(() => spawn(join(home, 'missing-cmdkey'), [], {})), null)

  // Other platforms and isolated profiles never read the global Windows store.
  assert.equal(await probe(fromStdout(listing('https://github.com:octocat:github.copilot-cli')), { platform: 'linux' }), null)
  assert.equal(await probe(fromStdout(listing('https://github.com:octocat:github.copilot-cli')), { isolated: true }), null)

  // The exact-target engine keeps its own behaviour.
  const antigravity = ENGINES['local-antigravity'].signedIn
  assert.equal(await probeSignIn('agy', antigravity, { home, platform: 'win32', env: {}, spawnWinCred: fromStdout(listing('gemini:antigravity')) }), true)
  assert.equal(await probeSignIn('agy', antigravity, { home, platform: 'win32', env: {}, spawnWinCred: fromStdout(listing('https://github.com:octocat:github.copilot-cli')) }), null)
})
