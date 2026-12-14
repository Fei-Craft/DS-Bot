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
import { isCodexCustomProvider } from '../src/host/local-agents/quota.js'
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

// ---------------------------------------------------------------------------
// What makes a Codex route proxy-backed: the config shapes the detector reads.
// ---------------------------------------------------------------------------

function configHome(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3926-toml-'))
  mkdirSync(dir, { recursive: true })
  if (body !== undefined) writeFileSync(join(dir, 'config.toml'), body)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const CODEX_SPEC = { kind: 'codex' }

test('#3926 a Codex route is proxy-backed only for providers of its own', async t => {
  // OPENAI_BASE_URL alone is enough, and the official endpoint keeps the route official.
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' } }), true)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), false)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { OPENAI_BASE_URL: 'https://chatgpt.com/backend-api' } }), false)

  // A custom model_provider, a selected profile, a comment-heavy file, and an official base_url.
  const proxy = configHome(t, 'model_provider = "local-proxy"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: proxy }, home: proxy }), true)

  const profiled = configHome(t, [
    '# the CLI reads this profile',
    'profile = "proxy" # chosen profile',
    '',
    '[profiles.proxy]',
    'model_provider = "local-proxy"  # an OpenAI-compatible gateway',
    '',
  ].join('\n'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: profiled }, home: profiled }), true)

  const official = configHome(t, [
    'model_provider = "openai"',
    '',
    '[model_providers.openai]',
    'base_url = "https://api.openai.com/v1" # official',
    '',
  ].join('\n'))
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: official }, home: official }), false)

  const gateway = configHome(t, '[model_providers.openai]\nbase_url = "https://gateway.corp.example/v1"\n')
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: gateway }, home: gateway }), true)

  // Only Codex routes are judged, and an unreadable config keeps the official behaviour.
  assert.equal(isCodexCustomProvider({ kind: 'acp' }, { env: {} }), false)
  assert.equal(isCodexCustomProvider(CODEX_SPEC, { env: { CODEX_HOME: join(tmpdir(), 'definitely-missing-3926') }, home: tmpdir() }), false)
})

test('#3926 a named Codex profile reads its own directory, not the host config', async t => {
  const hostHome = configHome(t, 'model_provider = "host-proxy"\n')
  const proxyDir = configHome(t, 'model_provider = "local-proxy"\n')
  const officialDir = configHome(t)

  assert.equal(isCodexCustomProvider({ kind: 'codex', profile: true, profileDir: proxyDir }, { env: { CODEX_HOME: hostHome }, home: hostHome }), true)
  assert.equal(isCodexCustomProvider({ kind: 'codex', profile: true, profileDir: officialDir }, { env: { CODEX_HOME: hostHome }, home: hostHome }), false)
})
