import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanEnv } from '../src/host/local-agents/discover.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { LOOPBACK_NO_PROXY_ENTRIES, withLoopbackNoProxy } from '../src/host/local-agents/env.js'

test('agent subprocesses retain environment sign-in and unrelated names containing credential words', t => {
  const values = {
    AWS_ACCESS_KEY_ID: 'fake-aws-id',
    AWS_SECRET_ACCESS_KEY: 'fake-aws-secret',
    AWS_SESSION_TOKEN: 'fake-aws-session',
    GH_TOKEN: 'fake-gh',
    GITHUB_TOKEN: 'fake-github',
    NPM_TOKEN: 'fake-npm',
    CORPORATE_PROXY_TOKEN: 'fake-proxy',
    KEYTIMEOUT: '50',
    MONKEY_PATCH: 'fake-unrelated',
    TOKENIZER_CACHE: 'fake-cache',
  }
  const before = new Map(Object.keys(values).map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  Object.assign(process.env, values)
  const env = cleanEnv()
  for (const [key, value] of Object.entries(values)) assert.equal(env[key], value, key)
  const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(values))}.map(key => [key, process.env[key]]))))`
  const child = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), values)
})

test('inherited Git command-line config is removed as one group while normal user config remains usable', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-git-env-'))
  t.after(() => { assert.equal(dirname(root), resolve(tmpdir())); rmSync(root, { recursive: true, force: true }) })
  const globalConfig = join(root, 'user.gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = Local Agent\n')
  const injected = /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/i
  const original = new Map(Object.entries(process.env).filter(([key]) => injected.test(key) || key.toUpperCase() === 'GIT_CONFIG_GLOBAL'))
  for (const key of original.keys()) delete process.env[key]
  t.after(() => {
    for (const key of Object.keys(process.env)) if (injected.test(key) || key.toUpperCase() === 'GIT_CONFIG_GLOBAL') delete process.env[key]
    for (const [key, value] of original) process.env[key] = value
  })
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_COUNT = '2'
  process.env.GIT_CONFIG_KEY_0 = 'user.name'
  process.env.GIT_CONFIG_VALUE_0 = 'Inherited Host'
  process.env.GIT_CONFIG_KEY_1 = 'http.extraHeader'
  process.env.GIT_CONFIG_VALUE_1 = 'Authorization: fake-host-test-only'
  process.env.GIT_CONFIG_PARAMETERS = "'user.name=Injected Parameters'"
  const env = cleanEnv()
  assert.deepEqual(Object.keys(env).filter(key => injected.test(key)), [])
  assert.equal(env.GIT_CONFIG_GLOBAL, globalConfig)
  const named = spawnSync('git', ['config', '--get', 'user.name'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(named.status, 0, named.stderr)
  assert.equal(named.stdout.trim(), 'Local Agent')
  const init = spawnSync('git', ['init', '--quiet'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  delete process.env.GIT_CONFIG_PARAMETERS
  delete process.env.GIT_CONFIG_KEY_0
  process.env.GIT_CONFIG_COUNT = '1'
  const malformed = spawnSync('git', ['status', '--porcelain'], { cwd: root, env: process.env, encoding: 'utf8' })
  assert.notEqual(malformed.status, 0)
  assert.match(malformed.stderr, /missing config key GIT_CONFIG_KEY_0/)
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, env: cleanEnv(), encoding: 'utf8' })
  assert.equal(status.status, 0, status.stderr)
})


const RECORD_ENV = fileURLToPath(new URL('./fixtures/record-env.mjs', import.meta.url))
const LOOPBACK = LOOPBACK_NO_PROXY_ENTRIES.join(',')

test('withLoopbackNoProxy sets loopback bypasses when none exist', () => {
  const env = withLoopbackNoProxy({}, { platform: 'linux' })
  assert.equal(env.NO_PROXY, LOOPBACK)
  assert.equal(env.no_proxy, LOOPBACK)
})

test('withLoopbackNoProxy merges every case variant, trims and deduplicates entries, and keeps proxy settings', () => {
  const input = {
    NO_PROXY: 'corp.example, 10.0.0.0/8,,CORP.example',
    no_proxy: 'internal.example,localhost',
    No_Proxy: '192.0.2.1 , example.org',
    HTTP_PROXY: 'http://proxy.example:8080',
    https_proxy: 'http://secure-proxy.example:8080',
  }
  const before = { ...input }
  const env = withLoopbackNoProxy(input, { platform: 'linux' })
  const merged = 'corp.example,10.0.0.0/8,internal.example,localhost,192.0.2.1,example.org,127.0.0.1,::1,[::1]'
  assert.equal(env.NO_PROXY, merged)
  assert.equal(env.no_proxy, merged)
  assert.equal(Object.hasOwn(env, 'No_Proxy'), false)
  assert.equal(env.HTTP_PROXY, 'http://proxy.example:8080')
  assert.equal(env.https_proxy, 'http://secure-proxy.example:8080')
  assert.deepEqual(input, before)
})

test('withLoopbackNoProxy does not duplicate loopback entries that only differ in case', () => {
  const env = withLoopbackNoProxy({ No_Proxy: 'LOCALHOST,127.0.0.1' }, { platform: 'linux' })
  assert.equal(env.NO_PROXY, 'LOCALHOST,127.0.0.1,::1,[::1]')
})

test('withLoopbackNoProxy emits exactly one case spelling on win32', () => {
  const env = withLoopbackNoProxy({ NO_PROXY: 'corp.example', no_proxy: 'internal.example' }, { platform: 'win32' })
  const keys = Object.keys(env).filter(key => key.toUpperCase() === 'NO_PROXY')
  assert.deepEqual(keys, ['NO_PROXY'])
  assert.equal(env.NO_PROXY, 'corp.example,internal.example,127.0.0.1,localhost,::1,[::1]')
  assert.equal(env.no_proxy, undefined)
})

test('withLoopbackNoProxy keeps wildcard * intact without appending loopback entries', () => {
  for (const input of [{ NO_PROXY: '*' }, { no_proxy: ' * ' }, { NO_PROXY: 'corp.example *' }]) {
    const env = withLoopbackNoProxy(input, { platform: 'linux' })
    assert.equal(env.NO_PROXY, '*')
    assert.equal(env.no_proxy, '*')
  }
})

test('withLoopbackNoProxy splits whitespace-separated entries and ignores null/undefined values', () => {
  const env = withLoopbackNoProxy({ NO_PROXY: '127.0.0.1 localhost\tcorp.example', no_proxy: null, No_Proxy: undefined }, { platform: 'linux' })
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost,corp.example,::1,[::1]')
  assert.equal(env.no_proxy, env.NO_PROXY)
})

async function waitForFile(path) {
  for (let i = 0; i < 1000; i++) {
    if (existsSync(path)) return
    await delay(10)
  }
  throw new Error(`env record did not appear: ${path}`)
}

function engineFor(kind, spec) {
  if (kind === 'codex') return new CodexEngine('local-codex-cli', spec, { findExecutable: path => path })
  if (kind === 'claude') return new ClaudeEngine('local-claude-code', spec, { findExecutable: path => path })
  return new AcpEngine('local-acp-fake', spec, { findExecutable: path => path })
}

async function captureSpawnEnv(t, kind) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-${kind}-env-`))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  const recordPath = join(dir, 'env.json')
  const engine = engineFor(kind, {
    name: kind,
    kind,
    command: process.execPath,
    args: [RECORD_ENV, recordPath],
    env: {
      ENGINE_MARKER: kind,
      HTTP_PROXY: 'http://proxy.example:8080',
      HTTPS_PROXY: 'http://secure-proxy.example:8080',
      ALL_PROXY: 'socks5://socks.example:1080',
      No_Proxy: 'corp.example',
    },
  })
  const starting = kind === 'claude' ? engine.open('s1', { cwd: dir }) : engine.ensure()
  starting.catch(() => {})
  await waitForFile(recordPath)
  await Promise.resolve(engine.close()).catch(() => {})
  return JSON.parse(readFileSync(recordPath, 'utf8'))
}

test('codex, claude, and acp spawn with loopback bypasses while preserving explicit proxy env', async (t) => {
  for (const kind of ['codex', 'claude', 'acp']) {
    const env = await captureSpawnEnv(t, kind)
    const keys = Object.keys(env).filter(key => key.toUpperCase() === 'NO_PROXY')
    assert.ok(keys.length > 0, `${kind} has a NO_PROXY spelling`)
    if (process.platform === 'win32') assert.equal(keys.length, 1, `${kind} has no case-duplicate NO_PROXY on Windows`)
    else {
      assert.ok(keys.includes('NO_PROXY'), `${kind} has uppercase NO_PROXY on POSIX`)
      assert.ok(keys.includes('no_proxy'), `${kind} has lowercase no_proxy on POSIX`)
    }
    const merged = env[keys[0]]
    for (const key of keys) assert.equal(env[key], merged, `${kind} ${key} matches the merged bypass list`)
    const entries = merged.split(',')
    assert.ok(entries.includes('corp.example'), `${kind} keeps the configured bypass`)
    for (const entry of LOOPBACK_NO_PROXY_ENTRIES) assert.ok(entries.includes(entry), `${kind} bypasses ${entry}`)
    assert.equal(env.HTTP_PROXY, 'http://proxy.example:8080', `${kind} keeps HTTP_PROXY`)
    assert.equal(env.HTTPS_PROXY, 'http://secure-proxy.example:8080', `${kind} keeps HTTPS_PROXY`)
    assert.equal(env.ALL_PROXY, 'socks5://socks.example:1080', `${kind} keeps ALL_PROXY`)
    assert.equal(env.ENGINE_MARKER, kind, `${kind} keeps unrelated engine env`)
  }
})
