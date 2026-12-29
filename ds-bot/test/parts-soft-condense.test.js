import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const VALID_NOTE = ['Goals', 'Constraints and preferences', 'Progress', 'Decisions', 'Facts to keep', 'Open threads', 'Next step', 'Where to look']
  .map(name => `## ${name}\n- ok`)
  .join('\n\n')

// Window 50,000, reserve 4,000 (defaultMaxTokens) -> usable 46,000, hard 43,700.
// checkRatio 0.8 gives a 36,800 ratio line; a binding global checkTokens 12,000
// lowers the check line to 12,000 and the mid-turn soft line to 18,000.
const SOFT_CONFIG = { checkRatio: 0.8, checkTokens: 12_000 }

function buildSoftHost({
  tokens = 38_000,
  config = SOFT_CONFIG,
  withEngine = true,
  pruner = undefined,
  warm = false,
  onCompact = () => null,
} = {}) {
  let currentTokens = tokens
  let condenseCalls = 0
  const services = {
    tokenMeter: { measure: () => ({ totalTokens: currentTokens }) },
  }
  if (withEngine) {
    services.compaction = {
      compactRegion: async () => {
        condenseCalls += 1
        return onCompact()
      },
      compactIfNeeded: async () => {
        condenseCalls += 1
        return onCompact()
      },
      compactNow: async () => undefined,
      summarize: async () => ({ summary: [] }),
    }
  }
  if (pruner !== undefined) services.toolResultPruner = pruner
  const ctx = fakeContext({ services })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }),
    stream: (req) => {
      const isSteward = req?.system?.includes('context steward') === true
      const text = isSteward ? JSON.stringify({ action: 'switch', reason: 'done' }) : VALID_NOTE
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const bot = { id: 'b1', name: 'Chief', sessionId: 's1', model: 'mock/m', segments: [] }
  const session = {
    id: 's1', seq: 2, header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } }],
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', status: 'running', session,
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const rt = {
    ctx, home: '/unused', config,
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live: new Map(), liveOf: () => ({}), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'run task' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => 's2',
    desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
    ...(warm ? { prefixTracker: { isSessionPrefixWarm: () => true } } : {}),
  }
  installParts(rt)
  for (const listener of ctx.listeners.get('agent/created') ?? []) listener({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))
  const next = { kind: 'continue' }
  const runStep = (step, signal = new AbortController().signal) => preStep({ agent, step, messages: [], signal }, () => next)
  return {
    rt, ctx, agent, runStep, next,
    counts: () => ({ condenseCalls }),
    setTokens: value => { currentTokens = value },
    getTokens: () => currentTokens,
  }
}

test('lowering the effective thresholds mid-turn clears a spent soft-line latch', async () => {
  const config = { checkRatio: 0.8, checkTokens: 12_000 }
  const host = buildSoftHost({ tokens: 38_000, config, onCompact: () => null })
  // Step 1: soft line 18,000; condense fails and latches the soft line.
  await host.runStep(1)
  assert.equal(host.counts().condenseCalls, 1)
  // A second step at the same thresholds stays suppressed by the spent latch.
  await host.runStep(2)
  assert.equal(host.counts().condenseCalls, 1, 'the spent latch still suppresses a retry at unchanged thresholds')
  // Lower check 12,000 -> 8,000 mid-turn: the soft line becomes 12,000 and the
  // stale latch written for the old line must no longer block condense. Grow past
  // the C/4 gate as well so the soft branch is actually reached.
  config.checkTokens = 8_000
  host.setTokens(41_000)
  await host.runStep(3)
  assert.equal(host.counts().condenseCalls, 2, 'a threshold change clears the stale soft latch')
})

test('a failed soft-line condense still lets later steps prune below the soft line', async () => {
  let prunable = false
  let pruneCalls = 0
  let host
  host = buildSoftHost({
    tokens: 38_000,
    // The compaction engine declines every attempt (returns null -> condense false).
    onCompact: () => null,
    pruner: {
      pruneContent: () => (prunable ? [{ type: 'text', text: '[pruned]' }] : null),
      pruneSession: () => {
        pruneCalls += 1
        if (!prunable) return { pruned: [], charsRemoved: 0 }
        host.setTokens(15_000)
        return { pruned: [{ originalSeq: 1 }], charsRemoved: 30_000 }
      },
    },
  })

  // Step 1: in [soft 18k, hard 43.7k); nothing prunable; condense fails and latches.
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 1, 'soft step must attempt pruning before condense')
  assert.equal(host.counts().condenseCalls, 1, 'failed condense was attempted once')
  assert.equal(host.getTokens(), 38_000)

  // Step 2: grew past check/4 (12k/4=3k) above the post-failure partBase (38k).
  // The latch must NOT block pruning; pruning alone drops below the soft line.
  prunable = true
  host.setTokens(41_500)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 2, 'pruning must run again even while the soft latch is spent')
  assert.equal(host.counts().condenseCalls, 1, 'the spent latch still suppresses a second condense')
  assert.equal(host.getTokens(), 15_000)

  // Step 3: pruning below the soft line cleared the latch, so condense resumes.
  prunable = false
  host.setTokens(24_000)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(host.counts().condenseCalls, 2, 'dropping below soft re-arms soft compaction')
})

test('a spent soft-line latch still prunes tool results on a warm cache', async () => {
  let prunable = false
  let pruneCalls = 0
  let host
  host = buildSoftHost({
    tokens: 38_000,
    warm: true,
    // The compaction engine declines every attempt (returns null -> condense false).
    onCompact: () => null,
    pruner: {
      pruneContent: () => [{ type: 'text', text: '[pruned]' }],
      pruneSession: () => {
        pruneCalls += 1
        if (!prunable) return { pruned: [], charsRemoved: 0 }
        host.setTokens(15_000)
        return { pruned: [{ originalSeq: 1 }], charsRemoved: 30_000 }
      },
    },
  })

  // Step 1: warm cache skips the pre-condense prune; condense fails, its warm-cache
  // fallback prunes (nothing prunable yet), and the failed pass latches the soft line.
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 1)
  assert.equal(host.counts().condenseCalls, 1)
  assert.equal(host.getTokens(), 38_000)

  // Step 2: still in [soft, hard), warm, with the latch spent. The latch must NOT make
  // skipPruneForWarmCache skip pruneToolResults: pruning runs, drops below soft and clears it.
  prunable = true
  host.setTokens(41_500)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 2, 'warm-cache pruning must run even while the soft latch is spent')
  assert.equal(host.counts().condenseCalls, 1, 'the spent latch still suppresses condense')
  assert.equal(host.getTokens(), 15_000)

  // Step 3: below soft again, condense is re-armed.
  prunable = false
  host.setTokens(24_000)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(host.counts().condenseCalls, 2, 'dropping below soft re-arms soft compaction')
})

test('without a compaction engine soft-line pruning runs every step and never latches', async () => {
  let pruneTo = 20_000
  let pruneCalls = 0
  let host
  host = buildSoftHost({
    tokens: 38_000,
    withEngine: false,
    pruner: {
      pruneContent: () => [{ type: 'text', text: '[pruned]' }],
      pruneSession: () => {
        pruneCalls += 1
        host.setTokens(pruneTo)
        return { pruned: [{ originalSeq: 1 }], charsRemoved: 10_000 }
      },
    },
  })

  // Step 1: pruning helps but stays at 20k >= soft 18k; no engine means no condense.
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 1)
  assert.equal(host.getTokens(), 20_000)

  // Step 2: grew past check/4 (3k) above partBase 20k -> pruning triggers again.
  pruneTo = 14_000
  host.setTokens(24_000)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(pruneCalls, 2, 'no soft latch may be written when no compaction engine exists')
  assert.equal(host.getTokens(), 14_000)
})

test('an aborted soft step skips condense and does not latch; a later live step condenses', async () => {
  let host
  host = buildSoftHost({
    tokens: 38_000,
    onCompact: () => {
      host.setTokens(14_000)
      return { summary: 'ok' }
    },
  })
  const aborted = new AbortController()
  aborted.abort()

  assert.equal(await host.runStep(2, aborted.signal), host.next)
  assert.equal(host.counts().condenseCalls, 0, 'an aborted soft step must not call condense')

  // The cancelled pass wrote no latch: a later live step at/above soft condenses normally.
  host.setTokens(41_500)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(host.counts().condenseCalls, 1, 'a later live step must condense normally')
  assert.equal(host.getTokens(), 14_000)
})

test('a spent soft latch still advances partBase after pruning so grown() throttles retries', async () => {
  let pruneCalls = 0
  const host = buildSoftHost({
    tokens: 38_000,
    warm: true,
    onCompact: () => null,
    pruner: {
      pruneContent: () => [{ type: 'text', text: '[pruned]' }],
      pruneSession: () => {
        pruneCalls += 1
        return { pruned: [], charsRemoved: 0 }
      },
    },
  })
  // Step 1: warm cache, condense fails and latches; fallback pruning yields nothing.
  assert.equal(await host.runStep(2), host.next)
  assert.equal(host.counts().condenseCalls, 1)
  const callsAfterFirst = pruneCalls
  // Step 2: grown past check/4 (3k) above partBase 38k -> the spent branch prunes.
  host.setTokens(41_500)
  assert.equal(await host.runStep(3), host.next)
  assert.equal(pruneCalls, callsAfterFirst + 1, 'the spent latch still runs pruning when grown')
  // Step 3: same tokens -> partBase was advanced to 41.5k, so grown() throttles the rescan.
  assert.equal(await host.runStep(4), host.next)
  assert.equal(pruneCalls, callsAfterFirst + 1, 'unchanged tokens must not rescan pruning every pre-step')
})

test('a cancellation during soft condense is not recorded as a failure', async () => {
  let first = true
  let cancel
  let host
  host = buildSoftHost({
    tokens: 38_000,
    onCompact: () => {
      if (first) {
        first = false
        cancel.abort()
        return null
      }
      host.setTokens(14_000)
      return { summary: 'ok' }
    },
  })
  cancel = new AbortController()

  assert.equal(await host.runStep(2, cancel.signal), host.next)
  assert.equal(host.counts().condenseCalls, 1)
  assert.equal(host.getTokens(), 38_000)

  // Abort during condense must not latch or mark the part: the next live step condenses again.
  host.setTokens(40_000)
  assert.equal(await host.runStep(2), host.next)
  assert.equal(host.counts().condenseCalls, 2, 'cancellation must not suppress a later soft condense')
  assert.equal(host.getTokens(), 14_000)
})
