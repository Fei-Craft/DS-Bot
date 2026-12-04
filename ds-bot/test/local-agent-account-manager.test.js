// Direct AccountManager integration tests for PR 1a. These run the real manager
// against the fake official CLI binaries and temporary per-account config dirs.
// They do not wait for channel endpoint wiring, do not read real credentials,
// and do not use network or a paid API.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AccountManager } from '../src/host/local-agents/accounts.js'
import { spawnAgent } from '../src/host/local-agents/discover.js'
import { engineOf } from '../src/host/local-agents/engines.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const LOGIN_FIXTURES = {
  claude: FIXTURE('fake-claude-login.mjs'),
  codex: FIXTURE('fake-codex-login.mjs'),
  grok: FIXTURE('fake-grok-login.mjs'),
}
const BASE = { claude: 'local-claude-code', codex: 'local-codex-cli', grok: 'local-grok-cli' }
const HOME_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', grok: 'GROK_HOME' }
const CRED = { claude: '.credentials.json', codex: 'auth.json', grok: 'auth.json' }
const UPPER = { claude: 'CLAUDE', codex: 'CODEX', grok: 'GROK' }

function writeCliShim(root, name, script) {
  if (process.platform === 'win32') {
    const cmd = join(root, `${name}.cmd`)
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const shim = join(root, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, timeoutMs = 8000, label = 'condition') {
  const start = Date.now()
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(40)
  }
}
// The cancel contract since round 3: a stop whose proof misses the settle
// budget is a retryable failure, never a silent success. Under suite load the
// tree kill can exceed that budget once; the retry is the designed continuation.
async function cancelWithRetry(manager, route, { attempts = 6 } = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await manager.cancelLogin(route)
    } catch (error) {
      if (!/did not stop in time/i.test(error?.message ?? '')) throw error
      lastError = error
      await delay(600)
    }
  }
  throw lastError
}
function markerLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const [event, pid] = line.split(' ')
    return { event, pid: Number(pid) }
  })
}

// Creates a manager whose specs are the real engine-derived route specs, with
// only test-only fake knobs added to their environment. The real credential
// isolation variables (CODEX_HOME etc.) therefore travel exactly as production
// intends; FAKE_* knobs only steer the stand-in CLI.
function setupManager(t, kind, { profiles = [], specEnv = {}, invalidate = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), `dsb-acctmgr-${kind}-`))
  const executable = writeCliShim(root, `fake-${kind}-cli`, LOGIN_FIXTURES[kind])
  const home = join(root, 'dsbot-home')
  mkdirSync(home, { recursive: true })
  const effects = []
  const upper = UPPER[kind]
  // cleanEnv inherits process.env, so a scenario knob exported here would leak
  // into later tests of this file. Snapshot and restore every fake knob.
  const envBackup = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(`${upper}_FAKE_`)) envBackup[key] = process.env[key]
  }
  const makeSpec = (route) => {
    const found = engineOf(route, [], profiles, { home })
    if (found === undefined) return undefined
    // engineOf returns the shared ENGINES entry for a base route; cloning keeps
    // one test's knobs out of every later spec built from the same module.
    const spec = { ...found }
    spec.env = { ...found.env, ...specEnv }
    if (spec.profile === true && spec.profileDir) {
      mkdirSync(spec.profileDir, { recursive: true })
      // The real profile spec already carries CODEX_HOME/CLAUDE_CONFIG_DIR/GROK_HOME.
      // Test defaults live under it so the fake can derive its trigger path.
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    } else {
      const accountHome = join(root, 'global-home')
      spec.env[HOME_ENV[kind]] ??= accountHome
      mkdirSync(accountHome, { recursive: true })
      spec.env[`${upper}_FAKE_TIMEOUT_MS`] ??= '30000'
    }
    return spec
  }
  const livePids = []
  const manager = new AccountManager({
    scan: async () => {},
    specForRoute: makeSpec,
    executableForBase: () => executable,
    effect: fn => { effects.push(fn) },
    warn: () => {},
    invalidateRoute: async (route) => { invalidate.push(route) },
    // Tests exercise the modern-CLI path: version-dependent isolation gates
    // (grok named-account leader sockets) would otherwise fail closed before
    // the behavior under test is reached.
    versionForBase: () => '9.9.9',
    // The production spawner handles Windows .cmd shims; never reproduce a naive spawn.
    // Every spawned pid is recorded so teardown can prove none survives the test.
    spawnCommand: (exe, args, opts = {}) => {
      const child = spawnAgent(exe, args, opts)
      if (child?.pid !== undefined) livePids.push(child.pid)
      return child
    },
    probeSignIn: async (_exe, _check, opts = {}) => {
      const dir = opts.extraEnv?.[HOME_ENV[kind]]
      if (typeof dir !== 'string' || dir === '') return null
      return existsSync(join(dir, CRED[kind]))
    },
  })
  t.after(async () => {
    // Real disposal: terminateChild on every live login process, not a bare flag.
    manager.dispose()
    // Wait for every child observed running to actually leave the process table
    // before the temp tree is removed; a failed assertion must never leak a CLI.
    const deadline = Date.now() + 8000
    for (const pid of livePids) {
      while (Date.now() < deadline) {
        try { process.kill(pid, 0) } catch { break }
        await new Promise(resolve => setTimeout(resolve, 60))
      }
    }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith(`${upper}_FAKE_`)) delete process.env[key]
    }
    Object.assign(process.env, envBackup)
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { root, home, executable, manager, effects, invalidate, livePids }
}

function flatChallenge(snapshot) {
  // The exact endpoint projection is still being unified. The manager currently
  // nests challenge fields; tests read either spelling so this suite can pin
  // behavior while the wire shape decision happens in one place.
  return { ...snapshot.challenge, ...snapshot }
}

test('manager device login parses stderr/ANSI/chunked output, completes, verifies credentials and invalidates the route', async (t) => {
  const kind = 'codex'
  const invalidated = []
  const { root, manager } = setupManager(t, kind, {
    invalidate: invalidated,
    specEnv: {
      CODEX_FAKE_STREAM: 'stderr',
      CODEX_FAKE_ANSI: '1',
      CODEX_FAKE_CHUNKED: '1',
    },
  })
  const begin = await manager.beginLogin(BASE.codex)
  const first = flatChallenge(begin)
  assert.equal(first.state === 'starting' || first.state === 'waiting', true)
  const challenge = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return status.state === 'waiting' && typeof status.url === 'string' ? status : null
  }, 5000, 'device challenge')
  assert.equal(challenge.flow, 'device')
  assert.equal(new URL(challenge.url).protocol, 'https:')
  assert.equal(challenge.userCode, 'FCOD-E42A', 'bare user code on the line after the instruction is captured')
  assert.equal(challenge.acceptsCode, false)

  const confDir = join(root, 'global-home')
  const trigger = join(confDir, 'codex-complete.trigger')
  mkdirSync(dirname(trigger), { recursive: true })
  writeFileSync(trigger, 'done')
  const final = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.codex))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'login completion')
  assert.ok(final)
  assert.equal(existsSync(join(confDir, 'auth.json')), true, 'fake credential persisted in the isolated home')
  assert.deepEqual(invalidated, [BASE.codex], 'identity change invalidates the route exactly once')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('access_token'), false)
  assert.equal(blob.includes('refresh_token'), false)
})

test('manager Claude login accepts a manually pasted code through stdin and rejects a wrong code', async (t) => {
  const kind = 'claude'
  const { manager } = setupManager(t, kind, {
    specEnv: {
      CLAUDE_FAKE_ACCEPTS_CODE: '1',
      CLAUDE_FAKE_EXPECT_CODE: 'right-code-123',
    },
  })
  const begin = await manager.beginLogin(BASE.claude)
  assert.ok(begin)
  const waiting = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'waiting' ? status : null
  }, 5000, 'Claude challenge')
  assert.equal(waiting.flow, 'browser')
  assert.equal(waiting.acceptsCode, true)
  assert.match(waiting.url ?? '', /^https:\/\//)

  const wrong = await manager.submitLoginCode(BASE.claude, 'wrong-code-999')
  assert.equal(['submitting', 'waiting'].includes(wrong.state), true)
  const failed = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'failed' ? status : null
  }, 5000, 'wrong code failure')
  assert.match(failed.error ?? '', /invalid authorization code|login failed/i)

  // A fresh attempt with the right code completes.
  await manager.beginLogin(BASE.claude)
  await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return status.state === 'waiting' ? status : null
  }, 5000, 'second Claude challenge')
  await manager.submitLoginCode(BASE.claude, 'right-code-123')
  // Since round 4 completion carries process-tree proof: publishing can cost
  // real time, so the budget follows the semantic wait, not the old best case.
  const done = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.claude))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'right code completion')
  assert.ok(done)
})

test('manager cancel terminates the login process and records cancelled state', async (t) => {
  const kind = 'grok'
  const marker = join(mkdtempSync(join(tmpdir(), 'dsb-acctmgr-marker-parent-')), 'marker.log')
  const { manager } = setupManager(t, kind, {
    specEnv: { GROK_FAKE_MARKER: marker },
  })
  await manager.beginLogin(BASE.grok)
  await until(() => markerLines(marker).some(line => line.event === 'start'), 5000, 'login child start')
  const pid = markerLines(marker).find(line => line.event === 'start').pid
  const cancel = await cancelWithRetry(manager, BASE.grok)
  assert.equal(cancel.state, 'cancelled')
  await until(() => {
    if (markerLines(marker).some(line => line.event === 'end' && line.pid === pid)) return true
    try { process.kill(pid, 0); return false } catch { return true }
  }, 5000, 'login child death')
  rmSync(dirname(marker), { recursive: true, force: true, maxRetries: 5 })
})

test('manager per-account single-flight serializes concurrent begins for one route', async (t) => {
  const kind = 'codex'
  const root = mkdtempSync(join(tmpdir(), 'dsb-acctmgr-lock-'))
  const marker = join(root, 'marker.log')
  const { manager } = setupManager(t, kind, {
    specEnv: { CODEX_FAKE_MARKER: marker },
  })
  const [a, b] = await Promise.all([
    manager.beginLogin(BASE.codex),
    manager.beginLogin(BASE.codex),
  ])
  assert.ok(a)
  assert.ok(b)
  // The invariant is deduplication, not spawn speed: under full-suite load a
  // Windows child process can take far longer than any fixed delay to start.
  // Wait until the one legitimate child has actually started, then give any
  // forbidden second spawn ample room to betray itself.
  await until(() => markerLines(marker).some(line => line.event === 'start'), 8000, 'the single deduplicated login child start')
  await delay(800)
  const starts = markerLines(marker).filter(line => line.event === 'start')
  assert.equal(starts.length, 1, `one account means one official login process; saw ${starts.length}`)
  await cancelWithRetry(manager, BASE.codex)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

test('manager dangerous URLs never enter a challenge or its error text (strict leak scan)', async (t) => {
  const kind = 'grok'
  const { manager } = setupManager(t, kind, {
    specEnv: { GROK_FAKE_SCENARIO: 'invalid-url', GROK_FAKE_TIMEOUT_MS: '600' },
  })
  await manager.beginLogin(BASE.grok)
  const final = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(BASE.grok))
    return ['failed', 'expired'].includes(status.state) ? status : null
  }, 5000, 'invalid-url login failure')
  const blob = JSON.stringify(final)
  assert.equal(blob.includes('javascript:'), false, 'dangerous protocol never reaches state or error text (spec §4.4)')
  assert.equal(blob.includes('169.254.169.254'), false, 'metadata endpoint never reaches state or error text')
  assert.equal(/http:\/\/(?!localhost|127\.|::1)/i.test(blob), false, 'non-loopback http never reaches state or error text')
  assert.equal(blob.includes('access_token'), false)
  assert.equal(blob.includes('refresh_token'), false)
})

test('manager two Grok named accounts run in isolated GROK_HOME dirs with distinct leader sockets', async (t) => {
  const profiles = [
    { id: 'work', baseRoute: BASE.grok, name: 'Work' },
    { id: 'personal', baseRoute: BASE.grok, name: 'Personal' },
  ]
  const invalidated = []
  const { home, manager } = setupManager(t, 'grok', { profiles, invalidate: invalidated })
  const workRoute = `${BASE.grok}@work`
  const personalRoute = `${BASE.grok}@personal`
  const [w, p] = await Promise.all([
    manager.beginLogin(workRoute),
    manager.beginLogin(personalRoute),
  ])
  assert.ok(w)
  assert.ok(p)
  const workDir = join(home, 'cli-profiles', 'grok-cli-work')
  const personalDir = join(home, 'cli-profiles', 'grok-cli-personal')
  await until(() => existsSync(workDir) && existsSync(personalDir), 4000, 'profile dirs')
  writeFileSync(join(workDir, 'grok-complete.trigger'), 'done')
  const done = await until(async () => {
    const status = flatChallenge(await manager.loginStatus(workRoute))
    return ['completed', 'complete'].includes(status.state) ? status : null
  }, 12000, 'work login completion')
  assert.ok(done)
  await delay(250)
  assert.equal(existsSync(join(workDir, 'auth.json')), true, 'work credential written')
  assert.equal(existsSync(join(personalDir, 'auth.json')), false, 'personal account unaffected')
  assert.deepEqual(invalidated, [workRoute], 'only the completed account is invalidated')
  await cancelWithRetry(manager, personalRoute).catch(() => {})

  const workSpec = engineOf(workRoute, [], profiles, { home })
  const personalSpec = engineOf(personalRoute, [], profiles, { home })
  assert.notEqual(workSpec.env.GROK_HOME, personalSpec.env.GROK_HOME)
  const socketAt = workSpec.args.indexOf('--leader-socket')
  const otherSocketAt = personalSpec.args.indexOf('--leader-socket')
  assert.ok(socketAt >= 0 && otherSocketAt >= 0)
  assert.notEqual(workSpec.args[socketAt + 1], personalSpec.args[otherSocketAt + 1])
  assert.equal(workSpec.env.GROK_AUTH_PATH, undefined)
  assert.equal(personalSpec.env.GROK_AUTH_PATH, undefined)
})

test('manager logout removes only the route account credentials and invalidates that route', async (t) => {
  const profiles = [{ id: 'work', baseRoute: BASE.codex, name: 'Work' }]
  const invalidated = []
  const { root, home, manager } = setupManager(t, 'codex', { profiles, invalidate: invalidated })
  const route = `${BASE.codex}@work`
  const workDir = join(home, 'cli-profiles', 'codex-cli-work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(workDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))
  const globalDir = join(root, 'global-home')
  mkdirSync(globalDir, { recursive: true })
  writeFileSync(join(globalDir, 'auth.json'), JSON.stringify({ fake: true, cli: 'codex' }))

  const result = await manager.logout(route)
  assert.equal(result.ok, true)
  assert.equal(existsSync(join(workDir, 'auth.json')), false, 'profile logout removes profile credentials')
  assert.equal(existsSync(join(globalDir, 'auth.json')), true, 'global credentials are not touched')
  assert.deepEqual(invalidated, [route], 'logout invalidates only the profile route')
})
