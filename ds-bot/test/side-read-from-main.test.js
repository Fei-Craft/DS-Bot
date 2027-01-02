import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { ANCHOR_LINE_MAX, GROUP_ONLY_TOOLS } from '../src/host/constants.js'
import { HOT_DATA_PLANE_TOOLS, classifyToolTier } from '../src/host/code-mode/catalog-lock.js'
import { READ_ONLY_TOOLS } from '../src/host/code-mode/dispatcher.js'
import { buildBindings, renderScriptSdk } from '../src/host/code-mode/sdk-gen.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { DEFAULT_CORE_TOOLS, LoopbackMcp, META_CALL_TOOL, META_LIST_TOOLS, packMcpTools } from '../src/host/local-agents/mcp.js'
import { fakeContext } from './fake-ctx.js'

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const stop = text => [{ type: 'text-delta', index: 0, text }, { type: 'finish', reason: { kind: 'stop' } }]

function deferred() {
  let resolve
  let reject
  let settled = false
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return {
    promise,
    resolve() { if (!settled) { settled = true; resolve() } },
    reject(error) { if (!settled) { settled = true; reject(error) } },
  }
}

const makeTeam = (extra = {}) => ({
  version: 1,
  mainBotIds: ['b1'],
  whaleStored: true,
  revision: 3,
  bots: {
    b1: {
      id: 'b1', sessionId: 's-b1', name: 'Chief', capabilities: [], color: 'deepseek', createdAt: 1,
      segments: [],
    },
    b2: {
      id: 'b2', sessionId: 's-b2', name: 'PrivatePeer', private: true, capabilities: [], color: 'blue', createdAt: 2,
      segments: [],
    },
  },
  rooms: {
    r1: {
      id: 'r1', named: true, name: 'Launch', members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', notice: '',
      log: [],
      sessions: { b1: 'g-b1', b2: 'g-b2' },
      segments: { b1: [], b2: [] },
    },
  },
  agents: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  works: {},
  questions: {},
  views: {},
  prefs: {},
  ...extra,
})

function makeSession(id, { messages = [user('Main hello')], header, seq = 2 } = {}) {
  return {
    id,
    seq,
    events: [{ seq: 1, time: 1_700_000_000_000, type: 'user/message', data: { content: [{ type: 'text', text: 'Main hello' }] } }],
    messages,
    header,
    history: [],
    inheritedEventCount: 0,
    deriveMessages() {
      return this.messages.map(m => ({ ...m, content: Array.isArray(m.content) ? m.content.map(b => ({ ...b })) : m.content }))
    },
    toolHistory() { return this.history },
    requestHeader() { return this.header },
    snapshotEvents() { return this.events },
  }
}

async function setup({ state = makeTeam(), side = {}, foreignLock = false, gate = false, scripts = [], redact } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-side-main-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  for (const [botId, chats] of Object.entries(side)) {
    mkdirSync(join(home, 'side'), { recursive: true })
    writeFileSync(join(home, 'side', `${botId}.json`), JSON.stringify(chats))
  }
  if (foreignLock) {
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  }
  const header = {
    config: { provider: 'deepseek', model: 'aside-model', reasoningEffort: 'high', maxTokens: 8000 },
    tools: [{ name: 'read' }],
  }
  const sessions = new Map([
    ['s-b1', makeSession('s-b1', { header })],
    ['s-b2', makeSession('s-b2', { header })],
    ['g-b1', makeSession('g-b1', { header })],
    ['g-b2', makeSession('g-b2', { header })],
  ])
  const gates = []
  const queue = [...scripts]
  const ctx = fakeContext()
  ctx.llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({ reasoning: { efforts: [] }, context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
    async* stream(options) {
      if (gate) {
        const hold = deferred()
        gates.push(hold)
        const abort = () => hold.reject(Object.assign(new Error('This aside was cancelled.'), { name: 'AbortError' }))
        options.signal?.addEventListener('abort', abort, { once: true })
        try {
          if (options.signal?.aborted) abort()
          await hold.promise
        } finally {
          options.signal?.removeEventListener('abort', abort)
        }
      }
      for (const chunk of queue.shift() ?? stop('Live side answer.')) yield chunk
    },
  }
  ctx.sessionController = {
    resolveAgent: async (sessionId) => {
      const found = sessions.get(sessionId)
      if (!found) throw new Error(`no session ${sessionId}`)
      return { agent: { id: sessionId, session: found } }
    },
    list: async () => ({ items: [] }),
    projections: async () => null,
    page: async (sessionId) => {
      const found = sessions.get(sessionId)
      return { records: found?.events ?? [], hasMore: false }
    },
    selectModel: async () => {},
    prompt: async () => {},
  }
  ctx.sessions = { flush: async () => {}, messageProjections: [] }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.sessionTitle = { rename: async () => {} }

  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  if (typeof redact === 'function') rt.redactSecrets = redact
  await rt.load()
  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  assert.ok(readOwnChat, 'read_own_chat tool must be registered')

  const stopEnv = async () => {
    for (const hold of gates) hold.resolve()
    for (const entry of Object.values(rt.sideView?.() ?? {}).flatMap(chats => chats.flatMap(chat => chat.entries ?? []))) {
      await rt.sideJoin(entry.id)
    }
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  return { home, ctx, rt, readOwnChat, gates, stop: stopEnv }
}

const mcpPost = async (url, token, body) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  const jsonLine = raw.startsWith('data:')
    ? raw.split(/\r?\n/).filter(line => line.startsWith('data:')).at(-1).slice(5).trim()
    : raw
  return { status: res.status, body: JSON.parse(jsonLine) }
}

test('side.js read-only host API preserves all fields, returns defensive clones, isolates Bots, and respects read-only hosts', async (t) => {
  const seeded = {
    b1: [
      {
        id: 'chat-old',
        botId: 'b1',
        createdAt: 1000,
        updatedAt: 2000,
        entries: [
          { id: 'e1', question: 'First Q', answer: 'First A', status: 'done', createdAt: 1500, finishedAt: 1900 },
        ],
      },
      {
        id: 'chat-new',
        botId: 'b1',
        createdAt: 3000,
        updatedAt: 4000,
        entries: [
          { id: 'e2', question: 'Live Q', answer: '', status: 'answering', createdAt: 3500 },
          { id: 'e3', question: 'Cut Q', answer: 'Partial', status: 'failed', error: 'Answer cut off at the output limit.', finish: 'max-tokens', createdAt: 3600, finishedAt: 3900 },
        ],
      },
    ],
    b2: [
      {
        id: 'b2-secret-chat',
        botId: 'b2',
        createdAt: 5000,
        updatedAt: 5000,
        entries: [{ id: 'e-b2', question: 'Secret', answer: 'Top secret', status: 'done', createdAt: 5000, finishedAt: 5000 }],
      },
    ],
  }

  // Read-only host (foreignLock): never mutates disk and preserves 'answering' untouched.
  const ro = await setup({ side: seeded, foreignLock: true })
  t.after(() => ro.stop())
  assert.equal(typeof ro.rt.readOnly(), 'string')

  const list = await ro.rt.listSideChats('b1')
  assert.equal(list.length, 2)
  assert.deepEqual(list.map(c => c.id), ['chat-new', 'chat-old'], 'listSideChats sorts newest updatedAt first')
  assert.equal(list[0].entries[0].status, 'answering')
  assert.equal(list[0].entries[0].error, undefined)
  assert.equal(list[0].entries[1].status, 'failed')
  assert.equal(list[0].entries[1].error, 'Answer cut off at the output limit.')
  assert.equal(list[0].entries[1].finish, 'max-tokens')
  assert.equal(list[0].entries[1].finishedAt, 3900)

  // Disk file stayed untouched by read-only host.
  const onDisk = JSON.parse(readFileSync(join(ro.home, 'side', 'b1.json'), 'utf8'))
  assert.equal(onDisk.find(c => c.id === 'chat-new').entries[0].status, 'answering')

  // Mutating returned snapshot never leaks into internal cache.
  list[0].entries[0].question = 'MUTATED'
  const fresh = await ro.rt.getSideChat('b1', 'chat-new')
  assert.equal(fresh.entries[0].question, 'Live Q')

  // Unknown botId or cross-Bot chatId returns empty/undefined.
  assert.deepEqual(await ro.rt.listSideChats('no-such-bot'), [])
  assert.equal(await ro.rt.getSideChat('b1', 'b2-secret-chat'), undefined)
  assert.equal(await ro.rt.getSideChat('no-such-bot', 'chat-new'), undefined)
  assert.equal(await ro.rt.getSideChat('b1', '   '), undefined)
})

test('read_own_chat handles empty side chats cleanly without altering overview output', async (t) => {
  const env = await setup()
  t.after(() => env.stop())
  const dm = { agent: { id: 's-b1' } }

  assert.equal(await env.readOwnChat.execute({ view: 'sides' }, dm), 'You have no side chats.')
  assert.equal(await env.readOwnChat.execute({ side: 'latest' }, dm), 'You have no side chats.')
  assert.equal(await env.readOwnChat.execute({ side: 'missing-id' }, dm), 'You have no side chats.')

  const overview = await env.readOwnChat.execute({ view: 'overview' }, dm)
  assert.match(overview, /Your own chat overview/)
  assert.doesNotMatch(overview, /Side chats \(/)
})

test('read_own_chat lists, searches, and reads multiple side chats by id and latest, including all entry statuses and secret redaction', async (t) => {
  const env = await setup({
    gate: true,
    redact: text => String(text).replace(/SECRET_TOKEN_XYZ/g, '[REDACTED]'),
    side: {
      b1: [
        {
          id: 'side-alpha',
          botId: 'b1',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_060_000,
          entries: [
            {
              id: 'e-done',
              question: 'Should we keep Redis cache TTL at 5m? token=SECRET_TOKEN_XYZ',
              answer: 'Yes, 5m TTL avoids stampedes and keeps memory bounded.',
              status: 'done',
              createdAt: 1_700_000_010_000,
              finishedAt: 1_700_000_020_000,
            },
            {
              id: 'e-cancelled',
              question: 'Draft the full migration script',
              answer: '',
              status: 'cancelled',
              createdAt: 1_700_000_030_000,
              finishedAt: 1_700_000_035_000,
            },
            {
              id: 'e-failed-cutoff',
              question: 'Explain all 40 edge cases',
              answer: 'Case 1: retry with jitter.',
              status: 'failed',
              error: 'Answer cut off at the output limit. SECRET_TOKEN_XYZ',
              finish: 'max-tokens',
              createdAt: 1_700_000_040_000,
              finishedAt: 1_700_000_050_000,
            },
            {
              id: 'e-failed-empty',
              question: 'Check rate limit',
              answer: '',
              status: 'failed',
              error: 'provider 429',
              createdAt: 1_700_000_055_000,
              finishedAt: 1_700_000_060_000,
            },
          ],
        },
        {
          id: 'side-beta',
          botId: 'b1',
          createdAt: 1_700_000_100_000,
          updatedAt: 1_700_000_200_000,
          entries: [
            {
              id: 'e-beta-1',
              question: 'Compare Postgres vs SQLite for audit log',
              answer: 'SQLite WAL fits single-host local writes; use Postgres only for multi-node.',
              status: 'done',
              createdAt: 1_700_000_150_000,
              finishedAt: 1_700_000_200_000,
            },
          ],
        },
        {
          // Newer empty side chat should NOT mask side-beta when asking for side: "latest".
          id: 'side-blank',
          botId: 'b1',
          createdAt: 1_700_000_300_000,
          updatedAt: 1_700_000_300_000,
          entries: [],
        },
      ],
    },
  })
  t.after(() => env.stop())

  const dm = { agent: { id: 's-b1' } }

  // 1) Overview lists side chats with status summaries and redacted previews.
  const overview = await env.readOwnChat.execute({ view: 'overview' }, dm)
  assert.match(overview, /Side chats \(3;/)
  assert.match(overview, /side "side-alpha".*4 Q&A \(2 failed, 1 cancelled\)/)
  assert.match(overview, /side "side-beta".*1 Q&A/)
  assert.doesNotMatch(overview, /SECRET_TOKEN_XYZ/)

  // 2) view: "sides" lists all side chats newest first and respects limit.
  const listed = await env.readOwnChat.execute({ view: 'sides' }, dm)
  assert.match(listed, /Your side chats \(3 total, newest first/)
  assert.ok(listed.indexOf('side-blank') < listed.indexOf('side-beta'))
  assert.ok(listed.indexOf('side-beta') < listed.indexOf('side-alpha'))

  const limited = await env.readOwnChat.execute({ view: 'sides', limit: 2 }, dm)
  assert.match(limited, /Showing 2 of 3 side chats/)

  // 3) side: "latest" selects the freshest non-empty side chat (side-beta, skipping side-blank).
  const latest = await env.readOwnChat.execute({ side: 'latest' }, dm)
  assert.match(latest, /Side chat "side-beta"/)
  assert.match(latest, /Compare Postgres vs SQLite for audit log/)
  assert.match(latest, /SQLite WAL fits single-host local writes/)

  // 4) Reading side-alpha by exact id renders done / cancelled / failed (with partial & empty) + redaction.
  const alpha = await env.readOwnChat.execute({ side: 'side-alpha' }, dm)
  assert.match(alpha, /\[#1 .* done\]/)
  assert.match(alpha, /token=\[REDACTED\]/)
  assert.doesNotMatch(alpha, /SECRET_TOKEN_XYZ/)
  assert.match(alpha, /\[#2 .* cancelled \(stopped before completion\)\]/)
  assert.match(alpha, /A: \(cancelled before completion; no final answer\)/)
  assert.match(alpha, /\[#3 .* failed \(Answer cut off at the output limit\. \[REDACTED\]\)\]/)
  assert.match(alpha, /A \(incomplete — failed: Answer cut off at the output limit\. \[REDACTED\]\): Case 1: retry with jitter\./)
  assert.match(alpha, /\[#4 .* failed \(provider 429\)\]/)
  assert.match(alpha, /A: \(failed: provider 429\)/)

  // 5) Live in-flight 'answering' entry from sideAsk is visible immediately and clearly marked IN PROGRESS.
  const asked = await env.rt.sideAsk({ sessionId: 's-b1', text: 'Is the deploy pipeline green?' })
  const live = await env.readOwnChat.execute({ view: 'sides', side: asked.chatId }, dm)
  assert.match(live, /answering \(IN PROGRESS — answer not finished yet\)/)
  assert.match(live, /Is the deploy pipeline green\?/)
  assert.match(live, /still answering; do not treat as final/)
  env.gates[0].resolve()
  await env.rt.sideJoin(asked.entryId)
  const settled = await env.readOwnChat.execute({ side: asked.chatId }, dm)
  assert.match(settled, /done\]/)
  assert.match(settled, /Live side answer\./)

  // 6) Reading an empty side chat by explicit id reports clearly.
  const blank = await env.readOwnChat.execute({ side: 'side-blank' }, dm)
  assert.match(blank, /Side chat "side-blank".*has no questions yet/)

  // 7) Search across all side chats (exact all-terms first, then partial match, then miss) and within one side chat.
  const exactSearch = await env.readOwnChat.execute({ view: 'sides', query: 'Redis stampedes' }, dm)
  assert.match(exactSearch, /Side chat matches for "Redis stampedes" \(1\)/)
  assert.match(exactSearch, /side "side-alpha" \[#1\/4/)

  const partialSearch = await env.readOwnChat.execute({ view: 'sides', query: 'SQLite nonexistent_term' }, dm)
  assert.match(partialSearch, /Side chat partial matches for "SQLite nonexistent_term"/)
  assert.match(partialSearch, /side "side-beta"/)

  const missSearch = await env.readOwnChat.execute({ view: 'sides', query: 'totally_absent_keyword' }, dm)
  assert.match(missSearch, /No side chat entries matched "totally_absent_keyword"/)

  const inChatSearch = await env.readOwnChat.execute({ side: 'side-alpha', query: 'jitter' }, dm)
  assert.match(inChatSearch, /matched "jitter"/)
  assert.match(inChatSearch, /Case 1: retry with jitter/)
  assert.doesNotMatch(inChatSearch, /Redis cache/)

  // 8) limit on a single side chat returns latest N entries.
  const latestTwo = await env.readOwnChat.execute({ side: 'side-alpha', limit: 2 }, dm)
  assert.match(latestTwo, /Showing latest 2 of 4 entries/)
  assert.match(latestTwo, /\[#3/)
  assert.match(latestTwo, /\[#4/)
  assert.doesNotMatch(latestTwo, /\[#1/)
})

test('read_own_chat paginates long side chat transcripts with offset and surrogate-safe boundaries', async (t) => {
  const longAnswer = `HEAD_MARKER_${'A'.repeat(ANCHOR_LINE_MAX - 20)}🚀${'B'.repeat(2500)}_TAIL_MARKER`
  const env = await setup({
    side: {
      b1: [
        {
          id: 'side-long',
          botId: 'b1',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          entries: [
            {
              id: 'e-long',
              question: 'Give me the detailed architecture spec',
              answer: longAnswer,
              status: 'done',
              createdAt: 1_700_000_000_000,
              finishedAt: 1_700_000_010_000,
            },
          ],
        },
      ],
    },
  })
  t.after(() => env.stop())

  const dm = { agent: { id: 's-b1' } }
  const page1 = await env.readOwnChat.execute({ side: 'latest' }, dm)
  assert.match(page1, /HEAD_MARKER_/)
  assert.doesNotMatch(page1, /_TAIL_MARKER/)
  const nextMatch = /pass side: "side-long", offset: (\d+) to read more/.exec(page1)
  assert.ok(nextMatch, `expected pinned pagination hint, got:\n${page1.slice(-300)}`)

  const nextOffset = Number(nextMatch[1])
  const page2 = await env.readOwnChat.execute({ side: 'side-long', offset: nextOffset }, dm)
  assert.match(page2, /_TAIL_MARKER/)
  assert.match(page2, /end of side chat transcript/)

  // Verify no lone surrogates were produced across the boundary split.
  const hasLoneSurrogate = text => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)
  assert.equal(hasLoneSurrogate(page1), false)
  assert.equal(hasLoneSurrogate(page2), false)

  // Out-of-range offset returns a clear boundary message.
  const pastEnd = await env.readOwnChat.execute({ side: 'side-long', offset: 999_999 }, dm)
  assert.match(pastEnd, /past the end of this side chat transcript/)
})

test('read_own_chat enforces single-Bot isolation and group chat privacy/lookup boundaries', async (t) => {
  const env = await setup({
    side: {
      b1: [
        {
          id: 'b1-side-1',
          botId: 'b1',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          entries: [
            { id: 'e1', question: 'Chief private note', answer: 'Keep roadmap quiet.', status: 'done', createdAt: 1_700_000_000_000, finishedAt: 1_700_000_001_000 },
          ],
        },
      ],
      b2: [
        {
          id: 'b2-private-side',
          botId: 'b2',
          createdAt: 1_700_000_500_000,
          updatedAt: 1_700_000_500_000,
          entries: [
            { id: 'e2', question: 'PrivatePeer secret phrase ZEBRA_99', answer: 'Classified payload.', status: 'done', createdAt: 1_700_000_500_000, finishedAt: 1_700_000_501_000 },
          ],
        },
      ],
    },
  })
  t.after(() => env.stop())

  const b1Dm = { agent: { id: 's-b1' } }
  const b1Group = { agent: { id: 'g-b1' } }

  // 1) Cross-Bot isolation: b1 cannot list, search, or fetch b2's side chat by id.
  const b1List = await env.readOwnChat.execute({ view: 'sides' }, b1Dm)
  assert.match(b1List, /b1-side-1/)
  assert.doesNotMatch(b1List, /b2-private-side|ZEBRA_99|Classified/)

  const b1CrossId = await env.readOwnChat.execute({ side: 'b2-private-side' }, b1Dm)
  assert.match(b1CrossId, /No side chat with id "b2-private-side" was found/)

  const b1CrossSearch = await env.readOwnChat.execute({ view: 'sides', query: 'ZEBRA_99' }, b1Dm)
  assert.match(b1CrossSearch, /No side chat entries matched "ZEBRA_99"/)

  // 2) Incompatible scope combinations are rejected BEFORE logging any group lookup.
  const badGroup = await env.readOwnChat.execute({ view: 'sides', group: 'Launch' }, b1Group)
  assert.match(badGroup, /Side chats belong to your private chat only/)
  const badTask = await env.readOwnChat.execute({ side: 'latest', task: 't1' }, b1Group)
  assert.match(badTask, /Side chats belong to your private chat only/)
  const badCallId = await env.readOwnChat.execute({ side: 'latest', call_id: 'c1' }, b1Dm)
  assert.match(badCallId, /do not execute tools/)
  assert.deepEqual(env.rt.state.rooms.r1.log.filter(row => row.kind === 'lookup'), [])

  // 3) Group-scoped overview does NOT leak private side chats and emits no cross-boundary lookup.
  const groupOverview = await env.readOwnChat.execute({ view: 'overview', group: 'Launch' }, b1Group)
  assert.doesNotMatch(groupOverview, /Side chats \(|b1-side-1|Chief private note/)
  assert.deepEqual(env.rt.state.rooms.r1.log.filter(row => row.kind === 'lookup'), [])

  // 4) Reading own private side chats from inside a group logs privacy-preserving 'sides'/'side' lookup
  //    without exposing the private side chat id or search query to the group room.
  const fromGroupList = await env.readOwnChat.execute({ view: 'sides', query: 'roadmap' }, b1Group)
  assert.match(fromGroupList, /Keep roadmap quiet/)
  const fromGroupRead = await env.readOwnChat.execute({ side: 'b1-side-1' }, b1Group)
  assert.match(fromGroupRead, /Chief private note/)

  const lookups = env.rt.state.rooms.r1.log.filter(row => row.kind === 'lookup').map(row => row.text)
  assert.deepEqual(lookups, ['sides', 'side'])
  assert.equal(lookups.some(text => text.includes('b1-side-1') || text.includes('roadmap')), false)
})

test('read_own_chat side chat parameters are exposed via LoopbackMcp (local CLI agents) and Code Mode SDK', async (t) => {
  const env = await setup({
    side: {
      b1: [
        {
          id: 'mcp-side-1',
          botId: 'b1',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          entries: [
            { id: 'e-mcp', question: 'Which port for staging?', answer: 'Use port 8443.', status: 'done', createdAt: 1_700_000_000_000, finishedAt: 1_700_000_001_000 },
          ],
        },
      ],
    },
  })
  t.after(() => env.stop())

  // 1) Unbudgeted MCP Loopback (Claude Code / Codex / OpenCode): read_own_chat is directly listed
  //    with flattened schema exposing view "sides" and side param, and executes side: "latest".
  assert.ok(DEFAULT_CORE_TOOLS.includes('read_own_chat'), 'read_own_chat stays in MCP Tier 1 core tools')
  const groupOnly = new Set(GROUP_ONLY_TOOLS)
  const dmTeamTools = env.rt.teamTools.filter(tool => !groupOnly.has(tool.name))

  const directMcp = new LoopbackMcp(
    () => dmTeamTools,
    async (call) => {
      const tool = dmTeamTools.find(item => item.name === call.name)
      const text = await tool.execute(call.arguments ?? {}, { agent: { id: 's-b1' } })
      return { text }
    },
  )
  const directUrl = await directMcp.listen()
  t.after(() => {
    directMcp.close()
    directMcp.server.closeAllConnections()
  })

  const listed = await mcpPost(directUrl, directMcp.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  assert.equal(listed.status, 200)
  const mcpTool = listed.body.result.tools.find(tool => tool.name === 'read_own_chat')
  assert.ok(mcpTool, 'read_own_chat must be directly listed over unbudgeted MCP')
  assert.deepEqual(mcpTool.inputSchema.properties.view.enum, ['overview', 'browse', 'tools', 'sides'])
  assert.equal(mcpTool.inputSchema.properties.side.type, 'string')

  const called = await mcpPost(directUrl, directMcp.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'read_own_chat', arguments: { side: 'latest' } },
  })
  assert.equal(called.status, 200)
  assert.equal(called.body.result.isError, false)
  assert.match(called.body.result.content[0].text, /Use port 8443\./)

  // 2) Budgeted MCP Loopback (Antigravity 16 KiB progressive disclosure): stays within budget,
  //    exposes updated schema via direct list or dsbot_list_tools, and executes via direct or dsbot_call_tool.
  const budget = ENGINES['local-antigravity'].mcpSchemaBudget
  const packedFull = packMcpTools(env.rt.teamTools, { schemaBudget: budget })
  const totalBytes = packedFull.tools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), 'utf8'), 0)
  assert.ok(totalBytes <= budget, `packed MCP teamTools (${totalBytes} B) must remain <= budget (${budget} B)`)

  const fullMcp = new LoopbackMcp(
    () => env.rt.teamTools,
    async (call) => {
      const tool = env.rt.teamTools.find(item => item.name === call.name)
      const text = await tool.execute(call.arguments ?? {}, { agent: { id: 's-b1' } })
      return { text }
    },
    { schemaBudget: budget },
  )
  const fullUrl = await fullMcp.listen()
  t.after(() => {
    fullMcp.close()
    fullMcp.server.closeAllConnections()
  })
  const fullListed = await mcpPost(fullUrl, fullMcp.token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.equal(fullListed.status, 200)
  const inspected = await mcpPost(fullUrl, fullMcp.token, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: META_LIST_TOOLS, arguments: { name: 'read_own_chat' } },
  })
  assert.equal(inspected.status, 200)
  assert.equal(inspected.body.result.isError, false)
  assert.match(inspected.body.result.content[0].text, /"sides"/)
  const deferredCall = await mcpPost(fullUrl, fullMcp.token, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: META_CALL_TOOL, arguments: { name: 'read_own_chat', arguments: { view: 'sides' } } },
  })
  assert.equal(deferredCall.status, 200)
  assert.equal(deferredCall.body.result.isError, false)
  assert.match(deferredCall.body.result.content[0].text, /mcp-side-1/)

  // 2) Code Mode exposure & read-only classification.
  assert.equal(READ_ONLY_TOOLS.has('read_own_chat'), true)
  assert.equal(HOT_DATA_PLANE_TOOLS.has('read_own_chat'), true)
  assert.equal(classifyToolTier('read_own_chat'), 'hot-data')

  const bindings = buildBindings([env.readOwnChat])
  assert.equal(bindings.length, 1)
  assert.equal(bindings[0].toolName, 'read_own_chat')
  const sdk = renderScriptSdk([env.readOwnChat])
  assert.match(sdk, /read_own_chat/)
  assert.match(sdk, /"sides"/)
  assert.match(sdk, /side\?:\s*string/)
})
