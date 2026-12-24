// #3926: a Codex CLI pointed at a proxy-backed model (a custom `model_provider` in
// $CODEX_HOME/config.toml or a custom OPENAI_BASE_URL) serves no ChatGPT quota of its
// own. One transient 429 from that proxy is classified LOCAL_AGENT_QUOTA and locks a
// 5/15/30-minute in-memory cooldown, and a leftover exhausted ChatGPT OAuth reading in
// the same CODEX_HOME passively cools the route — in both cases the adapter refuses the
// next turn before the CLI runs, so a healthy proxy stays unreachable until a restart.
//
// This mounts the real host wiring (installLocalAgents → LocalAgentAdapter →
// CodexEngine → QuotaFailoverPool → QuotaProbes) over a fake Codex app-server and drives
// it through the LlmRuntime, so every assertion is about whether the CLI was reached.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

// The fake app-server: turns come from CODEX_FAKE_TURNS, the quota reading from
// CODEX_FAKE_LIMITS (absent = the proxy serves no account limits at all), and every
// turn it starts is appended to CODEX_FAKE_LEDGER.
const SHIM = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const turns = JSON.parse(process.env.CODEX_FAKE_TURNS ?? '[]')
const countFile = process.env.CODEX_FAKE_COUNT
const limits = process.env.CODEX_FAKE_LIMITS
const liveLimits = process.env.CODEX_FAKE_LIVE_LIMITS
const ledger = process.env.CODEX_FAKE_LEDGER
const write = message => process.stdout.write(JSON.stringify(message) + '\\n')
const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
const fail = (id, message) => write({ jsonrpc: '2.0', id, error: { code: -32000, message } })
const notice = (method, params) => write({ jsonrpc: '2.0', method, params })
let started = -1
let rest = ''
process.stdin.on('data', chunk => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    handle(message)
  }
})
function handle(message) {
  const { id, method, params = {} } = message
  if (method === 'initialize') return reply(id, { userAgent: 'fake-codex' })
  if (method === 'initialized') return
  if (method === 'account/rateLimits/read') {
    if (limits === undefined || limits === '') return fail(id, 'account limits are unavailable on this provider')
    return reply(id, { rateLimits: { limitId: 'codex', planType: 'plus', primary: JSON.parse(limits) } })
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    return reply(id, { thread: { id: params.threadId ?? 'th-proxy' } })
  }
  if (method === 'turn/start') {
    // A fresh CLI process continues the same script: the counter outlives the process.
    const prior = countFile === undefined ? 0 : Number(readFileSync(countFile, 'utf8').trim() || '0')
    started = Number.isFinite(prior) ? prior : 0
    if (countFile !== undefined) writeFileSync(countFile, String(started + 1))
    const step = turns[Math.min(started, Math.max(0, turns.length - 1))] ?? { text: 'proxy ok' }
    const text = (params.input ?? []).map(item => item.text ?? '').join('\\n')
    appendFileSync(ledger, JSON.stringify({ turn: started + 1, text: text.slice(0, 120) }) + '\\n')
    const turnId = 'turn-' + (started + 1)
    reply(id, { turn: { id: turnId } })
    const threadId = params.threadId
    setTimeout(() => {
      notice('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })
      if (step.error !== undefined) {
        notice('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message: step.error } } })
        return
      }
      notice('item/completed', { threadId, turnId, item: { id: 'msg', type: 'agentMessage', text: step.text } })
      notice('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      if (liveLimits !== undefined && liveLimits !== '') {
        // What a running Codex CLI pushes on its own: the ChatGPT account's limits.
        notice('account/rateLimits/updated', { rateLimits: { limitId: 'codex', planType: 'plus', primary: JSON.parse(liveLimits) } })
      }
    }, 5)
    return
  }
  if (method === 'turn/interrupt') return reply(id, {})
  if (id !== undefined) reply(id, {})
}
`

const PROXY_CONFIG = [
  'model_provider = "local-proxy"',
  '',
  '[model_providers.local-proxy]',
  'name = "Local proxy"',
  'base_url = "http://127.0.0.1:8080/v1"',
  'wire_api = "responses"',
  '',
].join('\n')

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function makeFakeCli(t, root) {
  const file = join(root, 'fake-codex.mjs')
  writeFileSync(file, SHIM, { mode: 0o755 })
  chmodSync(file, 0o755)
  return file
}

async function setupHost(t, { configToml, turns, limits, liveLimits } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-3926-'))
  const home = join(root, 'bot-home')
  const codexHome = join(root, 'codex-home')
  mkdirSync(home, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  if (configToml !== undefined) writeFileSync(join(codexHome, 'config.toml'), configToml)
  const ledger = join(root, 'turns.jsonl')
  writeFileSync(ledger, '')
  const cli = makeFakeCli(t, root)

  const saved = { ...ENGINES['local-codex-cli'] }
  ENGINES['local-codex-cli'] = { ...saved, command: cli, commands: [cli] }
  const savedEnv = {
    CODEX_HOME: process.env.CODEX_HOME,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    CODEX_FAKE_TURNS: process.env.CODEX_FAKE_TURNS,
    CODEX_FAKE_LIMITS: process.env.CODEX_FAKE_LIMITS,
    CODEX_FAKE_LIVE_LIMITS: process.env.CODEX_FAKE_LIVE_LIMITS,
    CODEX_FAKE_COUNT: process.env.CODEX_FAKE_COUNT,
    CODEX_FAKE_LEDGER: process.env.CODEX_FAKE_LEDGER,
  }
  process.env.CODEX_HOME = codexHome
  delete process.env.OPENAI_BASE_URL
  process.env.CODEX_FAKE_TURNS = JSON.stringify(turns ?? [{ text: 'proxy ok' }])
  process.env.CODEX_FAKE_LEDGER = ledger
  const counter = join(root, 'turn-count')
  writeFileSync(counter, '0')
  process.env.CODEX_FAKE_COUNT = counter
  if (limits === undefined) delete process.env.CODEX_FAKE_LIMITS
  else process.env.CODEX_FAKE_LIMITS = JSON.stringify(limits)
  if (liveLimits === undefined) delete process.env.CODEX_FAKE_LIVE_LIMITS
  else process.env.CODEX_FAKE_LIVE_LIMITS = JSON.stringify(liveLimits)

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  // The hooks the adapter reaches for while a turn runs; everything else is real.
  const rt = {
    ctx,
    home,
    warn: () => {},
    state: { bots: {}, rooms: {}, agents: {}, localAgents: { custom: [], profiles: [], retiredProfiles: [], sessions: {} } },
    save: async () => {},
    catalog: async () => [],
    teamTools: [],
    selfOf: id => id,
    botOf: () => undefined,
    roomOf: () => undefined,
    isBotSession: () => false,
    readOnly: () => undefined,
    load: async () => {},
    config: {},
    pastOwners: new Map(),
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    ownRequest: () => true,
    onAdopted: () => () => {},
  }
  t.after(async () => {
    ENGINES['local-codex-cli'] = saved
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  installLocalAgents(rt, { probeVersion: async () => ({ version: '9.9.9' }), probeSignIn: async () => null })
  // The initial scan is what registers the route on the LlmRuntime; a turn sent first
  // would report "no adapter registered" instead of exercising the quota path.
  await rt.localAgentsEndpoint('local-agents', {}).catch(() => undefined)
  const turnCount = () => readFileSync(ledger, 'utf8').split('\n').filter(Boolean).length
  return { rt, ctx, llm, codexHome, turnCount }
}

async function runTurn(llm, { sessionId, text }) {
  const out = { text: '', error: undefined, finish: undefined, failure: undefined }
  try {
    for await (const chunk of llm.stream({
      provider: 'local-codex-cli',
      model: 'deepseek-v4-pro',
      sessionId,
      messages: [user(`m-${sessionId}-${Date.now()}`, text)],
      tools: [],
      signal: AbortSignal.timeout(30_000),
    })) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'finish') {
        out.finish = chunk.reason
        out.failure = chunk.reason?.failure
      }
    }
  } catch (error) {
    out.error = error
  }
  return out
}

test('#3926 a transient proxy 429 does not block the next turn of the same route', async t => {
  const host = await setupHost(t, {
    configToml: PROXY_CONFIG,
    turns: [{ error: 'HTTP 429 Too Many Requests' }, { text: 'proxy ok' }],
  })
  const first = await runTurn(host.llm, { sessionId: 's-proxy', text: 'first turn' })
  assert.equal(first.failure?.code ?? first.error?.code, 'LOCAL_AGENT_QUOTA', 'the proxy 429 is classified as quota')
  assert.equal(host.turnCount(), 1)

  const second = await runTurn(host.llm, { sessionId: 's-proxy', text: 'second turn' })
  assert.equal(second.failure, undefined, `the next turn must not be refused before the CLI: ${second.failure?.code} ${second.failure?.message}`)
  assert.equal(second.error, undefined)
  assert.equal(host.turnCount(), 2, 'the second turn reaches the Codex CLI')
  assert.match(second.text, /proxy ok/)
})

test('#3926 an exhausted ChatGPT reading in the same CODEX_HOME does not cool a proxy route', async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60
  const host = await setupHost(t, {
    configToml: PROXY_CONFIG,
    turns: [{ text: 'proxy ok' }],
    limits: { usedPercent: 100, windowDurationMins: 300, resetsAt },
  })
  // Reading the quota is what latches the passive cooldown for a route without an account.
  await host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true }).catch(() => undefined)

  const turn = await runTurn(host.llm, { sessionId: 's-chatgpt', text: 'hello proxy' })
  assert.equal(turn.failure, undefined, `the proxy turn must not be refused: ${turn.failure?.code} ${turn.failure?.message}`)
  assert.equal(turn.error, undefined)
  assert.equal(host.turnCount(), 1, 'the turn reaches the Codex CLI')
  assert.match(turn.text, /proxy ok/)
})

test('#3926 an official route still fails fast on a real exhausted quota', async t => {
  const host = await setupHost(t, {
    // No custom model_provider and no OPENAI_BASE_URL: this is the real ChatGPT route.
    turns: [
      { error: 'HTTP 429 Too Many Requests: Usage limit exceeded; resets in 20m' },
      { text: 'should not run' },
    ],
  })
  const first = await runTurn(host.llm, { sessionId: 's-official', text: 'first turn' })
  assert.equal(first.failure?.code ?? first.error?.code, 'LOCAL_AGENT_QUOTA')

  const second = await runTurn(host.llm, { sessionId: 's-official', text: 'second turn' })
  assert.equal(second.failure?.code ?? second.error?.code, 'LOCAL_AGENT_QUOTA', 'an official quota exhaustion still fails fast')
  assert.equal(host.turnCount(), 1, 'no second request reaches the CLI')
})

// ---------------------------------------------------------------------------
// The other paths that read quota, and the config shapes that decide the route.
// ---------------------------------------------------------------------------

test('#3926 the helper ask() path also reaches a proxy route after a 429', async t => {
  const host = await setupHost(t, {
    configToml: PROXY_CONFIG,
    turns: [{ error: 'HTTP 429 Too Many Requests' }, { text: 'asked ok' }],
  })
  await runTurn(host.llm, { sessionId: 's-ask', text: 'warm the route' })
  assert.equal(host.turnCount(), 1)

  const answer = await host.rt.localAgentAsk('s-ask', { system: 'be brief', prompt: 'say asked ok' })
  assert.equal(host.turnCount(), 2, 'ask() reaches the CLI instead of being refused')
  assert.match(String(answer?.text ?? answer ?? ''), /asked ok/)
})

test('#3926 editing config.toml to a proxy clears an official cooldown on the next turn', async t => {
  const host = await setupHost(t, {
    turns: [{ error: 'HTTP 429 Too Many Requests: Usage limit exceeded; resets in 20m' }, { text: 'proxy ok' }],
  })
  // The route starts as the official one and earns a real cooldown.
  const first = await runTurn(host.llm, { sessionId: 's-hot', text: 'first' })
  assert.equal(first.failure?.code ?? first.error?.code, 'LOCAL_AGENT_QUOTA')
  const refused = await runTurn(host.llm, { sessionId: 's-hot', text: 'second' })
  assert.equal(refused.failure?.code ?? refused.error?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(host.turnCount(), 1)

  // Point the same CODEX_HOME at a proxy: the cooldown no longer describes the route.
  writeFileSync(join(host.codexHome, 'config.toml'), PROXY_CONFIG)
  const healed = await runTurn(host.llm, { sessionId: 's-hot', text: 'third' })
  assert.equal(healed.failure, undefined)
  assert.equal(healed.error, undefined)
  assert.equal(host.turnCount(), 2, 'the proxy route runs again without a restart')
})

test('#3926 a live ChatGPT rate-limit push does not cool a proxy route', async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60
  const host = await setupHost(t, {
    configToml: PROXY_CONFIG,
    turns: [{ text: 'first ok' }, { text: 'second ok' }],
    liveLimits: { usedPercent: 100, windowDurationMins: 300, resetsAt },
  })
  const first = await runTurn(host.llm, { sessionId: 's-live', text: 'first' })
  assert.match(first.text, /first ok/)
  await new Promise(resolve => setTimeout(resolve, 50))

  const second = await runTurn(host.llm, { sessionId: 's-live', text: 'second' })
  assert.equal(second.failure, undefined, `a live push must not cool the proxy route: ${second.failure?.code}`)
  assert.equal(host.turnCount(), 2)
})

test('#3926 every settings view hides a stale ChatGPT meter once the route is a proxy', async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 60 * 60
  const host = await setupHost(t, {
    // Starts as the official route and earns both a reading and a cooldown.
    turns: [{ error: 'HTTP 429 Too Many Requests: Usage limit exceeded; resets in 20m' }],
    limits: { usedPercent: 100, windowDurationMins: 300, resetsAt },
  })
  await host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true }).catch(() => undefined)
  await runTurn(host.llm, { sessionId: 's-views', text: 'first' })
  await new Promise(resolve => setTimeout(resolve, 50))

  // Point the same CODEX_HOME at a proxy, before any turn runs.
  writeFileSync(join(host.codexHome, 'config.toml'), PROXY_CONFIG)
  await new Promise(resolve => setTimeout(resolve, 10))

  const detected = await host.rt.localAgentsEndpoint('local-agents', {})
  const entry = detected.detected.find(item => item.route === 'local-codex-cli')
  assert.ok(entry !== undefined, 'the route is still listed')
  assert.equal(entry.quota, null, 'the settings page draws no ChatGPT meter for a proxy route')
  assert.equal(entry.cooldown, null, 'and shows no cooldown')

  const cached = await host.rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true, routes: ['local-codex-cli'] })
  assert.equal(cached.quotas['local-codex-cli'], null, 'a cached quota lookup stays empty too')

  const refreshed = await host.rt.localAgentsEndpoint('local-agent-refresh', {})
  const refreshedEntry = refreshed.detected.find(item => item.route === 'local-codex-cli')
  assert.equal(refreshedEntry?.quota, null, 'a refresh does not bring the stale meter back')
  assert.equal(refreshedEntry?.cooldown, null)
})

test('#3926 a proxy route reports no quota support and lifts an old quota block', async t => {
  const host = await setupHost(t, {
    turns: [{ error: 'HTTP 429 Too Many Requests: Usage limit exceeded; resets in 20m' }],
  })
  // The official route earns a cooldown and a persisted block on its Bot.
  host.rt.state.bots.b1 = { id: 'b1', name: 'Builder', model: 'local-codex-cli/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }
  await runTurn(host.llm, { sessionId: 's-block', text: 'first' })
  await new Promise(resolve => setTimeout(resolve, 50))

  // It becomes a proxy route: the next selection clears the block it no longer follows.
  writeFileSync(join(host.codexHome, 'config.toml'), PROXY_CONFIG)
  const detected = await host.rt.localAgentsEndpoint('local-agents', {})
  const entry = detected.detected.find(item => item.route === 'local-codex-cli')
  assert.equal(entry.supportsQuota, false, 'a proxy route offers no ChatGPT quota surface')
  assert.equal(entry.quota, null)

  const turn = await runTurn(host.llm, { sessionId: 's-block', text: 'second' })
  assert.equal(turn.failure?.code ?? turn.error?.code, 'LOCAL_AGENT_QUOTA', 'the scripted second turn fails on its own')
  assert.equal(host.rt.state.bots.b1.blocked, undefined, 'the stale quota block is lifted once the route serves its own provider')
})

// ---------------------------------------------------------------------------
// R2 (#3944 review): proxy route isolation in cooldown release and failover.
// ---------------------------------------------------------------------------

const HOME_SHIM = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const ledger = process.env.CODEX_FAKE_LEDGER
const countFile = process.env.CODEX_FAKE_COUNT
const rules = JSON.parse(process.env.CODEX_FAKE_RULES ?? '{}')
const home = process.env.CODEX_HOME ?? ''
const write = message => process.stdout.write(JSON.stringify(message) + '\\n')
const reply = (id, result) => write({ jsonrpc: '2.0', id, result })
const notice = (method, params) => write({ jsonrpc: '2.0', method, params })
let rest = ''
process.stdin.on('data', chunk => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    handle(message)
  }
})
function handle(message) {
  const { id, method, params = {} } = message
  if (method === 'initialize') return reply(id, { userAgent: 'fake-codex' })
  if (method === 'initialized') return
  if (method === 'account/rateLimits/read') {
    return reply(id, { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 10, windowDurationMins: 300 } } })
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    return reply(id, { thread: { id: params.threadId ?? 'th-home' } })
  }
  if (method === 'turn/start') {
    const prior = countFile === undefined ? 0 : Number(readFileSync(countFile, 'utf8').trim() || '0')
    if (countFile !== undefined) writeFileSync(countFile, String(prior + 1))
    const rule = rules[home] ?? { text: 'default ok' }
    const turnId = 'turn-' + (prior + 1)
    appendFileSync(ledger, JSON.stringify({ home, turnId }) + '\\n')
    reply(id, { turn: { id: turnId } })
    const threadId = params.threadId
    setTimeout(() => {
      notice('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })
      if (rule.error !== undefined) {
        notice('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message: rule.error } } })
        return
      }
      notice('item/completed', { threadId, turnId, item: { id: 'msg', type: 'agentMessage', text: rule.text ?? 'ok' } })
      notice('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
    }, 5)
    return
  }
  if (method === 'turn/interrupt') return reply(id, {})
  if (id !== undefined) reply(id, {})
}
`

function makeHomeShim(t, root) {
  if (process.platform === 'win32') {
    const script = join(root, 'fake-codex-home.mjs')
    writeFileSync(script, HOME_SHIM)
    const cmd = join(root, 'fake-codex-home.cmd')
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const file = join(root, 'fake-codex-home.mjs')
  writeFileSync(file, HOME_SHIM, { mode: 0o755 })
  chmodSync(file, 0o755)
  return file
}

async function setupHomeIsolationHost(t, { globalToml, profiles = [], rules = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-3944-iso-'))
  const home = join(root, 'bot-home')
  const codexHome = join(root, 'codex-home')
  mkdirSync(home, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  if (globalToml !== undefined) writeFileSync(join(codexHome, 'config.toml'), globalToml)
  const profileSpecs = profiles.map((p) => {
    const dir = join(root, `profile-${p.id}`)
    mkdirSync(dir, { recursive: true })
    if (p.configToml !== undefined) writeFileSync(join(dir, 'config.toml'), p.configToml)
    return { id: p.id, name: p.name ?? p.id, baseRoute: 'local-codex-cli', configDir: dir }
  })
  const ledger = join(root, 'turns.jsonl')
  writeFileSync(ledger, '')
  const counter = join(root, 'turn-count')
  writeFileSync(counter, '0')
  const cli = makeHomeShim(t, root)

  const saved = { ...ENGINES['local-codex-cli'] }
  ENGINES['local-codex-cli'] = { ...saved, command: cli, commands: [cli] }
  const savedEnv = {
    CODEX_HOME: process.env.CODEX_HOME,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    CODEX_FAKE_RULES: process.env.CODEX_FAKE_RULES,
    CODEX_FAKE_COUNT: process.env.CODEX_FAKE_COUNT,
    CODEX_FAKE_LEDGER: process.env.CODEX_FAKE_LEDGER,
  }
  process.env.CODEX_HOME = codexHome
  delete process.env.OPENAI_BASE_URL
  process.env.CODEX_FAKE_RULES = JSON.stringify(rules)
  process.env.CODEX_FAKE_COUNT = counter
  process.env.CODEX_FAKE_LEDGER = ledger

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = {
    ctx,
    home,
    warn: () => {},
    state: { bots: {}, rooms: {}, agents: {}, localAgents: { custom: [], profiles: profileSpecs, retiredProfiles: [], sessions: {} } },
    save: async () => {},
    catalog: async () => [],
    teamTools: [],
    selfOf: id => id,
    botOf: () => undefined,
    roomOf: () => undefined,
    isBotSession: () => false,
    readOnly: () => undefined,
    load: async () => {},
    config: {},
    pastOwners: new Map(),
    chatOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    ownRequest: () => true,
    onAdopted: () => () => {},
  }
  t.after(async () => {
    ENGINES['local-codex-cli'] = saved
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  installLocalAgents(rt, { probeVersion: async () => ({ version: '9.9.9' }), probeSignIn: async () => null })
  await rt.localAgentsEndpoint('local-agents', {}).catch(() => undefined)
  const turnsByHome = () => {
    const out = {}
    for (const line of readFileSync(ledger, 'utf8').split('\n').filter(Boolean)) {
      const entry = JSON.parse(line)
      out[entry.home] = (out[entry.home] ?? 0) + 1
    }
    return out
  }
  const runRouteTurn = async (route, sessionId, text) => {
    const out = { text: '', error: undefined, finish: undefined, failure: undefined }
    try {
      for await (const chunk of llm.stream({
        provider: route,
        model: 'deepseek-v4-pro',
        sessionId,
        messages: [user(`m-${sessionId}-${Date.now()}`, text)],
        tools: [],
        signal: AbortSignal.timeout(30_000),
      })) {
        if (chunk.type === 'text-delta') out.text += chunk.text
        else if (chunk.type === 'finish') {
          out.finish = chunk.reason
          out.failure = chunk.reason?.failure
        }
      }
    } catch (error) {
      out.error = error
    }
    return out
  }
  return { rt, codexHome, turnsByHome, runRouteTurn, profileSpecs }
}

test('#3944 R2 a proxy profile release lifts only its own LOCAL_AGENT_QUOTA blocks, never official or sibling profiles', async t => {
  const host = await setupHomeIsolationHost(t, {
    profiles: [
      { id: 'proxy', configToml: PROXY_CONFIG },
      { id: 'work', configToml: undefined },
    ],
  })
  host.rt.state.bots.bProxy = { id: 'bProxy', name: 'ProxyBot', model: 'local-codex-cli@proxy/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@proxy' } }
  host.rt.state.bots.bOfficial = { id: 'bOfficial', name: 'OfficialBot', model: 'local-codex-cli/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }
  host.rt.state.bots.bWork = { id: 'bWork', name: 'WorkBot', model: 'local-codex-cli@work/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work' } }
  host.rt.state.bots.bSignin = { id: 'bSignin', name: 'SigninBot', model: 'local-codex-cli@proxy/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_SIGNIN', provider: 'local-codex-cli@proxy' } }

  await host.rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli@proxy' })

  assert.equal(host.rt.state.bots.bProxy.blocked, undefined, 'the proxy profile own stale quota block is lifted')
  assert.ok(host.rt.state.bots.bOfficial.blocked, 'the official global route quota block is NOT lifted by a proxy sibling')
  assert.ok(host.rt.state.bots.bWork.blocked, 'another profile quota block is NOT lifted by a proxy sibling')
  assert.ok(host.rt.state.bots.bSignin.blocked, 'non-quota blocks on the proxy route are untouched')
})

test('#3944 R2 a proxy profile 429 never fails over to official ChatGPT and lifts no official block', async t => {
  const host = await setupHomeIsolationHost(t, {
    profiles: [{ id: 'proxy', configToml: PROXY_CONFIG }],
  })
  const proxyHome = host.profileSpecs[0].configDir
  process.env.CODEX_FAKE_RULES = JSON.stringify({
    [proxyHome]: { error: 'HTTP 429 Too Many Requests' },
    [host.codexHome]: { text: 'official chatgpt reply' },
  })
  host.rt.state.bots.bOfficial = { id: 'bOfficial', name: 'OfficialBot', model: 'local-codex-cli/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }

  const out = await host.runRouteTurn('local-codex-cli@proxy', 's-proxy-failover', 'hello proxy')
  assert.equal(out.failure?.code ?? out.error?.code, 'LOCAL_AGENT_QUOTA', `proxy 429 surfaces without switching to ChatGPT: ${out.text}`)
  const counts = host.turnsByHome()
  assert.equal(counts[proxyHome] ?? 0, 1, 'exactly one turn ran on the proxy profile')
  assert.equal(counts[host.codexHome] ?? 0, 0, 'zero turns failed over to the official ChatGPT route')
  assert.ok(host.rt.state.bots.bOfficial.blocked, 'proxy 429 handling did not clear the official quota block')
})

test('#3944 R2 an official ChatGPT 429 never fails over to a proxy sibling profile', async t => {
  const host = await setupHomeIsolationHost(t, {
    profiles: [{ id: 'proxy', configToml: PROXY_CONFIG }],
  })
  const proxyHome = host.profileSpecs[0].configDir
  process.env.CODEX_FAKE_RULES = JSON.stringify({
    [host.codexHome]: { error: 'HTTP 429 Too Many Requests: Usage limit exceeded; resets in 20m' },
    [proxyHome]: { text: 'proxy reply' },
  })

  const out = await host.runRouteTurn('local-codex-cli', 's-official-failover', 'hello official')
  assert.equal(out.failure?.code ?? out.error?.code, 'LOCAL_AGENT_QUOTA', `official 429 fails fast rather than switching to proxy: ${out.text}`)
  const counts = host.turnsByHome()
  assert.equal(counts[host.codexHome] ?? 0, 1, 'one turn ran on the official route')
  assert.equal(counts[proxyHome] ?? 0, 0, 'zero turns failed over to the proxy profile')
})

test('#3944 R2b adding a custom proxy profile never lifts official or sibling LOCAL_AGENT_QUOTA blocks', async t => {
  const host = await setupHomeIsolationHost(t, {
    profiles: [{ id: 'work', configToml: undefined }],
  })
  host.rt.state.bots.bOfficial = { id: 'bOfficial', name: 'OfficialBot', model: 'local-codex-cli/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } }
  host.rt.state.bots.bWork = { id: 'bWork', name: 'WorkBot', model: 'local-codex-cli@work/deepseek-v4-pro', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work' } }

  const newProxyDir = join(host.rt.home, 'new-proxy-codex-home')
  mkdirSync(newProxyDir, { recursive: true })
  writeFileSync(join(newProxyDir, 'config.toml'), PROXY_CONFIG)
  const added = await host.rt.localAgentsEndpoint('local-agent-profile-add', {
    id: 'newproxy',
    name: 'New Proxy',
    baseRoute: 'local-codex-cli',
    configDir: newProxyDir,
  })
  assert.equal(added.route, 'local-codex-cli@newproxy')
  assert.ok(host.rt.state.bots.bOfficial.blocked, 'profile-add of a custom proxy profile must NOT release the official route quota block')
  assert.ok(host.rt.state.bots.bWork.blocked, 'profile-add of a custom proxy profile must NOT release a sibling profile quota block')
})
