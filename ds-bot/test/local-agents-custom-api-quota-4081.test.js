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
    cancel() {},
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
    compact: Proto.compact,
    closeSession: Proto.closeSession,
    close: Proto.close,
    forget: Proto.forget,
    abortSession: Proto.abortSession,
    readRateLimits: Proto.readRateLimits,
  }
  let seq = 0
  Proto.open = async function open(_sessionId, opts) {
    const sess = makeFakeSession(this.route, ++seq)
    if (opts?.customProvider !== undefined) {
      sess.customProvider = opts.customProvider
      this.lastCustomProvider = opts.customProvider
    }
    if (typeof opts?.cwd === 'string' && opts.cwd !== '') {
      sess.quotaCwd = opts.cwd
      this.lastQuotaCwd = opts.cwd
    }
    if (opts?.resumeId) {
      sess.acpSessionId = opts.resumeId
      sess.cliSessionId = opts.resumeId
      sess.resumed = true
    }
    handler.onOpen?.(this, sess, opts)
    return sess
  }
  Proto.prompt = async function prompt(session, blocks, opts) {
    await handler.onPrompt(this, session, blocks, opts)
  }
  if (handler.onCompact !== undefined) {
    Proto.compact = function compact(session, opts) {
      return handler.onCompact(this, session, opts)
    }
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
  version = '9.9.9',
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
    probeVersion: async () => ({ ok: true, version }),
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

test('Hot-flipping ~/.claude/settings.json while Session A is active retires driver without aborting Session A and closes once drained', async (t) => {
  const closedDrivers = []
  let releaseTurnA
  const turnAStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, ClaudeEngine.prototype, {
      async onPrompt(engine, session, blocks) {
        const promptText = blocks?.[0]?.text ?? ''
        if (promptText.includes('turn-a')) {
          resolve(engine)
          await new Promise((done) => { releaseTurnA = done })
        }
        session.push({ type: 'text', text: `ok-${promptText}` })
        session.push({ type: 'done' })
      },
      onClose(engine) {
        closedDrivers.push(engine)
      },
    })
  })

  const { claudeHome, adapter } = await setupHost(t, {
    claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })

  const pA = collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'sess-a',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-a' }] }],
  }))
  const driverA = await turnAStarted

  // Flip user settings.json to custom proxy while Session A is mid-turn, then start Session B.
  writeFresh(join(claudeHome, 'settings.json'), CUSTOM_CLAUDE_SETTINGS)
  const replyB = await collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'sess-b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-b' }] }],
  }))
  assert.match(replyB, /ok-.*turn-b/s)
  assert.equal(closedDrivers.includes(driverA), false, 'retired driverA must stay open while Session A is still running')

  releaseTurnA()
  const replyA = await pA
  assert.match(replyA, /ok-.*turn-a/s)

  // Closing Session A now drains driverA.
  await adapter.closeSession('sess-a', 'test-done')
  assert.equal(closedDrivers.includes(driverA), true, 'retired driverA must close once its last active holder exits')
})

test('Codex route configured via $CODEX_HOME/.env OPENAI_BASE_URL bypasses official meter and never fails over to official sibling', async (t) => {
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      if (calls.length === 1) {
        session.push({ type: 'error', error: Object.assign(new Error('429 proxy limit'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'dotenv-proxy-ok' })
      session.push({ type: 'done' })
    },
  })
  const { root, codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  writeFresh(join(codexHome, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:4000/v1\n')
  const officialSiblingDir = join(root, 'codex-official')
  mkdirSync(officialSiblingDir, { recursive: true })
  writeFresh(join(officialSiblingDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'official', baseRoute: 'local-codex-cli', name: 'Official', configDir: officialSiblingDir })
  await rt.localAgentsEndpoint('local-agents', {})

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, false)

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-env-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli'], 'dotenv proxy must not fail over to official sibling')

  const ok = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-env-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] }))
  assert.equal(ok, 'dotenv-proxy-ok')
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli'])
})

test('Claude project-level .claude/settings.json isolates proxy cwd from official cwd on the same route', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-repo-proxy-'))
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-repo-official-'))
  t.after(() => {
    rmSync(proxyRepo, { recursive: true, force: true })
    rmSync(officialRepo, { recursive: true, force: true })
  })
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.claude'), { recursive: true })
  writeFresh(join(proxyRepo, '.claude', 'settings.json'), CUSTOM_CLAUDE_SETTINGS)
  mkdirSync(join(officialRepo, '.git'), { recursive: true })

  const cwdBySession = { 'c-proxy': proxyRepo, 'c-official': officialRepo }
  const calls = []
  let proxyAttempts = 0
  const observedCustomFlags = {}
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    onOpen(_engine, session, opts) {
      observedCustomFlags[session.acpSessionId] = opts?.customProvider
    },
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      calls.push(promptText)
      if (promptText.includes('proxy-1')) {
        assert.equal(session.customProvider, true, 'adapter must pass customProvider:true for project-proxy cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
        proxyAttempts += 1
        session.push({ type: 'error', error: Object.assign(new Error('429 project proxy'), { status: 429 }) })
        return
      }
      if (promptText.includes('official-1')) {
        assert.equal(session.customProvider, false, 'adapter must pass customProvider:false for official cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
      }
      session.push({ type: 'text', text: promptText.includes('proxy-2') ? 'ok-proxy-2' : 'ok-official-1' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, {
    claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? officialRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? officialRepo } } })

  // Project-proxy session's 429 and live rate_limit_event must not cool official session.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(proxyAttempts, 1)

  const officialList = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(officialList.detected.find(entry => entry.route === 'local-claude-code')?.cooldown, null)

  // Official session runs and hits its real exhausted rate_limit_event -> pre-blocks itself only.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-1' }] }] })),
    'ok-official-1',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Project-proxy session still runs and does NOT clear official session's real cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-2' }] }] })),
    'ok-proxy-2',
  )
  assert.equal(
    (await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-claude-code')?.cooldown?.coolingDown,
    true,
    'project-level proxy turn must not wipe the official route cooldown',
  )
})

test('readLiveQuota refuses and evicts a stale custom-provider Codex peer after hot-flipping back to official', async (t) => {
  let staleReadCalls = 0
  let staleClosed = false
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      session.push({ type: 'text', text: 'proxy-turn-ok' })
      session.push({ type: 'done' })
    },
    onReadRateLimits() {
      staleReadCalls += 1
      return exhaustedCodexPayload()
    },
    onClose() {
      staleClosed = true
    },
  })
  const { codexHome, adapter } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  // Seed adapter.engines with a warm custom-provider CodexEngine (as readLiveQuota inspects adapter.engines).
  const staleDriver = adapter.engine('local-codex-cli')
  assert.ok(staleDriver)
  assert.equal(adapter.engines.get('local-codex-cli'), staleDriver)
  assert.equal(adapter.engineSpecs.get('local-codex-cli')?.customProvider, true)

  // Even while still custom, readLiveQuota must refuse a custom-provider driver.
  assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
  assert.equal(staleReadCalls, 0)

  // Flip config.toml back to official OpenAI while the stale custom driver sits idle in adapter.engines.
  writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
  assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
  assert.equal(staleReadCalls, 0, 'readLiveQuota must never query the stale custom-provider peer')
  assert.equal(adapter.engines.has('local-codex-cli'), false, 'stale custom-provider driver must be evicted')
  assert.equal(staleClosed, true, 'idle stale custom-provider driver must be closed immediately')
})

test('local-agent-refresh drops lastGood official quota after hot flip to custom provider', async (t) => {
  let readCount = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'seeded' })
      session.push({ type: 'done' })
    },
    onReadRateLimits() {
      readCount += 1
      throw new Error('rate limit probe failed')
    },
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  // Seed official lastGood snapshot via live telemetry.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-lastgood', messages: [{ role: 'user', content: [{ type: 'text', text: 'seed' }] }] })),
    'seeded',
  )
  assert.equal((await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-codex-cli')?.quota?.status, 'ok')

  // Flip to custom provider and run local-agent-refresh without calling local-agent-quota.
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  // Flip back to official; a failing read must NOT resurrect the stale pre-custom lastGood snapshot.
  writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
  const res = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  assert.notEqual(res.status, 'ok', 'stale pre-custom lastGood snapshot must have been dropped by local-agent-refresh')
  assert.ok(readCount >= 0)
})

test('Codex project-scoped .codex/config.toml isolates trusted proxy cwd from official cwd (pre-0.129.0) and enforces >=0.129.0 denylist', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-proj-proxy-'))
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-proj-official-'))
  t.after(() => {
    rmSync(proxyRepo, { recursive: true, force: true })
    rmSync(officialRepo, { recursive: true, force: true })
  })
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.codex'), { recursive: true })
  writeFresh(join(proxyRepo, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)
  mkdirSync(join(officialRepo, '.git'), { recursive: true })

  const cwdBySession = { 'x-proxy': proxyRepo, 'x-official': officialRepo }
  const observedOpenFlags = {}
  let proxyAttempts = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(_engine, session, opts) {
      observedOpenFlags[session.quotaCwd] = opts?.customProvider
    },
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      if (promptText.includes('proxy-1')) {
        assert.equal(session.customProvider, true, 'adapter must pass customProvider:true for Codex project-proxy cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload(), { customProvider: session.customProvider, cwd: session.quotaCwd })
        proxyAttempts += 1
        session.push({ type: 'error', error: Object.assign(new Error('429 project proxy'), { status: 429 }) })
        return
      }
      if (promptText.includes('official-1')) {
        assert.equal(session.customProvider, false, 'adapter must pass customProvider:false for Codex official cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload(), { customProvider: session.customProvider, cwd: session.quotaCwd })
      }
      session.push({ type: 'text', text: promptText.includes('proxy-2') ? 'codex-proxy-2' : 'codex-official-1' })
      session.push({ type: 'done' })
    },
  })

  const userToml = `model_provider = "openai"
[projects.${JSON.stringify(proxyRepo)}]
trust_level = "trusted"
`
  const { adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    version: 'codex-cli 0.128.0',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? officialRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? officialRepo } } })

  // Project-proxy 429 and live telemetry must not cool the official route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(proxyAttempts, 1)
  assert.equal(observedOpenFlags[proxyRepo], true)
  assert.equal((await rt.localAgentsEndpoint('local-agents', {})).detected.find(e => e.route === 'local-codex-cli')?.cooldown, null)

  // Official cwd records its real exhausted meter and pre-blocks itself only.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-1' }] }] })),
    'codex-official-1',
  )
  assert.equal(observedOpenFlags[officialRepo], false)
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Project-proxy cwd still dispatches and does not clear official cwd's cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-2' }] }] })),
    'codex-proxy-2',
  )
  assert.equal(
    (await rt.localAgentsEndpoint('local-agents', {})).detected.find(e => e.route === 'local-codex-cli')?.cooldown?.coolingDown,
    true,
  )
})

test('Codex inverse project config (global custom + trusted project official) keeps official cooldown protection without custom turns wiping it', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-inv-official-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-inv-custom-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'inv-official': officialRepo, 'inv-custom': customRepo }
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      calls.push({ text: promptText, customProvider: session.customProvider, cwd: session.quotaCwd })
      if (promptText.includes('off-429')) {
        assert.equal(session.customProvider, false)
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit'), { status: 429 }) })
        return
      }
      assert.equal(session.customProvider, true)
      session.push({ type: 'text', text: 'custom-ok' })
      session.push({ type: 'done' })
    },
  })

  const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
  const { adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    version: 'codex-cli 0.128.0',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // Project-official turn hits 429 -> arms official cooldown even though global config is custom.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )

  // A custom-cwd turn on the same route runs cleanly and must NOT clear the project-official cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-custom', messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-1' }] }] })),
    'custom-ok',
  )

  // Subsequent project-official turn is pre-blocked without dispatching another CLI turn.
  const callsBefore = calls.length
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls.length, callsBefore, 'project-official turn must be pre-blocked by its armed official cooldown')
})

test('Codex >= 0.129.0 ignores denylisted project model_provider in host stream classification', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-deny-'))
  t.after(() => rmSync(proxyRepo, { recursive: true, force: true }))
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.codex'), { recursive: true })
  writeFresh(join(proxyRepo, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)

  let calls = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      calls += 1
      assert.equal(session.customProvider, false, 'Codex >= 0.129.0 strips project model_provider via denylist')
      session.push({ type: 'error', error: Object.assign(new Error('429 official'), { status: 429 }) })
    },
  })

  const { adapter, rt } = await setupHost(t, {
    codexConfig: `model_provider = "openai"\n[projects.${JSON.stringify(proxyRepo)}]\ntrust_level = "trusted"\n`,
    version: 'codex-cli 0.179.0',
  })
  rt.sessionFolder = () => proxyRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: proxyRepo } } })

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'deny-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'deny-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 1, 'second turn must be pre-blocked because >= 0.129.0 stays on official OpenAI')
})

test('Claude inverse project config (global custom + project official) retains official cooldown protection', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-claude-inv-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-claude-inv-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.claude'), { recursive: true })
  writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
  }))
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'cl-off': officialRepo, 'cl-cust': customRepo }
  let officialCalls = 0
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      if (promptText.includes('off-1')) {
        officialCalls += 1
        assert.equal(session.customProvider, false)
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: false, cwd: officialRepo })
        session.push({ type: 'text', text: 'claude-off-1' })
        session.push({ type: 'done' })
        return
      }
      assert.equal(session.customProvider, true)
      session.push({ type: 'text', text: 'claude-cust-ok' })
      session.push({ type: 'done' })
    },
  })

  const { adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-1' }] }] })),
    'claude-off-1',
  )
  // Custom-cwd turn runs freely without clearing the official-cwd live exhausted state.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-cust', messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-1' }] }] })),
    'claude-cust-ok',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 1)
})

test('CodexEngine.onNotice forwards per-thread customProvider and cwd metadata on account/rateLimits/updated', () => {
  const received = []
  const engine = new CodexEngine('local-codex-cli', ENGINES['local-codex-cli'], {
    onQuotaUpdate: (route, payload, meta) => received.push({ route, payload, meta }),
  })
  const thread = engine.threadFor('s-meta')
  thread.threadId = 'thr-1'
  thread.customProvider = true
  thread.quotaCwd = '/tmp/proj-proxy'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-proxy'

  const payload = exhaustedCodexPayload()
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0], {
    route: 'local-codex-cli',
    payload,
    meta: { customProvider: true, cwd: '/tmp/proj-proxy' },
  })
})

test('formatQuotaExhausted ignores official sibling cooldowns for a custom route', async (t) => {
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'error', error: Object.assign(new Error('429 official'), { status: 429 }) })
    },
  })
  const { root, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  const proxyDir = join(root, 'codex-proxy-fmt')
  mkdirSync(proxyDir, { recursive: true })
  writeFresh(join(proxyDir, 'config.toml'), CUSTOM_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: proxyDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // Arm a long cooldown on the official route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'fmt-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // formatQuotaExhausted called for the custom profile must not leak the official route's reset timer.
  const msg = adapter.deps.formatQuotaExhausted('local-codex-cli@proxy', {
    triedRoutes: new Set(['local-codex-cli@proxy']),
    error: new Error('proxy 429'),
  })
  assert.doesNotMatch(msg, /resets in|try again in|retry/i, `custom route message leaked official reset timer: ${msg}`)
})

test('readRouteQuota re-checks custom provider state after awaiting an in-flight probe', async (t) => {
  let releaseLiveProbe
  const liveProbeStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, CodexEngine.prototype, {
      async onPrompt(_engine, session) {
        session.push({ type: 'text', text: 'ok' })
        session.push({ type: 'done' })
      },
      async onReadRateLimits() {
        resolve()
        await new Promise((done) => { releaseLiveProbe = done })
        return exhaustedCodexPayload()
      },
    })
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  // Seed a warm official driver so readRouteQuota awaits onReadRateLimits(), then flip to custom mid-probe.
  const warmDriver = adapter.engine('local-codex-cli')
  assert.ok(warmDriver)
  const quotaPromise = rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  await liveProbeStarted
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
  releaseLiveProbe()
  const afterFlip = await quotaPromise
  assert.equal(afterFlip.status, 'unsupported')
  assert.equal(afterFlip.unsupportedReason, 'custom-provider')
})

test('ask() hot-flip from custom to official mid-flight does not poison official cooldown when collect(side) sees 429', async (t) => {
  let attempt = 0
  let codexHomeRef
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      attempt += 1
      if (attempt === 1) {
        assert.equal(session.customProvider, true, 'ask() started under custom provider')
        // User edits config.toml back to official while ask() is in flight, before the custom 429 arrives inside collect(side).
        writeFresh(join(codexHomeRef, 'config.toml'), OFFICIAL_CODEX_TOML)
        session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 }) })
        return
      }
      assert.equal(session.customProvider, false, 'subsequent ask() must run under official provider')
      session.push({ type: 'text', text: 'official-ask-ok' })
      session.push({ type: 'done' })
    },
  })
  const { codexHome, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })
  codexHomeRef = codexHome

  await assert.rejects(
    () => rt.localAgentAsk('s-ask-flip', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p1' }),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown, null, 'custom-started ask() 429 inside collect(side) must not poison official cooldown after hot-flip')

  const reply = await rt.localAgentAsk('s-ask-flip', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p2' })
  assert.equal(reply, 'official-ask-ok')
  assert.equal(attempt, 2)
})

test('compact() and note() on global-custom + project-official workspace hitting LOCAL_AGENT_QUOTA inside collect(live) arm official cooldown', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-maint-official-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-maint-custom-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const runScenario = async (st, kind) => {
    const cwdBySession = { [`maint-${kind}`]: officialRepo, [`cust-${kind}`]: customRepo }
    let officialDispatches = 0
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialDispatches += 1
        if (text.includes('handoff-note-429')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit'), { status: 429 }) })
          return
        }
        session.push({ type: 'text', text: session.quotaCwd === officialRepo ? 'official-warm' : 'custom-ok' })
        session.push({ type: 'done' })
      },
      onCompact(_engine, session, { beforeDispatch, onDispatch } = {}) {
        beforeDispatch?.(true)
        onDispatch?.()
        session.push({ type: 'error', error: Object.assign(new Error('429 official compact limit'), { status: 429 }) })
        return true
      },
    })

    const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
    const { adapter, rt } = await setupHost(st, {
      codexConfig: userToml,
      version: 'codex-cli 0.128.0',
    })
    rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

    // Warm up the project-official session so maintain() runs on live with cwd = officialRepo, customProvider = false.
    assert.equal(
      await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `maint-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'warm' }] }] })),
      'official-warm',
    )
    assert.equal(officialDispatches, 1)

    // Hit LOCAL_AGENT_QUOTA inside collect(live, ...) via compact() or note().
    if (kind === 'compact') {
      await assert.rejects(
        () => rt.localAgentCompact(`maint-${kind}`),
        err => err.code === 'LOCAL_AGENT_QUOTA',
      )
    } else {
      await assert.rejects(
        () => rt.localAgentNote(`maint-${kind}`, 'handoff-note-429'),
        err => err.code === 'LOCAL_AGENT_QUOTA',
      )
      assert.equal(officialDispatches, 2)
    }

    // Custom-cwd turn still runs freely without clearing the armed project-official cooldown.
    assert.equal(
      await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `cust-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'custom-turn' }] }] })),
      'custom-ok',
    )

    // Next project-official turn must be pre-blocked without dispatching another CLI turn.
    const dispatchesBefore = officialDispatches
    await assert.rejects(
      () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `maint-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'after-maint' }] }] })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(officialDispatches, dispatchesBefore, `${kind}() quota error in collect(live) must arm official cooldown`)
  }

  await t.test('compact()', st => runScenario(st, 'compact'))
  await t.test('note()', st => runScenario(st, 'note'))
})

test('CodexEngine threadless account/rateLimits/updated fails closed on mixed custom/official threads and passes official cwd when all threads are official', async (t) => {
  const received = []
  const engine = new CodexEngine('local-codex-cli', ENGINES['local-codex-cli'], {
    onQuotaUpdate: (route, payload, meta) => received.push({ route, payload, meta }),
  })
  const payload = exhaustedCodexPayload()

  // 1) Custom thread opened first, official thread opened second (overwriting lastCustomProvider=false, lastQuotaCwd='/official').
  const customThread = engine.threadFor('s-custom')
  customThread.threadId = 'thr-custom'
  customThread.customProvider = true
  customThread.quotaCwd = '/tmp/proj-custom'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-custom'

  const officialThread = engine.threadFor('s-official')
  officialThread.threadId = 'thr-official'
  officialThread.customProvider = false
  officialThread.quotaCwd = '/tmp/proj-official'
  engine.lastCustomProvider = false
  engine.lastQuotaCwd = '/tmp/proj-official'

  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].meta, { customProvider: true }, 'mixed threads must fail closed as customProvider:true')

  // 2) A mid-open official thread with threadId === undefined must NOT be spuriously matched by a threadless notice.
  const openingOfficial = engine.threadFor('s-opening')
  openingOfficial.threadId = undefined
  openingOfficial.customProvider = false
  openingOfficial.quotaCwd = '/tmp/proj-opening'
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 2)
  assert.deepEqual(received[1].meta, { customProvider: true }, 'threadless notice must not match threadId:undefined entry')

  // 3) Explicit threadId on notification still attributes directly to that official thread.
  engine.onNotice('account/rateLimits/updated', { ...payload, threadId: 'thr-official' })
  assert.equal(received.length, 3)
  assert.deepEqual(received[2].meta, { customProvider: false, cwd: '/tmp/proj-official' })

  // 4) Once custom thread dies, remaining active threads are all official — must emit customProvider:false + active official cwd
  // even if lastCustomProvider/lastQuotaCwd still pointed at the dead custom thread.
  customThread.dead = true
  openingOfficial.threadId = 'thr-opening'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-custom'
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 4)
  assert.deepEqual(received[3].meta, { customProvider: false, cwd: '/tmp/proj-opening' })

  // 5) End-to-end host check: shared CodexEngine with mixed threads never ingests threadless exhausted payload into official quotaProbes.
  const { adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML, version: 'codex-cli 0.128.0' })
  const shared = adapter.engine('local-codex-cli')
  const tCustom = shared.threadFor('host-custom')
  tCustom.threadId = 'host-thr-custom'
  tCustom.customProvider = true
  tCustom.quotaCwd = '/tmp/host-custom'
  const tOfficial = shared.threadFor('host-official')
  tOfficial.threadId = 'host-thr-official'
  tOfficial.customProvider = false
  tOfficial.quotaCwd = '/tmp/host-official'
  shared.lastCustomProvider = false
  shared.lastQuotaCwd = '/tmp/host-official'

  shared.onNotice('account/rateLimits/updated', exhaustedCodexPayload())
  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.quota, null, 'mixed-thread threadless notification must never enter official quotaProbes')
  assert.equal(codex.cooldown, null, 'mixed-thread threadless notification must never arm official passive cooldown')
})

test('onQuotaHealthy on global-custom + project-official route preserves projectOfficialCooldownRoutes while passive quotaProbes cooldown is active', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-passive-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-passive-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.claude'), { recursive: true })
  writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
  }))
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'off-a': officialRepo, 'off-b': officialRepo, 'cust-c': customRepo }
  let releaseTurnA
  let officialCalls = 0
  const turnAStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, ClaudeEngine.prototype, {
      async onPrompt(engine, session, blocks) {
        const promptText = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialCalls += 1
        if (promptText.includes('turn-a')) {
          resolve()
          await new Promise((done) => { releaseTurnA = done })
          session.push({ type: 'text', text: 'turn-a-ok' })
          session.push({ type: 'done' })
          return
        }
        if (promptText.includes('turn-b')) {
          // Concurrent Turn B receives a live depleted official rate-limit event (passive cooldown, no runtime cooldown/generation bump).
          engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: false, cwd: officialRepo })
          session.push({ type: 'text', text: 'turn-b-ok' })
          session.push({ type: 'done' })
          return
        }
        session.push({ type: 'text', text: 'custom-ok' })
        session.push({ type: 'done' })
      },
    })
  })

  const { adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // 1) Start Turn A on project-official workspace (quotaEpoch = 0) and hold it in flight.
  const turnAPromise = collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'off-a',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-a' }] }],
  }))
  await turnAStarted

  // 2) Concurrent Turn B receives depleted live official rate-limit telemetry -> arms passive cooldown in quotaProbes
  // and protects route in projectOfficialCooldownRoutes.
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'off-b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-b' }] }],
    })),
    'turn-b-ok',
  )

  // 3) Earlier Turn A now finishes cleanly and triggers onQuotaHealthy(route, { generation: 0, customProvider: false, cwd: officialRepo }).
  // Passive quotaProbes cooldown is still active, so projectOfficialCooldownRoutes must NOT be cleared.
  releaseTurnA()
  assert.equal(await turnAPromise, 'turn-a-ok')
  assert.equal(officialCalls, 2)

  // 4) Both readRouteQuota() and a custom-cwd turn check projectOfficialCooldownRoutes; neither may wipe the passive cooldown.
  const quotaRes = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
  assert.equal(quotaRes.unsupportedReason, 'custom-provider')
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'cust-c',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'custom-turn' }] }],
    })),
    'custom-ok',
  )

  // 5) Next project-official turn must remain pre-blocked by the passive cooldown without dispatching another CLI turn.
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'off-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-after' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 2, 'passive official cooldown must remain intact after Turn A onQuotaHealthy + readRouteQuota + custom turn')
})
