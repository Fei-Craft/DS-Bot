#!/usr/bin/env node
// Unified full-stack runtime benchmark suite for DS Bot.
//
// Offline deterministic suites run by default with zero API keys or ~/.dsh access
// (all temporary files live under os.tmpdir() and are removed on exit):
//   - coord-db/lifecycle        SQLite coordination work lifecycle × 50 iterations
//   - secrets/stream-chunks     redactor() over 50 secrets × 500 streaming chunks
//   - secrets/large-output      redactor() over 200 KiB output + redactDeep (300 leaves)
//   - memory/rank-500           rankEntries + pickRecalled (pre-tokenized & cold)
//   - mentions/historical-500   historicalMentionSpans + linkMentions (500 msgs × 40 bots)
//   - roster/index-deepEqual    indexRoster (unchanged poll + 1-bot dirty update)
//   - markdown/split-and-math   splitMarkdownBlocks + normalizeMathDelimiters / escapeCurrencyDollars
//   - app/session-rows          buildSessionRowParts streaming 200 chunks over 300 events
//   - app/log-tail              LogFile.tail(5000) on a 2 MiB log file
//   - async/side-chat-snapshot  btw.js snapshotOf + callAside (mock LLM) + prefix check
//
// Optional real-model mode (reads API key ONLY from the named env var, never logged):
//   node --import ./test/harness-resolve.mjs dev/bench-overall.mjs \
//     --real-model --base-url https://api.deepseek.com/v1 --model deepseek-chat \
//     --key-env DEEPSEEK_API_KEY [--api chat|messages] [--runs 3] [--out file.json]
//
// Usage:
//   cd ds-bot && node --import ./test/harness-resolve.mjs dev/bench-overall.mjs \
//     [--only id,prefix] [--runs 15] [--warmups 3] [--json] [--baseline old.json] [--out new.json]
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { redactDeep, redactor } from '../src/host/secrets.js'
import { searchWordsOf } from '../src/host/memory-entries.js'
import { entryWords, pickRecalled, rankEntries } from '../src/host/memory-search.js'
import { historicalMentionSpans } from '../src/shared/mentions.js'
import { indexRoster } from '../src/client/sources.js'
import { linkMentions } from '../src/client/text.js'
import { splitMarkdownBlocks } from '../src/client/markdown-blocks.js'
import { callAside, snapshotOf } from '../src/host/btw.js'
import { STEWARD_SYSTEM, parseDecision, stewardRequest } from '../src/host/steward.js'

const DEV_DIR = dirname(fileURLToPath(import.meta.url))
const DS_BOT_DIR = resolve(DEV_DIR, '..')
const REPO_ROOT = resolve(DS_BOT_DIR, '..')
const APP_DIR = join(REPO_ROOT, 'app')
const APP_NODE_MODULES = join(APP_DIR, 'node_modules')

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    runs: { type: 'string' },
    warmups: { type: 'string', default: '3' },
    json: { type: 'boolean', default: false },
    out: { type: 'string' },
    baseline: { type: 'string' },
    'real-model': { type: 'boolean', default: false },
    'base-url': { type: 'string' },
    model: { type: 'string' },
    'key-env': { type: 'string' },
    api: { type: 'string', default: 'chat' },
    'max-tokens': { type: 'string', default: '2048' },
    'anthropic-cache-control': { type: 'boolean', default: false },
  },
})

const realModelMode = args['real-model'] === true
const runs = Number(args.runs ?? (realModelMode ? '3' : '15'))
const warmups = Number(args.warmups ?? '3')
const maxTokens = Number(args['max-tokens'] ?? '2048')
if (!Number.isInteger(runs) || runs < 1) {
  console.error('Error: --runs must be a positive integer')
  process.exit(2)
}
if (!Number.isInteger(warmups) || warmups < 0) {
  console.error('Error: --warmups must be a non-negative integer')
  process.exit(2)
}
if (!Number.isInteger(maxTokens) || maxTokens < 1) {
  console.error('Error: --max-tokens must be a positive integer')
  process.exit(2)
}
if (args.baseline && !existsSync(args.baseline)) {
  console.error(`Error: baseline file not found: ${args.baseline}`)
  process.exit(2)
}

const filters = args.only ? args.only.split(',').map(s => s.trim()).filter(Boolean) : []
const wantsCase = id => filters.length === 0 || filters.some(f => id === f || id.startsWith(f))

function medianOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function computeStats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  const median = medianOf(sorted)
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  const round3 = v => Math.round(v * 1000) / 1000
  return {
    medianMs: round3(median),
    meanMs: round3(sum / sorted.length),
    p95Ms: round3(p95),
    minMs: round3(sorted[0]),
    maxMs: round3(sorted[sorted.length - 1]),
  }
}

// Keep a sink value so V8 cannot dead-code-eliminate benchmark loops.
let benchSink = 0

function runTimed(id, fn, { note, customWarmups = warmups, customRuns = runs } = {}) {
  for (let i = 0; i < customWarmups; i += 1) fn()
  const samples = []
  for (let i = 0; i < customRuns; i += 1) {
    const t0 = performance.now()
    const out = fn()
    samples.push(performance.now() - t0)
    if (typeof out === 'number') benchSink = (benchSink + out) | 0
  }
  return { id, status: 'ok', runs: customRuns, warmups: customWarmups, ...computeStats(samples), ...(note ? { note } : {}) }
}

async function runTimedAsync(id, fn, { note, customWarmups = warmups, customRuns = runs } = {}) {
  for (let i = 0; i < customWarmups; i += 1) await fn()
  const samples = []
  for (let i = 0; i < customRuns; i += 1) {
    const t0 = performance.now()
    const out = await fn()
    samples.push(performance.now() - t0)
    if (typeof out === 'number') benchSink = (benchSink + out) | 0
  }
  return { id, status: 'ok', runs: customRuns, warmups: customWarmups, ...computeStats(samples), ...(note ? { note } : {}) }
}

// Deterministic PRNG for reproducible fixtures.
function makeRng(seed = 0x51a7c0de) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function buildSecretsFixture() {
  const entries = []
  const metadata = []
  for (let i = 0; i < 50; i += 1) {
    const id = String(i).padStart(2, '0')
    if (i % 5 === 0) {
      entries.push({ name: `TOKEN_${id}`, value: `dsb_live_${id}_a9f3c1e7b2d4_${i * 7919}` })
    } else if (i % 5 === 1) {
      entries.push({ name: `MULTILINE_${id}`, value: `BEGIN_KEY_${id}\nline_two_${id}_alpha\nEND_KEY_${id}\n` })
    } else if (i % 5 === 2) {
      entries.push({ name: `URL_KEY_${id}`, value: `sk+${id}/x=${i * 13}&p=ok!` })
    } else if (i % 5 === 3) {
      entries.push({ name: `SHORT_${id}`, value: `p${id}z` })
    } else {
      entries.push({ name: `CJK_${id}`, value: `秘密密钥_${id}_鉴权` })
    }
    metadata.push({ name: `API_KEY_${id}`, purpose: `Service credential ${id}` })
  }
  return { entries, metadata }
}

function buildMemoryFixture() {
  const rng = makeRng(0x20261225)
  const enTopics = ['deployment', 'architecture', 'database', 'caching', 'testing', 'security', 'telemetry', 'streaming', 'billing', 'routing']
  const zhTopics = ['部署流程', '架构设计', '数据库索引', '缓存策略', '单元测试', '权限校验', '日志采样', '流式渲染', '计费规则', '路由调度']
  const enWords = ['sqlite', 'wal', 'checkpoint', 'prefix', 'latency', 'throughput', 'worker', 'session', 'branch', 'commit', 'token', 'buffer', 'schema', 'index', 'queue', 'steer']
  const zhWords = ['并发控制', '语义冲突', '前缀复用', '内存占用', '异步任务', '工具审批', '热路径', '响应延迟', '长对话', '压缩摘要', '文件锁', '增量更新']
  const entries = []
  for (let i = 0; i < 500; i += 1) {
    const isZh = i % 2 === 1
    const topic = isZh ? zhTopics[i % zhTopics.length] : enTopics[i % enTopics.length]
    const w1 = isZh ? zhWords[Math.floor(rng() * zhWords.length)] : enWords[Math.floor(rng() * enWords.length)]
    const w2 = isZh ? zhWords[Math.floor(rng() * zhWords.length)] : enWords[Math.floor(rng() * enWords.length)]
    const w3 = isZh ? zhWords[Math.floor(rng() * zhWords.length)] : enWords[Math.floor(rng() * enWords.length)]
    const text = isZh
      ? `记录 ${i}：优化${topic}时的${w1}与${w2}，避免触发${w3}回退，特别关注 Redis 缓存命中。`
      : `Entry ${i}: Optimize ${topic} using ${w1} and ${w2} to reduce ${w3} overhead in camelCaseHandler${i % 7}.`
    entries.push({ text, file: { topic }, meta: { added: '2026-12-01' } })
  }
  const tokenized = entries.map(e => ({ ...e, words: entryWords(e) }))
  return {
    entries,
    tokenized,
    queries: [
      'optimize sqlite WAL checkpoint latency in camelCaseHandler',
      '优化缓存策略的并发控制和前缀复用降低响应延迟',
      'database index queue steer throughput',
      '异步任务 工具审批 语义冲突 Redis',
    ],
  }
}

function buildMentionsFixture() {
  const bots = Array.from({ length: 40 }, (_, i) => ({
    id: `bot-${i}`,
    name: i % 5 === 0 ? `Team Lead ${i}` : i % 3 === 0 ? `工程师${i}` : `Agent${i}`,
    createdAt: 1000,
    ...(i % 10 === 0 ? { mentionNames: [{ name: `OldName${i}`, until: 5000 }] } : {}),
  }))
  const plainBots = bots.map(({ mentionNames: _m, ...rest }) => rest)
  const messages = Array.from({ length: 500 }, (_, i) => {
    if (i % 4 === 0) return `Status update ${i}: all checks green, no mentions here, email dev@example.com.`
    if (i % 4 === 1) return `cc @Agent${(i * 3) % 40} and @Team Lead ${(i * 5) % 40}: please review \`@Agent1\` and https://example.com/@Agent2`
    if (i % 4 === 2) return `麻烦 @工程师${((i * 3) % 13) * 3} 跟进一下 ${i} 号任务的接口对齐，完成后同步 @all`
    return `Check with @OldName${((i % 4) * 10)} and @Agent${i % 40} on release note ${i}.`
  })
  return { bots, plainBots, messages }
}

function buildRosterFixture() {
  const bots = Array.from({ length: 30 }, (_, i) => ({
    id: `bot-${i}`,
    name: `Bot ${i}`,
    role: i === 0 ? 'Main' : 'Worker',
    model: `deepseek/model-${i % 4}`,
    sessionId: `sess-${i}-cur`,
    parts: [`sess-${i}-p1`, `sess-${i}-p2`],
    tasks: [],
    createdAt: 1000 + i,
  }))
  const rooms = Array.from({ length: 15 }, (_, i) => ({
    id: `room-${i}`,
    name: `Room ${i}`,
    sessionId: `room-${i}-cur`,
    ownParts: [`room-${i}-p1`],
    members: [`bot-${i % 30}`, `bot-${(i + 1) % 30}`, `bot-${(i + 2) % 30}`],
    createdAt: 2000 + i,
  }))
  const models = Array.from({ length: 60 }, (_, i) => ({
    ref: `provider-${i % 3}/model-${i}`,
    label: `Model ${i}`,
    reasoning: { efforts: ['low', 'medium', 'high'] },
  }))
  return {
    revision: 42,
    mainBotId: 'bot-0',
    mainBotIds: ['bot-0'],
    bots,
    rooms,
    agents: [{ id: 'dsh-agent', name: 'DSH', sessions: ['classic-1', 'classic-2'] }],
    sections: [{ id: 'sec-1', name: 'Core', collapsed: false }],
    models,
    defaultModel: models[0].ref,
    modelsKey: 'mk-1',
    prefs: { theme: 'light', locale: 'zh', busyEnter: 'queue' },
    exchangeTurns: {},
    questions: {},
    views: {},
    btwCards: {},
    sideChats: {},
    learning: {},
    learningSettled: {},
    secrets: Array.from({ length: 20 }, (_, i) => ({ name: `KEY_${i}`, scope: 'all' })),
    secretStore: { mode: 'plaintext', locked: false },
    capabilities: [],
    capabilityStatuses: {},
    botTails: Object.fromEntries(bots.map(b => [b.id, { lastAt: 1_700_000_000_000, preview: `Last reply from ${b.name}` }])),
    plugins: { active: 4, installed: 12 },
  }
}

function buildMarkdownSample(targetChars) {
  const sections = []
  let idx = 1
  let len = 0
  while (len < targetChars) {
    const math = idx % 2 === 1
      ? `\\[\n\\sum_{k=1}^{n} k^2 = \\frac{n(n+1)(2n+1)}{6} + ${idx}\n\\]`
      : `$$\n\\int_0^{${idx}} x^2\\,dx = \\frac{${idx}^3}{3}\n$$`
    const block = [
      `## Section ${idx}`,
      '',
      `Paragraph ${idx} covers **throughput** and inline math $E_${idx} = mc^2$, LaTeX \\(\\alpha_${idx}+\\beta\\), prices $5 and $10, and \`inline_code_${idx}\`.`,
      '',
      math,
      '',
      '- Bullet one describing pipeline behavior.',
      '- Bullet two comparing latency with `cachePrefix`.',
      '',
      '```js',
      `export function step${idx}(items) {`,
      `  return items.reduce((acc, x) => acc + x.weight, ${idx})`,
      '}',
      '```',
      '',
    ].join('\n')
    sections.push(block)
    len += block.length + 1
    idx += 1
  }
  return sections.join('\n').slice(0, targetChars)
}

async function runRealModelBench() {
  const baseUrl = args['base-url']
  const model = args.model
  const keyEnv = args['key-env']
  const apiKey = keyEnv ? process.env[keyEnv] : undefined
  if (!baseUrl || !model || !keyEnv || !apiKey) {
    console.error('Usage: --real-model --base-url <url> --model <id> --key-env <ENV_VAR> [--api chat|messages] [--runs 3] [--out file.json]')
    process.exit(2)
  }
  if (args.api !== 'chat' && args.api !== 'messages') {
    console.error('Error: --api must be "chat" or "messages"')
    process.exit(2)
  }
  const messagesApi = args.api === 'messages'
  const anthropicCacheControl = messagesApi && args['anthropic-cache-control'] === true
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const endpoint = messagesApi
    ? (cleanBase.endsWith('/v1') ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`)
    : `${cleanBase}/chat/completions`

  async function callApi(system, userMessages) {
    const headers = messagesApi
      ? { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
    const systemField = anthropicCacheControl
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system
    const body = messagesApi
      ? {
        model,
        max_tokens: maxTokens,
        stream: true,
        system: systemField,
        messages: userMessages.map(m => ({ role: m.role, content: [{ type: 'text', text: m.content }] })),
      }
      : {
        model,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'system', content: system }, ...userMessages],
      }
    const t0 = performance.now()
    const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`)
    }
    const contentType = res.headers.get('content-type') ?? ''
    let text = ''
    let ttftMs = null
    let usage = {}
    let streamed = false
    if (contentType.includes('text/event-stream') && res.body) {
      streamed = true
      const reader = res.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buf = ''
      let currentEvent = ''
      const handleLine = (rawLine) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (line === '') {
          currentEvent = ''
          return
        }
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
          return
        }
        if (!line.startsWith('data:')) return
        const payload = line.slice(5).trim()
        if (payload === '' || payload === '[DONE]') return
        let event
        try { event = JSON.parse(payload) } catch { return }
        if (currentEvent === 'error' || event.type === 'error' || event.error) {
          throw new Error(`SSE error: ${event.error?.message ?? event.message ?? payload.slice(0, 200)}`)
        }
        if (messagesApi) {
          if (event.type === 'message_start' && event.message?.usage) {
            usage = { ...usage, ...event.message.usage }
          } else if (event.type === 'content_block_delta') {
            if (event.delta?.type === 'text_delta' && event.delta.text) {
              if (ttftMs === null) ttftMs = performance.now() - t0
              text += event.delta.text
            } else if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
              if (ttftMs === null) ttftMs = performance.now() - t0
            }
          } else if (event.type === 'message_delta' && event.usage) {
            usage = { ...usage, ...event.usage }
          }
        } else {
          const delta = event.choices?.[0]?.delta
          if (delta?.content) {
            if (ttftMs === null) ttftMs = performance.now() - t0
            text += delta.content
          } else if (delta?.reasoning_content && ttftMs === null) {
            ttftMs = performance.now() - t0
          }
          if (event.usage) usage = event.usage
        }
      }
      let completed = false
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let nl = buf.indexOf('\n')
          while (nl !== -1) {
            handleLine(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            nl = buf.indexOf('\n')
          }
        }
        buf += decoder.decode()
        if (buf.length > 0) handleLine(buf)
        completed = true
      } finally {
        if (!completed) await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    } else {
      const data = await res.json()
      text = messagesApi
        ? (data.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
        : (data.choices?.[0]?.message?.content ?? '')
      usage = data.usage ?? {}
    }
    const totalMs = performance.now() - t0
    if (ttftMs === null) ttftMs = totalMs
    const promptTokens = messagesApi
      ? (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
      : (usage.prompt_tokens ?? 0)
    const cachedTokens = messagesApi
      ? (usage.cache_read_input_tokens ?? 0)
      : (usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0)
    const outputTokens = usage.completion_tokens ?? usage.output_tokens ?? 0
    const genSec = streamed && totalMs > ttftMs
      ? Math.max(0.001, (totalMs - ttftMs) / 1000)
      : Math.max(0.001, totalMs / 1000)
    const tokensPerSec = outputTokens > 0 ? Math.round((outputTokens / genSec) * 10) / 10 : null
    return { text, ttftMs, totalMs, promptTokens, cachedTokens, outputTokens, tokensPerSec }
  }

  // Repeated-prefix isomorphic Side Chat calls: >= ~1,500 tokens so KV prefix caching
  // (>1,024 tokens) triggers reliably. Run 0 primes the cache (cold); runs 1..N-1 measure warm hits.
  const contextParagraph = [
    'Architecture snapshot: DS Bot coordinates a team of long-lived Bots built on DeepSeek Harness (DSH).',
    'The coordination ledger uses SQLite in WAL mode with five tables: works, calls, inbox, waits, and ready.',
    'Secrets are redacted using a pure-literal Aho-Corasick prefilter before leaving the host process.',
    'Memory retrieval ranks entries via BM25 over EN/CJK bigrams and caches per-file tokenized word sets.',
    'Side chat reuses the session request header and message prefix without mutating model-visible history.',
  ].join(' ')
  const sharedSystem = `You are a concise engineering assistant answering a side question from a frozen snapshot.\n\n${Array.from({ length: 16 }, (_, i) => `Module ${i + 1}: ${contextParagraph}`).join('\n')}`
  const sideSnapshot = [
    { role: 'user', content: 'Summarize the five SQLite coordination tables in DS Bot.' },
    { role: 'assistant', content: 'The five tables are works (task lifecycle), calls (parent-child delegations), inbox (queued messages and revisions), waits (open blockers), and ready (runnable queue).' },
    { role: 'user', content: 'How are secrets prevented from leaking to models?' },
    { role: 'assistant', content: 'Secrets are masked with a pure-literal Aho-Corasick prefilter before reaching the model, and never written to logs.' },
    { role: 'user', content: 'What ensures prefix cache stability across turns?' },
    { role: 'assistant', content: 'Each session freezes its memory section and pins its system prompt prefix so repeated requests maximize KV cache hits.' },
  ]
  const sideQuestions = [
    'In one sentence, what does WAL mode provide for the SQLite coordination ledger?',
    'In one sentence, why does secret redaction use a pure-literal Aho-Corasick prefilter instead of RegExp?',
    'In one sentence, how does side chat avoid polluting the main conversation history?',
    'In one sentence, what role does the waits table play in parent-child delegation?',
    'In one sentence, why does memory retrieval use bigrams for Chinese text?',
  ]
  const sideTotals = []
  const sideTtfts = []
  const sideTps = []
  const sideDetails = []
  for (let i = 0; i < runs; i += 1) {
    const r = await callApi(sharedSystem, [
      ...sideSnapshot,
      { role: 'user', content: `${sideQuestions[i % sideQuestions.length]} (check #${i})` },
    ])
    sideTotals.push(r.totalMs)
    sideTtfts.push(r.ttftMs)
    if (r.tokensPerSec !== null) sideTps.push(r.tokensPerSec)
    sideDetails.push({
      run: i,
      ttftMs: Math.round(r.ttftMs * 100) / 100,
      totalMs: Math.round(r.totalMs * 100) / 100,
      promptTokens: r.promptTokens,
      cachedTokens: r.cachedTokens,
      outputTokens: r.outputTokens,
      tokensPerSec: r.tokensPerSec,
    })
  }
  const coldPrompt = sideDetails[0]?.promptTokens ?? 0
  const coldCached = sideDetails[0]?.cachedTokens ?? 0
  const coldCacheHitRatio = coldPrompt > 0 ? Math.round((coldCached / coldPrompt) * 10000) / 10000 : null
  const warmRuns = sideDetails.slice(1)
  const warmPrompt = warmRuns.reduce((sum, r) => sum + r.promptTokens, 0)
  const warmCached = warmRuns.reduce((sum, r) => sum + r.cachedTokens, 0)
  const warmCacheHitRatio = warmPrompt > 0 ? Math.round((warmCached / warmPrompt) * 10000) / 10000 : null
  const sideTtftStats = computeStats(sideTtfts)
  const sideTpsMedian = sideTps.length > 0 ? Math.round(medianOf(sideTps) * 10) / 10 : null

  // Context steward judgment latency & accuracy (newest-first { who, text } contract).
  const stewardCases = [
    {
      id: 'compact-midway',
      expect: 'compact',
      req: stewardRequest({
        lines: [
          { who: 'you', text: 'Stage 1 (pricing) is done and all tests pass. Next I am starting stage 2 (ledger locking), then stage 3 (reconciliation).' },
          { who: 'user', text: 'Refactor the payment module in 3 stages, run tests after each stage.' },
        ],
        midTurn: false,
        checkpoints: 0,
        group: false,
      }),
    },
    {
      id: 'switch-done',
      expect: 'switch',
      req: stewardRequest({
        lines: [
          { who: 'you', text: 'Great, glad that fixed the 502 login error. Summary: workers lowered from 8 to 4 and --max-requests 1000 added.' },
          { who: 'user', text: 'Confirmed, login works and load test passes now. Thanks, we are done with this issue.' },
          { who: 'you', text: 'Gunicorn workers were OOM-killed. I changed workers from 8 to 4 and added --max-requests 1000. Please redeploy and check.' },
          { who: 'user', text: 'Production login keeps returning 502 after deploy.' },
        ],
        midTurn: false,
        checkpoints: 0,
        group: false,
      }),
    },
  ]
  const stewardTotals = []
  const stewardTtfts = []
  const stewardTps = []
  const stewardDetails = []
  let stewardPassed = 0
  for (const sc of stewardCases) {
    for (let i = 0; i < runs; i += 1) {
      const r = await callApi(STEWARD_SYSTEM, [{ role: 'user', content: sc.req }])
      const action = parseDecision(r.text) ?? 'none'
      const ok = action === sc.expect
      if (ok) stewardPassed += 1
      stewardTotals.push(r.totalMs)
      stewardTtfts.push(r.ttftMs)
      if (r.tokensPerSec !== null) stewardTps.push(r.tokensPerSec)
      stewardDetails.push({
        caseId: sc.id,
        run: i,
        expect: sc.expect,
        action,
        ok,
        ttftMs: Math.round(r.ttftMs * 100) / 100,
        totalMs: Math.round(r.totalMs * 100) / 100,
        outputTokens: r.outputTokens,
        tokensPerSec: r.tokensPerSec,
      })
    }
  }
  const stewardTtftStats = computeStats(stewardTtfts)
  const stewardTpsMedian = stewardTps.length > 0 ? Math.round(medianOf(stewardTps) * 10) / 10 : null

  const fmtPct = v => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`)
  const report = {
    mode: 'real-model',
    model,
    api: args.api,
    timestamp: new Date().toISOString(),
    results: [
      {
        id: 'real/side-chat-prefix',
        status: 'ok',
        runs,
        ...computeStats(sideTotals),
        ttftMedianMs: sideTtftStats.medianMs,
        tokensPerSecMedian: sideTpsMedian,
        promptTokens: coldPrompt,
        coldCachedTokens: coldCached,
        coldCacheHitRatio,
        warmCachedTokens: warmCached,
        warmCacheHitRatio,
        details: sideDetails,
        note: `ttft=${sideTtftStats.medianMs.toFixed(0)}ms tok/s=${sideTpsMedian ?? 'n/a'} prompt=${coldPrompt} coldCache=${fmtPct(coldCacheHitRatio)} warmCache=${fmtPct(warmCacheHitRatio)}`,
      },
      {
        id: 'real/steward-decision',
        status: 'ok',
        runs: stewardDetails.length,
        ...computeStats(stewardTotals),
        ttftMedianMs: stewardTtftStats.medianMs,
        tokensPerSecMedian: stewardTpsMedian,
        accuracy: `${stewardPassed}/${stewardDetails.length}`,
        details: stewardDetails,
        note: `ttft=${stewardTtftStats.medianMs.toFixed(0)}ms tok/s=${stewardTpsMedian ?? 'n/a'} acc=${stewardPassed}/${stewardDetails.length} (${stewardDetails.map(d => `${d.caseId}:${d.action}`).join(',')})`,
      },
    ],
  }
  emitReport(report)
}

async function runOfflineBench() {
  const results = []
  const tempDirs = []
  const makeTemp = (prefix) => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(d)
    return d
  }

  try {
    // 1. coord-db/lifecycle
    if (wantsCase('coord-db/lifecycle')) {
      const dir = makeTemp('dsb-bench-coord-')
      const dbPath = join(dir, 'coord.sqlite')
      const db = openCoordinationDb({ path: dbPath })
      let seq = 0
      try {
        results.push(runTimed('coord-db/lifecycle', () => {
          const iterStart = ++seq
          const fg = db.ensureForegroundWork({ botId: 'bot-a', sessionId: `sess-fg-${iterStart}`, logicalAddress: 'bot:bot-a:own' }).work
          for (let i = 0; i < 50; i += 1) {
            const n = ++seq
            const { work } = db.createWork({
              kind: 'task',
              botId: 'bot-a',
              sessionId: `sess-t-${n}`,
              logicalAddress: `bot:bot-a:task:${n}`,
              parentWorkId: fg.workId,
              status: 'idle',
              priority: 'interactive',
              goal: `bench work ${n}`,
            })
            db.receiveMessage({
              workId: work.workId,
              kind: 'request',
              dedupKey: `req-${n}`,
              bodyPreview: `Execute task ${n}`,
            })
            const claimed = db.claimReady({ botId: 'bot-a', claimOwner: 'bench' })
            if (claimed) {
              db.beginDeliveryAttempt({ workId: claimed.work.workId, claimToken: claimed.claimToken, idempotencyKey: `idem-${n}` })
              db.ackInbox(claimed.work.workId, claimed.maxSeq || 1, { claimToken: claimed.claimToken })
              db.recordActiveTurn(claimed.work.workId, 1, { claimToken: claimed.claimToken })
              db.yieldWork({ workId: claimed.work.workId, claimToken: claimed.claimToken, nextStatus: 'idle' })
              db.settleWork({ workId: claimed.work.workId, outcome: 'done', summary: `done ${n}` })
            }
          }
          return db.reconcileRuntimeInvariants({ reason: 'bench', busySessionIds: new Set() }).swept
        }, { note: '50 lifecycles + reconcile', customWarmups: Math.min(warmups, 2), customRuns: Math.min(runs, 9) }))
      } finally {
        db.close()
      }
    }

    // 2. secrets/stream-chunks & 3. secrets/large-output
    if (wantsCase('secrets/stream-chunks') || wantsCase('secrets/large-output')) {
      const { entries, metadata } = buildSecretsFixture()
      const mask = redactor(entries, { metadata })

      if (wantsCase('secrets/stream-chunks')) {
        const chunks = Array.from({ length: 500 }, (_, i) => {
          if (i % 17 === 0) return `stream chunk ${i}: auth header ${entries[0].value} ok\n`
          if (i % 29 === 0) return `stream chunk ${i}: var DSH_SECRET_API_KEY_12 set here!\n`
          return `stream chunk ${i}: ordinary assistant prose with numbers 123456\n`
        })
        results.push(runTimed('secrets/stream-chunks', () => {
          let changed = 0
          for (let i = 0; i < chunks.length; i += 1) {
            const out = mask(chunks[i])
            if (out !== chunks[i]) changed += 1
          }
          return changed
        }, { note: '50 secrets × 500×64B chunks' }))
      }

      if (wantsCase('secrets/large-output')) {
        const baseLine = 'INFO 2026-12-25T00:00:00Z worker=4 latency=12.4ms status=200 path=/api/v1/health ok\n'
        const cleanOutput = baseLine.repeat(Math.ceil((200 * 1024) / baseLine.length)).slice(0, 200 * 1024)
        const hitOutput = cleanOutput.slice(0, 30_000) + entries[0].value
          + cleanOutput.slice(30_000, 90_000) + entries[2].value
          + cleanOutput.slice(90_000, 140_000) + entries[4].value
          + cleanOutput.slice(140_000, 180_000) + entries[10].value
          + cleanOutput.slice(180_000)
        const nested = {}
        for (let i = 0; i < 60; i += 1) {
          nested[`group_${i}`] = {
            a: `clean value ${i}`,
            b: `status ok ${i}`,
            c: i % 15 === 0 ? `leak ${entries[5].value}` : `normal ${i}`,
            d: [i, `item_${i}`, `detail_${i}`],
          }
        }
        results.push(runTimed('secrets/large-output', () => {
          const r1 = mask(cleanOutput)
          const r2 = mask(hitOutput)
          const r3 = redactDeep(nested, mask)
          return r1.length + r2.length + (r3 === nested ? 0 : 1)
        }, { note: '2×200KiB + 300-leaf redactDeep' }))
      }
    }

    // 4. memory/rank-500
    if (wantsCase('memory/rank-500')) {
      const { entries, tokenized, queries } = buildMemoryFixture()
      results.push(runTimed('memory/rank-500/pretokenized', () => {
        let total = 0
        for (const q of queries) {
          const ranked = rankEntries(tokenized, q)
          total += pickRecalled(ranked, 5, q).length
        }
        return total
      }, { note: '500 EN/CJK entries × 4 queries (cached words)' }))
      results.push(runTimed('memory/rank-500/cold', () => {
        let total = 0
        for (const e of entries) total += searchWordsOf(e.text).size
        for (const q of queries) {
          const ranked = rankEntries(entries, q)
          total += pickRecalled(ranked, 5, q).length
        }
        return total
      }, { note: '500 EN/CJK entries cold tokenize + rank' }))
    }

    // 5. mentions/historical-500
    if (wantsCase('mentions/historical-500')) {
      const { bots, plainBots, messages } = buildMentionsFixture()
      results.push(runTimed('mentions/historical-500/plain', () => {
        let count = 0
        for (let i = 0; i < messages.length; i += 1) {
          count += historicalMentionSpans(messages[i], plainBots, 10_000).length
        }
        return count
      }, { note: '500 msgs × 40 bots (no renames fast path)' }))
      results.push(runTimed('mentions/historical-500/renamed-link', () => {
        let count = 0
        for (let i = 0; i < messages.length; i += 1) {
          const s = linkMentions(messages[i], bots, 'bot-0', 2_000)
          count += s.length
        }
        return count
      }, { note: '500 msgs × 40 bots (renamed + linkMentions)' }))
    }

    // 6. roster/index-deepEqual
    if (wantsCase('roster/index-deepEqual')) {
      const base = buildRosterFixture()
      const indexed = indexRoster(base, null)
      const unchangedCopy = structuredClone(base)
      const dirtyCopy = structuredClone(base)
      dirtyCopy.revision += 1
      dirtyCopy.bots[7].name = 'Bot 7 Renamed'
      dirtyCopy.botTails['bot-7'].preview = 'Updated reply from Bot 7'
      results.push(runTimed('roster/index-deepEqual', () => {
        let reused = 0
        for (let i = 0; i < 20; i += 1) {
          const next = i % 2 === 0 ? unchangedCopy : dirtyCopy
          const res = indexRoster(next, indexed)
          if (res.rooms === indexed.rooms) reused += 1
        }
        return reused
      }, { note: '20 polls × 30 bots/15 rooms/60 models' }))
    }

    // 7. markdown/split-and-math
    if (wantsCase('markdown/split-and-math')) {
      const md10k = buildMarkdownSample(10_000)
      const md40k = buildMarkdownSample(40_000)
      let mathMod = null
      let mathSkip = null
      if (existsSync(APP_NODE_MODULES)) {
        try {
          const { outputFiles } = await build({
            stdin: { contents: `export { normalizeMathDelimiters, escapeCurrencyDollars } from './ui/src/math-render.js'`, resolveDir: APP_DIR, loader: 'js' },
            bundle: true,
            format: 'esm',
            platform: 'node',
            write: false,
            logLevel: 'silent',
            nodePaths: [APP_NODE_MODULES],
            plugins: [{
              name: 'math-bench-stubs',
              setup(bundler) {
                bundler.onResolve({ filter: /^(react|katex)$/ }, args => ({ path: args.path, namespace: 'math-stub' }))
                bundler.onLoad({ filter: /.*/, namespace: 'math-stub' }, args => ({
                  contents: args.path === 'react'
                    ? `export const createElement = () => null; export const memo = f => f; export const useEffect = () => {}; export const useMemo = f => f(); export const useState = i => [i, () => {}];`
                    : `export default {};`,
                  loader: 'js',
                }))
              },
            }],
          })
          const outDir = makeTemp('dsb-bench-math-')
          const bundleFile = join(outDir, 'math.mjs')
          writeFileSync(bundleFile, outputFiles[0].text)
          mathMod = await import(pathToFileURL(bundleFile).href)
        } catch (err) {
          mathSkip = err?.message ?? String(err)
        }
      } else {
        mathSkip = 'app/node_modules missing'
      }
      results.push(runTimed('markdown/split-and-math', () => {
        const b1 = splitMarkdownBlocks(md10k, { allowDuplicateHeadings: true })
        const b2 = splitMarkdownBlocks(md40k, { allowDuplicateHeadings: true })
        let total = (b1?.length ?? 0) + (b2?.length ?? 0)
        if (mathMod) {
          const m1 = mathMod.escapeCurrencyDollars(mathMod.normalizeMathDelimiters(md10k))
          const m2 = mathMod.escapeCurrencyDollars(mathMod.normalizeMathDelimiters(md40k))
          total += m1.length + m2.length
        }
        return total
      }, { note: mathMod ? 'split + math on 10k/40k' : `split only (${mathSkip})` }))
    }

    // 8. app/session-rows & app/log-tail
    if (wantsCase('app/session-rows')) {
      if (!existsSync(APP_NODE_MODULES)) {
        results.push({ id: 'app/session-rows', status: 'skipped', note: 'app/node_modules missing' })
      } else {
        const req = await import('node:module')
        const requireFromApp = req.createRequire(join(APP_DIR, 'package.json'))
        const assistantStream = requireFromApp.resolve('@deepseek-ai/dsh-llm/assistant-stream')
        const utilValues = requireFromApp.resolve('@deepseek-ai/dsh-util-values')
        const { outputFiles } = await build({
          stdin: {
            contents: `export { applyFrame, emptyLog } from '../ds-bot/src/client/session-log.js'\nexport { buildSessionRowParts } from './ui/src/session-transcript.js'`,
            resolveDir: APP_DIR,
            loader: 'js',
          },
          bundle: true,
          format: 'cjs',
          platform: 'browser',
          write: false,
          logLevel: 'silent',
          plugins: [{
            name: 'bench-stubs',
            setup(bundler) {
              bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
              bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
              bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'bench-stub' }))
              bundler.onLoad({ filter: /.*/, namespace: 'bench-stub' }, () => ({
                contents: `export const MarkdownText = () => null; export const writeClipboard = async () => true; export const fileExtension = () => ''; export const fileSizeText = () => '';`,
                loader: 'js',
              }))
            },
          }],
        })
        const mod = { exports: {} }
        runInNewContext(outputFiles[0].text, {
          module: mod,
          exports: mod.exports,
          require: (name) => {
            if (name === 'react') {
              return { createElement: (t, p, ...c) => ({ type: t, props: { ...p, children: c } }), Fragment: 'fragment', memo: fn => fn, useState: i => [typeof i === 'function' ? i() : i, () => {}], useRef: i => ({ current: i }), useEffect: () => {}, useLayoutEffect: () => {}, useMemo: f => f(), useCallback: f => f }
            }
            if (name === 'react-dom') return { createPortal: n => n }
            throw new Error(`unexpected require ${name}`)
          },
        })
        const { applyFrame, emptyLog, buildSessionRowParts } = mod.exports
        const events = []
        let seq = 0
        let turn = 0
        while (events.length < 300) {
          turn += 1
          const t = 1_700_000_000_000 + seq * 1000
          events.push({ seq: seq++, time: t, type: 'turn/start', data: { turn } })
          events.push({ seq: seq++, time: t + 1, type: 'user/message', data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Question ${turn}` }] } })
          events.push({ seq: seq++, time: t + 2, type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'text', text: `Reply ${turn}: explanation with \`code\` and **bold** text.` }] } } })
          events.push({ seq: seq++, time: t + 3, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
        }
        const trimmed = events.slice(0, 300)
        const snap = { type: 'snapshot', header: { id: 's1' }, cursor: trimmed.at(-1).seq, records: trimmed.map(event => ({ event })), hasMore: false }
        let baseLog = applyFrame(emptyLog(), snap).log
        baseLog = applyFrame(baseLog, { type: 'assistant-stream', frame: { type: 'start', revision: 1, attemptId: 'att-1', turn: turn + 1, step: 1, startedAfterSeq: baseLog.cursor } }).log
        const chunks = Array.from({ length: 200 }, (_, i) => `chunk ${i} streaming explanation text. `)
        results.push(runTimed('app/session-rows', () => {
          let log = baseLog
          let rows = 0
          for (let i = 0; i < chunks.length; i += 1) {
            log = applyFrame(log, { type: 'assistant-stream', frame: { type: 'chunk', revision: i + 2, attemptId: 'att-1', index: i, chunk: { type: 'text-delta', index: 0, text: chunks[i] } } }).log
            const parts = buildSessionRowParts(log, { sessionId: 's1' })
            rows += parts.committed.length + parts.live.length
          }
          return rows
        }, { note: '300 events + 200 streamed chunks', customWarmups: Math.min(warmups, 2), customRuns: Math.min(runs, 9) }))
      }
    }

    if (wantsCase('app/log-tail')) {
      const logModPath = join(APP_DIR, 'src', 'logs.mjs')
      if (!existsSync(logModPath)) {
        results.push({ id: 'app/log-tail', status: 'skipped', note: 'app/src/logs.mjs missing' })
      } else {
        const { LogFile, logNames } = await import(pathToFileURL(logModPath).href)
        const dir = makeTemp('dsb-bench-log-')
        const prefix = '2026-12-25T00:00:00.000Z [engine] bench 中文🙂 '
        const line = prefix + 'x'.repeat(180 - Buffer.byteLength(prefix) - 2) + '\r\n'
        writeFileSync(join(dir, logNames()[0]), line.repeat(Math.floor((2 * 1024 * 1024) / Buffer.byteLength(line))))
        const log = new LogFile({ dir })
        results.push(runTimed('app/log-tail', () => log.tail(5000).length, { note: '2 MiB tail(5000)' }))
      }
    }

    // 9. async/side-chat-snapshot
    if (wantsCase('async/side-chat-snapshot')) {
      const messages = []
      for (let i = 0; i < 40; i += 1) {
        messages.push({ role: 'user', content: [{ type: 'text', text: `User turn ${i}: investigate module ${i}.` }] })
        messages.push({ role: 'assistant', content: [{ type: 'text', text: `Assistant turn ${i}: checked details and prepared patch.` }] })
      }
      // Trailing unpaired tool call that trimToolBoundary must exclude.
      messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: 'tc-open', name: 'bash', arguments: '{"command":"sleep 10"}' }] })
      const fakeSession = {
        id: 'sess-side-bench',
        seq: 82,
        requestHeader: () => ({ config: { provider: 'mock', model: 'mock-1', temperature: 0.2 }, tools: [{ name: 'read' }, { name: 'edit' }] }),
        deriveMessages: () => messages,
        toolHistory: () => [{ id: 'tc-1', name: 'read' }],
      }
      const fakeRt = {
        tagUsage: msgs => msgs,
        assembleLlm: async (opts) => ({
          finish: { kind: 'stop' },
          blocks: () => [{ type: 'text', text: `ok:${opts.messages.length}:${opts.tools?.length ?? 0}` }],
        }),
      }
      let prefixOk = true
      const baseToolsLen = fakeSession.requestHeader().tools.length
      results.push(await runTimedAsync('async/side-chat-snapshot', async () => {
        let total = 0
        for (let i = 0; i < 20; i += 1) {
          const snap = snapshotOf(fakeSession, null)
          if (snap.messages.length !== 80 || snap.header.tools.length !== baseToolsLen) prefixOk = false
          const ans = await callAside(null, fakeRt, snap, {
            question: `quick question ${i}`,
            promptFor: q => q,
            kind: 'side',
          })
          total += ans.text?.length ?? 0
        }
        return total
      }, { note: `20 snapshot+mock callAside; prefixStable=${prefixOk}` }))
    }
  } finally {
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) } catch {}
    }
  }

  emitReport({
    mode: 'offline',
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    timestamp: new Date().toISOString(),
    runs,
    warmups,
    results,
  })
}

function emitReport(report) {
  let baselineMap = null
  if (args.baseline) {
    if (!existsSync(args.baseline)) {
      console.error(`Error: baseline file not found: ${args.baseline}`)
      process.exit(2)
      return
    }
    const base = JSON.parse(readFileSync(args.baseline, 'utf8'))
    baselineMap = new Map((base.results ?? []).filter(r => r.status === 'ok').map(r => [r.id, r.medianMs]))
    for (const r of report.results) {
      if (r.status === 'ok' && baselineMap.has(r.id)) {
        const before = baselineMap.get(r.id)
        const after = r.medianMs
        r.baselineMedianMs = before
        r.speedup = after > 0 ? Math.round((before / after) * 100) / 100 : null
        r.deltaPct = before > 0 ? Math.round(((after - before) / before) * 1000) / 10 : null
      }
    }
  }
  if (args.out) {
    writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n')
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`DS Bot overall benchmark (${report.mode}) — Node ${report.node ?? process.version} on ${report.platform ?? `${process.platform}/${process.arch}`}`)
  const hasBase = baselineMap !== null
  console.log(hasBase
    ? '| Benchmark | Before (ms) | After (ms) | p95 (ms) | Speedup | Delta | Note |'
    : '| Benchmark | Median (ms) | Mean (ms) | p95 (ms) | Note |')
  console.log(hasBase
    ? '|---|---:|---:|---:|---:|---:|---|'
    : '|---|---:|---:|---:|---|')
  for (const r of report.results) {
    if (r.status !== 'ok') {
      console.log(hasBase
        ? `| ${r.id} | - | SKIP | - | - | - | ${r.note ?? ''} |`
        : `| ${r.id} | SKIP | - | - | ${r.note ?? ''} |`)
      continue
    }
    if (hasBase) {
      const before = r.baselineMedianMs !== undefined ? r.baselineMedianMs.toFixed(3) : '-'
      const speedup = r.speedup !== undefined && r.speedup !== null ? `${r.speedup.toFixed(2)}×` : '-'
      const delta = r.deltaPct !== undefined && r.deltaPct !== null ? `${r.deltaPct > 0 ? '+' : ''}${r.deltaPct.toFixed(1)}%` : '-'
      console.log(`| ${r.id} | ${before} | ${r.medianMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${speedup} | ${delta} | ${r.note ?? ''} |`)
    } else {
      console.log(`| ${r.id} | ${r.medianMs.toFixed(3)} | ${r.meanMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.note ?? ''} |`)
    }
  }
}

if (realModelMode) {
  await runRealModelBench()
} else {
  await runOfflineBench()
}
