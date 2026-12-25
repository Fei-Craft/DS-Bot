import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { fakeContext } from './fake-ctx.js'

const CUSTOM_CODEX_TOML = `model_provider = "custom"

[model_providers.custom]
name = "ThirdParty"
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = false
`
const OFFICIAL_CODEX_TOML = 'model_provider = "openai"\n'
const CUSTOM_CLAUDE_SETTINGS = JSON.stringify({
  env: {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'third-party-token',
  },
})
const OFFICIAL_CLAUDE_SETTINGS = JSON.stringify({ env: {} })

let mtimeTick = 0
function writeFresh(file, content) {
  writeFileSync(file, content)
  mtimeTick += 2
  const stamp = new Date(Date.now() + mtimeTick * 1000)
  utimesSync(file, stamp, stamp)
}

function makeShim(root, name) {
  const file = join(root, `${name}.mjs`)
  writeFileSync(file, '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 })
  chmodSync(file, 0o755)
  if (process.platform === 'win32') {
    const cmd = `${file}.cmd`
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
    return cmd
  }
  return file
}

function withProcessEnv(t, env) {
  const backup = {}
  for (const key of Object.keys(env)) backup[key] = process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
}

async function collectText(iterable) {
  let out = ''
  for await (const chunk of iterable) {
    if (chunk?.type === 'text' && typeof chunk.text === 'string') out += chunk.text
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
  }
  return out
}

function makeFakeSession(route, seq) {
  const events = []
  const waiters = []
  return {
    acpSessionId: `${route}-sess-${seq}`,
    cliSessionId: `${route}-cli-${seq}`,
    dead: false,
    push(event) {
      const w = waiters.shift()
      if (w !== undefined) w(event)
      else events.push(event)
    },
    next() {
      return events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))
    },
  }
}

function patchPrototypeEngine(t, Proto, handler) {
  const saved = {
    open: Proto.open,
    prompt: Proto.prompt,
    closeSession: Proto.closeSession,
    close: Proto.close,
    forget: Proto.forget,
    abortSession: Proto.abortSession,
    readRateLimits: Proto.readRateLimits,
  }
  let seq = 0
  Proto.open = async function open(_sessionId, opts) {
    const sess = makeFakeSession(this.route, ++seq)
    if (opts?.resumeId) {
      sess.acpSessionId = opts.resumeId
      sess.cliSessionId = opts.resumeId
      sess.resumed = true
    }
    handler.onOpen?.(this, sess)
    return sess
  }
  Proto.prompt = async function prompt(session, blocks, opts) {
    await handler.onPrompt(this, session, blocks, opts)
  }
  Proto.closeSession = async function closeSession(session) {
    session.dead = true
    handler.onCloseSession?.(this, session)
  }
  Proto.close = async function close() {
    handler.onClose?.(this)
  }
  Proto.forget = function forget() {}
  Proto.abortSession = function abortSession() {}
  if (Proto === CodexEngine.prototype) {
    Proto.readRateLimits = async function readRateLimits() {
      return handler.onReadRateLimits?.(this)
    }
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete Proto[k]
      else Proto[k] = v
    }
  })
}

async function setupHost(t, {
  codexConfig,
  claudeSettings,
  profiles = [],
  bots = {},
  signInMap = {},
  engineKey = 'local-codex-cli',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4081-host-'))
  const home = join(root, 'bot-home')
  const codexHome = join(root, 'codex-home')
  const claudeHome = join(root, 'claude-home')
  mkdirSync(home, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(claudeHome, { recursive: true })
  if (codexConfig !== undefined) writeFresh(join(codexHome, 'config.toml'), codexConfig)
  if (claudeSettings !== undefined) writeFresh(join(claudeHome, 'settings.json'), claudeSettings)

  withProcessEnv(t, { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, OPENAI_BASE_URL: undefined })

  const savedEngines = {}
  const keys = Array.isArray(engineKey) ? engineKey : [engineKey]
  for (const key of keys) {
    savedEngines[key] = ENGINES[key]
    const shim = makeShim(root, key)
    ENGINES[key] = { ...ENGINES[key], command: shim, commands: [shim] }
  }
  t.after(() => {
    for (const [key, val] of Object.entries(savedEngines)) ENGINES[key] = val
  })

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  let capturedAdapter
  const origRegister = llm.registerAdapter.bind(llm)
  llm.registerAdapter = (routes, adapter, opts) => {
    capturedAdapter = adapter
    return origRegister(routes, adapter, opts)
  }
  const ctx = fakeContext({ services: { llm } })
  const realEffect = ctx.effect?.bind(ctx)
  ctx.effect = (fn, label) => (realEffect ? realEffect(fn, label) : fn())

  const saves = []
  const rt = {
    ctx,
    home,
    state: {
      bots,
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles, retiredProfiles: [], sessions: {} },
    },
    save: async () => { saves.push(Date.now()) },
    catalog: async () => [],
    teamTools: [],
    selfOf: () => undefined,
    botOf: id => bots[id],
    roomOf: () => undefined,
    groupOwners: new Map(),
    permissionCatalog: () => ({ defaultPreset: 'workspace-write' }),
    isBotSession: () => true,
    teamFolder: () => root,
  }
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  installLocalAgents(rt, {
    probeVersion: async () => ({ ok: true, version: '9.9.9' }),
    probeSignIn: async (_exe, _check, opts) => {
      const dir = opts?.extraEnv?.CODEX_HOME ?? opts?.extraEnv?.CLAUDE_CONFIG_DIR
      if (dir && Object.hasOwn(signInMap, dir)) return signInMap[dir]
      return true
    },
  })
  await rt.localAgentsEndpoint('local-agents', {})
  assert.ok(capturedAdapter, 'installLocalAgents must register LocalAgentAdapter')
  return { root, home, codexHome, claudeHome, llm, adapter: capturedAdapter, rt, saves }
}

const exhaustedCodexPayload = (futureEpochSec = Math.floor(Date.now() / 1000) + 3600) => ({
  rateLimits: {
    limitId: 'codex',
    planType: 'plus',
    primary: { usedPercent: 100, resetsAt: futureEpochSec, windowDurationMins: 300 },
  },
})

const exhaustedClaudeEvent = (futureEpochMs = Date.now() + 3_600_000) => ({
  rateLimitType: 'five_hour',
  utilization: 1,
  resetsAt: futureEpochMs,
})

test('Codex custom API route ignores exhausted official meter (100% + future resetAt) and dispatches every turn (#4081)', async (t) => {
  const calls = []
  let capturedOnQuotaUpdate
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(engine) { capturedOnQuotaUpdate = engine.onQuotaUpdate },
    async onPrompt(engine, session) {
      calls.push(engine.route)
      // Simulate an exhausted official ChatGPT rateLimits push arriving during a custom-API turn.
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'ok-from-proxy' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  const reply1 = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
  assert.equal(reply1, 'ok-from-proxy')
  assert.equal(typeof capturedOnQuotaUpdate, 'function')
  capturedOnQuotaUpdate('local-codex-cli', exhaustedCodexPayload())

  const reply2 = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'again' }] }] }))
  assert.equal(reply2, 'ok-from-proxy')
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli'])

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, false)
  assert.equal(codex.quota, null)
  assert.equal(codex.cooldown, null)

  const quota = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(quota.status, 'unsupported')
  assert.equal(quota.unsupportedReason, 'custom-provider')

  const bulk = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true })
  assert.equal(Object.hasOwn(bulk.quotas, 'local-codex-cli'), false)
})

test('Codex proxy 429 surfaces honestly on the failing turn without arming cooldown that blocks subsequent stream() or ask() (#3926)', async (t) => {
  let attempt = 0
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      attempt += 1
      calls.push({ route: engine.route, attempt })
      if (attempt === 1 || attempt === 3) {
        session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: `recovered-${attempt}` })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Next stream turn must reach the proxy immediately instead of being pre-blocked.
  const recovered = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] }))
  assert.equal(recovered, 'recovered-2')

  // Same for ask() after a transient 429.
  await assert.rejects(
    () => rt.localAgentAsk('s-proxy', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p1' }),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  const askOk = await rt.localAgentAsk('s-proxy', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p2' })
  assert.equal(askOk, 'recovered-4')
  assert.equal(calls.length, 4)
})

test('Official direct Codex route still arms passive and active quota cooldowns', async (t) => {
  let calls = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls += 1
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'official-ok' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    'official-ok',
  )
  assert.equal(calls, 1)

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 1, 'official route must stay pre-blocked by exhausted meter')

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown?.coolingDown, true)
})

test('Switching a cooled route to custom API immediately unblocks only that exact route and leaves official sibling blocked', async (t) => {
  let calls = []
  let failOfficial = true
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      if (failOfficial) {
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
        session.push({ type: 'error', error: Object.assign(new Error('429 quota exceeded'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'after-switch' })
      session.push({ type: 'done' })
    },
  })
  const bots = {
    bProxy: { id: 'bProxy', name: 'ProxyBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } },
    bSibling: { id: 'bSibling', name: 'SiblingBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work' } },
  }
  const { root, codexHome, adapter, rt } = await setupHost(t, {
    codexConfig: OFFICIAL_CODEX_TOML,
    bots,
  })
  const workDir = join(root, 'codex-work')
  mkdirSync(workDir, { recursive: true })
  writeFresh(join(workDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: workDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // First turn exhausts both official global and official work sibling.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-sw', messages: [{ role: 'user', content: [{ type: 'text', text: 'fail' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Switch global config.toml to custom third-party API.
  failOfficial = false
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)

  const reply = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-sw', messages: [{ role: 'user', content: [{ type: 'text', text: 'retry' }] }] }))
  assert.equal(reply, 'after-switch')
  assert.equal(bots.bProxy.blocked, undefined, 'custom route must lift its own stale LOCAL_AGENT_QUOTA block')
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work', 'sibling official route block must stay untouched')
  const listAfter = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(listAfter.detected.find(entry => entry.route === 'local-codex-cli')?.cooldown, null)
  assert.equal(listAfter.profiles.find(entry => entry.route === 'local-codex-cli@work')?.cooldown?.coolingDown, true)
})

test('Official and custom-proxy Codex profiles are isolated from each other during failover', async (t) => {
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      session.push({ type: 'error', error: Object.assign(new Error('429 rate limit'), { status: 429 }) })
    },
  })
  const { root, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  const proxyDir = join(root, 'codex-proxy')
  mkdirSync(proxyDir, { recursive: true })
  writeFresh(join(proxyDir, 'config.toml'), CUSTOM_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: proxyDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // Official route hitting 429 must NOT fail over to custom proxy sibling.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-iso-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'official' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli'])

  // Custom proxy route hitting 429 must NOT fail over to official global route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli@proxy', model: 'default', sessionId: 's-iso-2', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli@proxy'])
})

test('Mid-turn config.toml flip attributes 429 and telemetry to the backend that started the turn, and idle flip recycles session', async (t) => {
  const opens = []
  let mode = 'proxy-fail'
  let capturedProxyUpdate
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(engine, session) {
      opens.push(session.acpSessionId)
      if (!capturedProxyUpdate) capturedProxyUpdate = engine.onQuotaUpdate
    },
    async onPrompt(engine, session) {
      if (mode === 'proxy-fail') {
        // Flip config.toml from custom -> official mid-turn before proxy 429 lands.
        writeFresh(join(codexHomeRef, 'config.toml'), OFFICIAL_CODEX_TOML)
        session.push({ type: 'error', error: Object.assign(new Error('429 proxy burst'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'official-still-healthy' })
      session.push({ type: 'done' })
    },
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })
  const codexHomeRef = codexHome

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-flip', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Stale telemetry from the proxy-started engine must not poison official cache.
  capturedProxyUpdate('local-codex-cli', exhaustedCodexPayload())

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown, null, 'proxy 429 started before config flip must not cool official route')
  assert.equal(codex.quota, null, 'proxy-started engine telemetry must not enter official quota cache')

  // Next turn runs on official and must succeed and recycle the old idle session.
  mode = 'official-ok'
  const ok = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-flip', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn2' }] }] }))
  assert.equal(ok, 'official-still-healthy')
  assert.equal(opens.length, 2, 'idle Codex session must recycle after provider flips between turns')
})

test('Claude Code with custom settings.json bypasses official rate_limit_event cooldown while official Claude retains protection', async (t) => {
  let calls = 0
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    async onPrompt(engine, session) {
      calls += 1
      engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent())
      if (calls === 2) {
        session.push({ type: 'error', error: Object.assign(new Error('429 custom endpoint'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: `claude-${calls}` })
      session.push({ type: 'done' })
    },
  })
  const { claudeHome, adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })

  // Custom settings.json: exhausted live event and 429 never pre-block follow-up turns.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }] })),
    'claude-1',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '3' }] }] })),
    'claude-3',
  )
  const customView = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-claude-code')
  assert.equal(customView.supportsQuota, false)
  assert.equal(customView.quota, null)
  assert.equal(customView.cooldown, null)
  const customQuota = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
  assert.equal(customQuota.unsupportedReason, 'custom-provider')

  // Switch back to official Claude settings: live exhausted event pre-blocks next turn.
  writeFresh(join(claudeHome, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '4' }] }] })),
    'claude-4',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '5' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 4, 'official Claude route must stay pre-blocked after live 100% rate_limit_event')
})
