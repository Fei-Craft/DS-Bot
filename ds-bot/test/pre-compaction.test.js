import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { isPrefixReusableCompaction } from '../src/host/cache-prefix.js'
import {
  createPreCompactionManager,
  DEFAULT_PRE_COMPACT_RATIO,
  evaluatePreCompactHit,
  PRE_COMPACT_FRAME_HEADROOM,
  PRE_COMPACT_MIN_PREFIX_TOKENS,
  PRE_COMPACT_TIMEOUT_MS,
  resolvePreCompactLine,
  resolvePreCompactRatio,
  selectCompactNowRange,
  selectPreCompactRange,
} from '../src/host/pre-compact.js'
import { output } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const meter = { estimateMessage: message => TokenMeter.prototype.estimateMessage(message) }

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writing', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function makeStream(reply) {
  return async function* () {
    if (reply.error) throw reply.error
    if (reply.toolCall) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc1', name: reply.toolCall, arguments: {} } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (reply.text !== undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply.text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } }
    }
    yield { type: 'finish', reason: { kind: reply.kind ?? 'stop', ...(reply.failure ? { failure: reply.failure } : {}) } }
  }
}

function makeEvents(defs) {
  return defs.map((def, seq) => ({ seq, ...def }))
}

function makeSyntheticSession(events, { id = 'b2', provider = 'deepseek', model = 'v4', reasoningEffort = 'high', tools = [{ name: 'read_file' }] } = {}) {
  const deriveEventMessage = (event) => {
    if (!event) return null
    if (event.type === 'system/message') return { role: 'system', content: event.data?.content ?? [{ type: 'text', text: 'sys' }] }
    if (event.type === 'user/message') return { role: 'user', content: event.data?.content ?? [{ type: 'text', text: 'u' }], ...(event.data?.source ? { source: event.data.source } : {}) }
    if (event.type === 'assistant/message') return { role: 'assistant', content: event.data?.message?.content ?? [{ type: 'text', text: 'a' }] }
    if (event.type === 'tool/result') return { role: 'tool', toolCallId: event.data?.message?.toolCallId ?? 'c1', content: event.data?.message?.content ?? [{ type: 'text', text: 'ok' }] }
    return null
  }
  const bySeq = new Map(events.map(e => [e.seq, e]))
  const surfaceNodes = events.map(e => e.seq)
  return {
    id,
    get seq() { return events.length > 0 ? events.at(-1).seq + 1 : 0 },
    surface: { nodes: surfaceNodes },
    eventAt: seq => bySeq.get(seq),
    deriveEventMessage,
    deriveMessages: () => surfaceNodes.map(seq => deriveEventMessage(bySeq.get(seq))).filter(Boolean),
    requestHeader: () => ({ config: { provider, model, reasoningEffort, maxTokens: 4_000 }, tools }),
    toolHistory: () => [{ callId: 'c1', name: 'read_file' }],
    pushEvent(ev) {
      events.push(ev)
      bySeq.set(ev.seq, ev)
      surfaceNodes.push(ev.seq)
    },
    replaceSeq(oldSeq, newEv) {
      const idx = surfaceNodes.indexOf(oldSeq)
      if (idx === -1) return
      events.push(newEv)
      bySeq.set(newEv.seq, newEv)
      surfaceNodes[idx] = newEv.seq
    },
  }
}

async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return predicate()
}

async function bootRealDshBot(t, {
  contextWindow = 100_000,
  defaultMaxTokens = 4_000,
  checkRatio = 0.5,
  checkTokens,
  preCompact,
  preCompactRatio,
  stewardAction = 'compact',
  onTurn,
  onCheckpoint,
  toolOutput = ({ path }) => `inspected ${path}: ok`,
}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-real-precompact-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  const calls = []
  let partCounter = 0

  class RealContractAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow },
        defaultMaxTokens,
        reasoning: {
          defaultEffort: 'high',
          efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
        },
      }
    }
    async *stream(req) {
      const sys = req.system ?? ''
      if (['compaction', 'handoff', 'steward'].includes(req.purpose)) {
        const isSteward = sys.includes('context steward') || req.purpose === 'steward'
        const kind = isSteward ? 'steward' : 'checkpoint'
        const turnCountAtStart = calls.filter(c => c.kind === 'turn').length
        const record = {
          kind,
          purpose: req.purpose,
          reasoningEffort: req.reasoningEffort,
          messages: req.messages,
          signal: req.signal,
          prefixReusable: isPrefixReusableCompaction(req),
          turnCountAtStart,
          startedAt: Date.now(),
        }
        calls.push(record)
        let text
        if (isSteward) {
          text = JSON.stringify({ action: stewardAction, reason: stewardAction === 'compact' ? 'still working on task' : 'done' })
        } else if (req.purpose === 'handoff') {
          text = [
            '## Goals',
            '- Finish the task cleanly',
            '## Constraints and preferences',
            '- None',
            '## Progress',
            '- Completed initial work',
            '## Decisions',
            '- Move to a fresh part',
            '## Facts to keep',
            '- Session switched on steward request',
            '## Open threads',
            '- None',
            '## Next step',
            '- Await next user message',
            '## Where to look',
            '- Earlier part history via read_own_chat',
          ].join('\n')
        } else if (typeof onCheckpoint === 'function') {
          const custom = await onCheckpoint(req, record)
          if (custom?.error) throw custom.error
          if (custom?.aborted || req.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
            return
          }
          text = custom?.text ?? '- Done: earlier steps summarized cleanly\n- Remaining: continue active task'
        } else {
          text = '- Done: earlier steps summarized cleanly\n- Remaining: continue active task'
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const step = calls.filter(c => c.kind === 'turn').length + 1
      calls.push({ kind: 'turn', step, messages: req.messages, startedAt: Date.now() })
      const plan = await onTurn(step, req, calls)
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name, arguments: JSON.stringify(plan.toolCall.args ?? {}) },
        }
      } else {
        const text = plan.text ?? `reply ${step}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      if (plan.usage) yield { type: 'usage', usage: plan.usage }
      yield { type: 'finish', reason: { kind: plan.toolCall ? 'tool-calls' : 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new RealContractAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  tools.register(defineTool({
    name: 'inspect_file',
    description: 'Inspect a file path',
    parameters: { path: { type: 'string', description: 'File path to inspect' } },
    output,
    execute: async args => toolOutput(args),
  }))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', rootPath: home }),
    create: async () => ({ id: 'ws-1', rootPath: home }),
    get: async () => ({ id: 'ws-1', rootPath: home }),
    listAll: async () => [{ id: 'ws-1', rootPath: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: defaultMaxTokens },
        meta: { cwd },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, {
    home,
    checkRatio,
    ...(checkTokens !== undefined ? { checkTokens } : {}),
    ...(preCompact !== undefined ? { preCompact } : {}),
    ...(preCompactRatio !== undefined ? { preCompactRatio } : {}),
  })
  await rt.load()
  const { agent } = await agents.create({
    sessionId: 'm1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: defaultMaxTokens, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const runTurn = async (text) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === agent.id && status === 'idle') { off(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  return { root, rt, agent, calls, runTurn }
}

// ---------------------------------------------------------------------------
// 1. Unit tests for pre-compact.js
// ---------------------------------------------------------------------------

test('resolvePreCompactLine honors defaults, preCompact: false, legal (0, 1] ratios, invalid fallback 1.0, and < lines.hard', () => {
  assert.equal(DEFAULT_PRE_COMPACT_RATIO, 1.0)
  assert.equal(PRE_COMPACT_TIMEOUT_MS, 120_000)
  assert.equal(PRE_COMPACT_MIN_PREFIX_TOKENS, 1_500)
  assert.equal(PRE_COMPACT_FRAME_HEADROOM, 112)

  const lines = { check: 80_000, hard: 95_000, usable: 100_000 }
  assert.equal(resolvePreCompactLine(lines), 80_000)
  assert.equal(resolvePreCompactLine(lines, { preCompact: true }), 80_000)
  assert.equal(resolvePreCompactLine(lines, { preCompact: false }), undefined)
  assert.equal(resolvePreCompactLine(lines, { preCompactRatio: 0.85 }), 68_000)
  assert.equal(resolvePreCompactLine(lines, { preCompactRatio: 1 }), 80_000)

  // Illegal ratios safely fall back to 1.0.
  for (const bad of [0, -0.5, 1.01, 2, NaN, Infinity, '0.5', null, undefined]) {
    assert.equal(resolvePreCompactRatio(bad), 1.0)
    assert.equal(resolvePreCompactLine(lines, { preCompactRatio: bad }), 80_000)
  }

  // Invalid lines or line >= hard returns undefined.
  assert.equal(resolvePreCompactLine(undefined), undefined)
  assert.equal(resolvePreCompactLine({ check: 0, hard: 95_000 }), undefined)
  assert.equal(resolvePreCompactLine({ check: 95_000, hard: 95_000 }), undefined)
  assert.equal(resolvePreCompactLine({ check: 95_000, hard: 95_000 }, { preCompactRatio: 0.9 }), 85_500)
})

test('selectPreCompactRange skips system head, keeps tool-call/result pairs balanced, checks min tokens, and snapshots head', () => {
  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'read_file' }] } } },
    { type: 'tool/result', data: { message: { toolCallId: 'c1', ok: true, content: [{ type: 'text', text: 'res1' }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c2', name: 'read_file' }] } } }, // unanswered open call!
  ])
  const session = makeSyntheticSession(events)
  const measurement = {
    totalTokens: 12_000,
    nodes: [
      { seq: 0, tokens: 1_000 },
      { seq: 1, tokens: 3_000 },
      { seq: 2, tokens: 3_000 },
      { seq: 3, tokens: 3_000 },
      { seq: 4, tokens: 2_000 },
    ],
  }

  // Must back up past seq 4 (unanswered tool-call c2) to balanced seq 3!
  const range = selectPreCompactRange(session, measurement)
  assert.ok(range)
  assert.equal(range.start, 1)
  assert.equal(range.end, 3)
  assert.deepEqual(range.prefixSeqs, [1, 2, 3])
  assert.equal(range.prefixTokens, 9_000)
  assert.equal(range.head.length, 4) // system + seqs 1, 2, 3
  assert.equal(range.head[0].role, 'system')

  // Later appends to session must not mutate the snapshotted head.
  session.pushEvent({ seq: 5, type: 'tool/result', data: { message: { toolCallId: 'c2', ok: true, content: [{ type: 'text', text: 'res2' }] } } })
  assert.equal(range.head.length, 4)

  // Below PRE_COMPACT_MIN_PREFIX_TOKENS returns null.
  const tiny = selectPreCompactRange(makeSyntheticSession(events.slice(0, 4)), {
    totalTokens: 1_200,
    nodes: [
      { seq: 0, tokens: 200 },
      { seq: 1, tokens: 300 },
      { seq: 2, tokens: 300 },
      { seq: 3, tokens: 400 },
    ],
  })
  assert.equal(tiny, null)
})

test('evaluatePreCompactHit enforces status, epoch, routeKey, strict prefixSeqs, shrink headroom, and target capacity', () => {
  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'u2' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a2' }] } } },
  ])
  const session = makeSyntheticSession(events)
  const measurement = {
    totalTokens: 25_000,
    nodes: [
      { seq: 0, tokens: 2_000 },
      { seq: 1, tokens: 9_000 },
      { seq: 2, tokens: 9_000 },
      { seq: 3, tokens: 2_500 },
      { seq: 4, tokens: 2_500 },
    ],
  }
  const baseEntry = {
    status: 'ready',
    epoch: 3,
    routeKey: 'deepseek/v4',
    prefixSeqs: [1, 2],
    range: { start: 1, end: 2 },
    result: { summary: '- Done: u1' },
  }
  const baseArgs = {
    entry: baseEntry,
    session,
    measurement,
    epoch: 3,
    routeKey: 'deepseek/v4',
    target: 20_000,
    estimateCheckpointTokens: () => 500,
  }

  const ok = evaluatePreCompactHit(baseArgs)
  assert.equal(ok.ok, true)
  assert.equal(ok.tailNodeCount, 2)
  assert.equal(ok.tailTokens, 5_000)
  assert.equal(ok.currentPrefixTokens, 18_000)

  // Fail modes
  assert.equal(evaluatePreCompactHit({ ...baseArgs, entry: { ...baseEntry, status: 'running' } }).ok, false)
  assert.equal(evaluatePreCompactHit({ ...baseArgs, entry: { ...baseEntry, result: { summary: '   ' } } }).ok, false)
  assert.equal(evaluatePreCompactHit({ ...baseArgs, epoch: 4 }).reason, 'epoch-mismatch')
  assert.equal(evaluatePreCompactHit({ ...baseArgs, routeKey: 'openai/gpt-5' }).reason, 'route-mismatch')
  assert.equal(evaluatePreCompactHit({ ...baseArgs, entry: { ...baseEntry, prefixSeqs: [1, 99] } }).reason, 'prefix-seq-mismatch')
  assert.equal(evaluatePreCompactHit({ ...baseArgs, estimateCheckpointTokens: () => 18_000 - PRE_COMPACT_FRAME_HEADROOM }).reason, 'insufficient-shrink')
  assert.equal(evaluatePreCompactHit({ ...baseArgs, target: 5_400 }).reason, 'tail-exceeds-target')
  assert.equal(evaluatePreCompactHit({ ...baseArgs, target: 7_400 }).reason, 'projected-total-exceeds-target')

  // selectCompactNowRange mirrors DSH retainTokens = 0.
  assert.deepEqual(selectCompactNowRange(session, measurement), { start: 1, end: 3 })
})

test('createPreCompactionManager guarantees single attempt per epoch, swallows rejections, honors timeout and signal abort', async () => {
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  try {
    const mgr = createPreCompactionManager({ timeoutMs: 80 })
    const range = { start: 1, end: 2, prefixSeqs: [1, 2], prefixTokens: 5_000, head: [] }

    // 1) Failure in epoch 0 does not cause unhandledRejection and blocks retry in same epoch 0.
    let runs = 0
    const failed = mgr.start({
      sessionId: 's1',
      epoch: 0,
      routeKey: 'mock/m',
      range,
      run: async () => {
        runs += 1
        throw new Error('upstream boom')
      },
    })
    assert.ok(failed)
    await failed.promise
    assert.equal(failed.status, 'failed')
    assert.equal(mgr.canStart('s1', 0), false, 'failed entry in same epoch must block retries')
    assert.equal(mgr.start({ sessionId: 's1', epoch: 0, routeKey: 'mock/m', range, run: async () => ({ summary: 'x' }) }), null)
    assert.equal(runs, 1)

    // 2) New epoch 1 supersedes epoch 0, and timeout aborts even if run ignores signal.
    let timedOutSignal
    const hung = mgr.start({
      sessionId: 's1',
      epoch: 1,
      routeKey: 'mock/m',
      range,
      run: (sig) => {
        timedOutSignal = sig
        return new Promise(() => {}) // never resolves
      },
    })
    assert.ok(hung)
    await mgr.awaitReady('s1', { epoch: 1, routeKey: 'mock/m' })
    assert.equal(timedOutSignal.aborted, true, 'timeout must abort in-flight signal')
    assert.equal(hung.status, 'failed')

    // 3) awaitReady exits immediately when caller signal aborts.
    const slowMgr = createPreCompactionManager({ timeoutMs: 10_000 })
    let slowSignal
    slowMgr.start({
      sessionId: 's2',
      epoch: 0,
      routeKey: 'mock/m',
      range,
      run: (sig) => {
        slowSignal = sig
        return new Promise(() => {})
      },
    })
    const callerAc = new AbortController()
    const waitPromise = slowMgr.awaitReady('s2', { epoch: 0, routeKey: 'mock/m', signal: callerAc.signal })
    callerAc.abort(new Error('caller cancelled'))
    const waited = await waitPromise
    assert.equal(waited, undefined)
    slowMgr.invalidateAll('cleanup')
    assert.equal(slowSignal.aborted, true)
    assert.equal(slowMgr.size(), 0)

    await new Promise(r => setTimeout(r, 20))
    assert.equal(unhandled.length, 0, 'background rejections must never produce unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// ---------------------------------------------------------------------------
// 2. Real DSH BasicCompactionEngine End-to-End Contract Tests
// ---------------------------------------------------------------------------

test('real DSH BasicCompactionEngine: Plan A zero-waste pre-compact fires once past check, hits hard with zero extra LLM call, and preserves verbatim post-watermark tail', async (t) => {
  const chunk = 'Detailed engineering trace line for analysis. '.repeat(260) // ~3k tokens
  const { agent, calls, runTurn } = await bootRealDshBot(t, {
    contextWindow: 50_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.55, // usable=46,000, check=25,300, hard=43,700
    toolOutput: ({ path }) => `TOOL_RESULT_MARKER[${path}]:\n${chunk}`,
    onTurn(step) {
      // Turn 1 stays well below check (25.3k) -> zero pre-compaction!
      if (step === 1) return { text: `PHASE1_SUMMARY\n${chunk}`, usage: { inputTokens: 3_000, outputTokens: 3_000 } }
      // Turn 2: multi-step tool loop:
      // Step 2: still below check (~10k) -> calls inspect_file('step2-early.js'), usage pushes us to 29k (>= check 25.3k, < hard 43.7k)!
      if (step === 2) {
        return {
          toolCall: { id: 'tc-early', name: 'inspect_file', args: { path: 'src/step2-early.js' } },
          usage: { inputTokens: 27_000, outputTokens: 200 },
        }
      }
      // Before Step 3: tokens ~30k (>= check 25.3k, < hard 43.7k) -> Plan A fires 1 background pre-compact!
      // Step 3 calls inspect_file('step3-tail.js') and pushes tokens past hard (43.7k)!
      if (step === 3) {
        return {
          toolCall: { id: 'tc-tail', name: 'inspect_file', args: { path: 'src/step3-tail.js' } },
          usage: { inputTokens: 44_200, outputTokens: 200 },
        }
      }
      // Before Step 4: tokens >= hard (43.7k) -> hits pre-compaction via compactRegion with ZERO extra compaction LLM call!
      return { text: 'TURN2_COMPLETE', usage: { inputTokens: 12_000, outputTokens: 100 } }
    },
  })

  await runTurn(`Phase 1 initial prompt\n${chunk}`)
  assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 0, 'Plan A must never fire pre-compaction below lines.check')

  await runTurn(`Phase 2 long tool prompt\n${chunk}`)

  const ckptCalls = calls.filter(c => c.kind === 'checkpoint')
  assert.equal(ckptCalls.length, 1, 'compaction LLM call must run exactly once (reused on hard hit with zero extra LLM calls)')
  assert.equal(ckptCalls[0].prefixReusable, true, 'pre-compaction call must be marked for KV prefix cache reuse')
  assert.equal(ckptCalls[0].reasoningEffort, 'high', 'pre-compaction must preserve route reasoningEffort')
  assert.equal(ckptCalls[0].turnCountAtStart, 2, 'pre-compaction must start BEFORE step 3 (strictly earlier than the step hitting hard at step 4)')

  const step4Req = calls.filter(c => c.kind === 'turn').find(c => c.step === 4)
  assert.ok(step4Req, 'step 4 must execute after instant pre-compaction commit')
  const msgs = step4Req.messages
  assert.ok(
    msgs.some(m => m.role === 'user' && (m.content ?? []).some(b => String(b.text ?? '').includes('[Checkpoint 1]'))),
    'step 4 must receive committed [Checkpoint 1]',
  )
  assert.ok(
    msgs.some(m => m.role === 'assistant' && (m.content ?? []).some(b => b.type === 'tool-call' && b.id === 'tc-tail')),
    'post-watermark assistant tool-call must stay verbatim after [Checkpoint 1]',
  )
  assert.ok(
    msgs.some(m => m.role === 'tool' && (m.content ?? []).some(b => String(b.text ?? '').includes('TOOL_RESULT_MARKER[src/step3-tail.js]'))),
    'post-watermark tool result must stay verbatim after [Checkpoint 1]',
  )
  assert.equal(agent.session.id, 'm1', 'bot must stay on same part after pre-compaction hit')
})

test('real DSH BasicCompactionEngine: empirical verification that compactRegion(start, surfaceNodes.at(-1)) with tailNodeCount === 0 commits cleanly inside an open turn', async (t) => {
  const chunk = 'Empirical full-span compaction check payload. '.repeat(250)
  const { root, runTurn } = await bootRealDshBot(t, {
    contextWindow: 100_000,
    defaultMaxTokens: 4_000,
    checkRatio: 0.9,
    preCompact: false,
    onTurn(step) {
      if (step === 1) return { text: `EARLY_REPLY\n${chunk}`, usage: { inputTokens: 4_000, outputTokens: 3_000 } }
      return { text: 'AFTER_ZERO_TAIL', usage: { inputTokens: 1_500, outputTokens: 100 } }
    },
  })

  await runTurn(`Seed prompt 1\n${chunk}`)

  // Intercept the next turn's open-turn pre-step and invoke real BasicCompactionEngine.compactRegion
  // over [firstNonSystem .. surfaceNodes.at(-1)] (tailNodeCount === 0).
  let zeroTailCommitted = false
  let surfaceAfterCommit
  const off = root.on('agent/pre-step', async ({ agent: a, signal }, next) => {
    off()
    const engine = root.get('compaction')
    const measured = root.get('tokenMeter').measure(a.session)
    const range = selectPreCompactRange(a.session, measured)
    assert.ok(range, 'range must exist on seeded surface')
    assert.equal(range.end, a.session.surface.nodes.at(-1), 'range.end must be the very last surface node (tailNodeCount === 0)')
    const originalCompactRegion = engine[Symbol.for('ds-bot/compaction')].compactRegion
    const res = await originalCompactRegion.call(engine, range.start, range.end, a, signal)
    assert.ok(res && res.shadowedRange.end === range.end)
    zeroTailCommitted = true
    surfaceAfterCommit = a.session.deriveMessages()
    return next()
  })

  await runTurn('Follow-up after zero-tail compactRegion')
  assert.equal(zeroTailCommitted, true, 'real BasicCompactionEngine.compactRegion must support tailNodeCount === 0 inside an open turn')
  assert.ok(
    surfaceAfterCommit.some(m => m.role === 'user' && (m.content ?? []).some(b => String(b.text ?? '').includes('[Checkpoint 1]'))),
    'surface after zero-tail compactRegion must hold [Checkpoint 1]',
  )
  assert.equal(surfaceAfterCommit.filter(m => m.role !== 'system').length, 1, 'zero-tail compactRegion replaces entire non-system surface with [Checkpoint 1]')
})

test('real DSH BasicCompactionEngine: idle checkContext (Steward compact) hits mid-turn pre-compaction with zero extra LLM calls; Steward switch invalidates without reuse', async (t) => {
  const chunk = 'Detailed workspace context paragraph. '.repeat(260)

  // 1) Steward decides compact -> idle checkContext reuses mid-turn pre-compaction via compactNow (total compaction LLM calls = 1).
  {
    const { agent, calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.55, // usable=46,000, check=25,300, hard=43,700
      stewardAction: 'compact',
      toolOutput: ({ path }) => `READ[${path}]:\n${chunk}`,
      onTurn(step) {
        if (step === 1) {
          return {
            toolCall: { id: 'tc-idle-1', name: 'inspect_file', args: { path: 'src/a.js' } },
            usage: { inputTokens: 27_000, outputTokens: 200 },
          }
        }
        // Step 2 pre-step crosses check (25.3k) while < hard (43.7k) -> starts pre-compact over [u1, a1_tc, t1].
        // Step 2 returns final answer and ends turn cleanly below hard!
        return { text: 'FINAL_TURN_ANSWER_VERBATIM', usage: { inputTokens: 30_000, outputTokens: 200 } }
      },
    })

    await runTurn(`Investigate src/a.js\n${chunk}`)
    // Wait for idle checkContext -> steward -> compactNow commit.
    const committed = await waitFor(() => agent.session.deriveMessages()
      .some(m => m.role === 'user' && (m.content ?? []).some(b => String(b.text ?? '').includes('[Checkpoint 1]'))))
    assert.equal(committed, true, 'idle checkContext must commit [Checkpoint 1]')

    const ckptCalls = calls.filter(c => c.kind === 'checkpoint')
    assert.equal(ckptCalls.length, 1, 'idle checkContext Steward compact must reuse mid-turn pre-compact with zero extra compaction LLM call')
    assert.equal(ckptCalls[0].turnCountAtStart, 1, 'single checkpoint LLM call must have started during step 2 pre-step, before turn ended')

    const derived = agent.session.deriveMessages()
    assert.ok(
      derived.some(m => m.role === 'assistant' && (m.content ?? []).some(b => String(b.text ?? '').includes('FINAL_TURN_ANSWER_VERBATIM'))),
      'final assistant reply must stay verbatim after [Checkpoint 1] on surface',
    )
  }

  // 2) Steward decides switch -> pre-compaction is invalidated and not reused; part switches cleanly.
  {
    const { rt, calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.55,
      stewardAction: 'switch',
      toolOutput: ({ path }) => `READ[${path}]:\n${chunk}`,
      onTurn(step) {
        if (step === 1) {
          return {
            toolCall: { id: 'tc-sw-1', name: 'inspect_file', args: { path: 'src/b.js' } },
            usage: { inputTokens: 27_000, outputTokens: 200 },
          }
        }
        return { text: 'DONE_SWITCH_NOW', usage: { inputTokens: 30_000, outputTokens: 200 } }
      },
    })

    await runTurn(`Finish task and switch\n${chunk}`)
    const switched = await waitFor(() => rt.chatOf('m1') !== 'm1')
    assert.equal(switched, true, 'steward switch must move bot to a fresh part instead of reusing pre-compaction')
    assert.ok(calls.some(c => c.kind === 'steward'), 'steward must have run')
  }
})

// ---------------------------------------------------------------------------
// 3. In-flight running await + abort, invalidation, fallback, security, config
// ---------------------------------------------------------------------------

test('hitting hard while pre-compaction is still running awaits it without duplicate LLM call, and aborts cleanly if signal cancels', async (t) => {
  const buildRig = async (tCtx, { abortWhileWaiting = false } = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-running-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

    const events = makeEvents([
      { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
    ])
    const session = makeSyntheticSession(events)
    let tokens = 82_000 // check = 76.8k, hard = 91.2k
    let nodeTokens = [
      { seq: 0, tokens: 2_000 },
      { seq: 1, tokens: 40_000 },
      { seq: 2, tokens: 40_000 },
    ]

    let releasePreCompact
    let preCompactStarted
    const preCompactStartedPromise = new Promise(r => { preCompactStarted = r })
    let compactionCalls = 0
    const compactSignals = []
    const regionCalls = []

    const compaction = {
      async compactIfNeeded() { return null },
      async compactNow() { return { ok: true } },
      async compactRegion(start, end, agent, signal) {
        regionCalls.push([start, end])
        await this.summarize({ messages: session.deriveMessages().slice(0, 3) }, agent, signal)
        tokens = 15_000
        return { ok: true }
      },
      async summarize() { return { summary: [{ type: 'text', text: 'ok' }] } },
    }
    const ctx = fakeContext({
      services: {
        compaction,
        tokenMeter: {
          ...meter,
          measure: () => ({ totalTokens: tokens, nodes: nodeTokens }),
        },
      },
    })
    Object.assign(ctx, {
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'v4' }],
        resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
        stream(options) {
          if (options.purpose === 'steward') {
            return makeStream({ text: JSON.stringify({ action: 'compact', reason: 'working' }) })()
          }
          compactionCalls += 1
          compactSignals.push(options.signal)
          if (compactionCalls === 1) {
            preCompactStarted()
            return (async function* () {
              await new Promise((resolve) => {
                releasePreCompact = resolve
                options.signal?.addEventListener('abort', () => resolve(), { once: true })
              })
              if (options.signal?.aborted) {
                yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
                return
              }
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'text-delta', index: 0, text: '- Pre-built summary while running' }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: '- Pre-built summary while running' } }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          }
          return makeStream({ text: '- Duplicate fallback summary' })()
        },
      },
      sessions: { messageProjections: [] },
      sessionController: {
        resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
      },
      workspaceRegistry: { archiveSession: async () => {} },
    })
    createRuntime(ctx, { home })
    tCtx.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

    const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
    ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
    const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

    // Step 2: crosses check (76.8k) < hard (91.2k) -> starts pre-compact immediately and returns without waiting!
    const step2Result = await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'step2-fast')
    assert.equal(step2Result, 'step2-fast', 'pre-step must not block awaiting background pre-compaction')
    await preCompactStartedPromise

    // Step 3: new tail node lands, pushing tokens past hard (91.2k) while pre-compact is STILL running!
    session.pushEvent({ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'tail msg' }] } })
    tokens = 93_000
    nodeTokens = [...nodeTokens, { seq: 3, tokens: 11_000 }]

    const step3Ac = new AbortController()
    const step3Promise = preStep({ agent, step: 3, messages: [], signal: step3Ac.signal }, async () => 'step3-done')

    // Give condense a tick to enter awaitReady.
    await new Promise(r => setTimeout(r, 25))
    if (abortWhileWaiting) {
      step3Ac.abort(new Error('user stopped turn'))
      await step3Promise
      return { compactionCalls, regionCalls, compactSignals }
    }
    releasePreCompact()
    const step3Result = await step3Promise
    return { step3Result, compactionCalls, regionCalls, compactSignals }
  }

  const waitedHit = await buildRig(t, { abortWhileWaiting: false })
  assert.equal(waitedHit.step3Result, 'step3-done')
  assert.equal(waitedHit.compactionCalls, 1, 'hitting hard while pre-compact is running must await it without starting a 2nd LLM call')
  assert.deepEqual(waitedHit.regionCalls, [[1, 2]])

  const abortedHit = await buildRig(t, { abortWhileWaiting: true })
  assert.equal(abortedHit.compactionCalls, 1, 'aborting while awaiting in-flight pre-compact must exit cleanly without starting a fallback LLM call')
  assert.equal(abortedHit.compactSignals[0]?.aborted, true, 'aborting condense must abort the in-flight pre-compact request')
  assert.deepEqual(abortedHit.regionCalls, [])
})

test('same-epoch pre-compact failure never retry-storms, never mutates session/failure ledger, and degrades cleanly to sync compaction', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-fail-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  let regionCalls = 0
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agent, signal) {
      regionCalls += 1
      await this.summarize({ messages: session.deriveMessages() }, agent, signal)
      tokens = 20_000
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        if (compactionCalls === 1) {
          return makeStream({ error: new Error('non-retryable precompact error') })()
        }
        return makeStream({ text: '- Sync fallback summary' })()
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  const seqBefore = session.seq
  const epochBefore = rt.contextRuntime.epochOf('b2')

  // Step 2: fires pre-compact and fails.
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(compactionCalls, 1)

  // Step 3 & Step 4 still in same epoch below hard -> MUST NOT retry storm!
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await preStep({ agent, step: 4, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(compactionCalls, 1, 'same epoch must never retry pre-compaction after failure')
  assert.equal(session.seq, seqBefore, 'failed pre-compaction must not mutate session')
  assert.equal(rt.contextRuntime.epochOf('b2'), epochBefore, 'failed pre-compaction must not bump epoch')
  assert.equal(rt.botOf('b2').failures, undefined, 'failed pre-compaction must not write failure ledger')

  // Step 5 hits hard -> falls back seamlessly to sync compaction (2nd LLM call).
  session.pushEvent({ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u2' }] } })
  session.pushEvent({ seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a2' }] } } })
  nodeTokens.push({ seq: 3, tokens: 6_000 }, { seq: 4, tokens: 6_000 })
  tokens = 94_000
  await preStep({ agent, step: 5, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'hitting hard after failed pre-compact must fall back cleanly to sync compaction')
  assert.equal(regionCalls, 1)
})

test('a handoff slot whose input head mutates before writeCheckpoint consumption is refused: no cached reuse, sync summary on the real head, tail intact', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-diverge-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'tc-pair', name: 'inspect_file', arguments: '{}' }] } } },
    { type: 'tool/result', data: { message: { toolCallId: 'tc-pair', content: [{ type: 'text', text: 'PAIR_TOOL_RESULT' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 26_000 },
    { seq: 2, tokens: 27_000 },
    { seq: 3, tokens: 27_000 },
  ]
  const compactionInputs = []
  let compactionCalls = 0
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    // Like the real engine, the input is recomputed from the surface at commit time:
    // any message that landed between the snapshot and this point is part of it.
    async compactRegion(_s, _e, agent, signal) {
      await this.summarize({ messages: session.deriveMessages() }, agent, signal)
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        compactionInputs.push(options.messages)
        const stream = makeStream({ text: compactionCalls === 1 ? '- PRECOMPACT_STALE summary' : '- SYNC_FRESH summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  // Step 2 crosses the pre-compact line: the background summary snapshots head [u1, a1tc, t1].
  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1, 'the background pre-compaction ran exactly once')

  // A new user turn lands before the hard hit: the surface no longer matches the snapshot.
  session.pushEvent({ seq: 4, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'LATE_USER_MESSAGE' }] } })
  nodeTokens.push({ seq: 4, tokens: 3_000 })
  tokens = 96_000

  // Step 3 hits hard. writeCheckpoint must refuse the stale cache and summarize the real input.
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'a diverged input must degrade to a synchronous summary — the cached one is never reused')
  const syncInput = compactionInputs[1]
  assert.ok(
    syncInput.some(message => (message.content ?? []).some(block => String(block.text ?? '').includes('LATE_USER_MESSAGE'))),
    'the synchronous summary input carries the late message that diverged the head',
  )
  // The verbatim tail must never be swallowed: the tool pair stays complete and adjacent in the input.
  const tcIdx = syncInput.findIndex(message => (message.content ?? []).some(block => block.type === 'tool-call' && block.id === 'tc-pair'))
  const trIdx = syncInput.findIndex(message => (message.content ?? []).some(block => String(block.text ?? '').includes('PAIR_TOOL_RESULT')))
  assert.ok(tcIdx >= 0 && trIdx === tcIdx + 1, 'tool_use/tool_result pair stays complete and adjacent in the summarized input')
})

test('a slot revoked by lifecycle invalidation before writeCheckpoint consumption is never consumed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-revoked-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  let rtRef
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agent, signal) {
      // A volatile release lands after the handoff slot exists but before writeCheckpoint
      // consumes it — the exact race the slot revocation must close.
      if (rtRef !== undefined) rtRef.releaseSession('b2', { reason: 'idle-unload', force: true })
      await this.summarize({ messages: session.deriveMessages() }, agent, signal)
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        const stream = makeStream({ text: compactionCalls === 1 ? '- STALE_REVOKED summary' : '- SYNC_AFTER_REVOKE summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  rtRef = rt
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  // Step 2 fires the background pre-compaction over the unchanged surface.
  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1)

  // Step 3 hits hard; inside compactRegion the volatile release revokes the handoff slot.
  tokens = 96_000
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'a revoked slot must degrade to a synchronous summary — its cached result is never consumed')
})

test('a slot revoked while writeCheckpoint awaits context lines after validating never commits the cached summary', async (t) => {
  // R2 P1: validation and consumption are separated by writeCheckpoint's async boundary
  // (await contextLines / checkpointContext). The invalidation here lands after the
  // handoff slot passed every check but before the checkpoint text is built — only the
  // post-await re-verification can keep the stale summary off disk.
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-midcommit-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  let rtRef
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agent, signal) {
      // summarize() enters writeCheckpoint: the slot passes validation and its summary
      // is selected. Invalidating in the microtask right after the call lands lands
      // inside writeCheckpoint's async tail — after validation, before the commit.
      const pending = this.summarize({ messages: session.deriveMessages() }, agent, signal)
      queueMicrotask(() => { if (rtRef !== undefined) rtRef.releaseSession('b2', { reason: 'idle-unload', force: true }) })
      await pending
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        const stream = makeStream({ text: compactionCalls === 1 ? '- STALE_MIDCOMMIT summary' : '- SYNC_AFTER_MIDCOMMIT summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  rtRef = rt
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  // Step 2 fires the background pre-compaction over the unchanged surface.
  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1)

  // Step 3 hits hard; the volatile release lands after the slot validates but inside
  // writeCheckpoint's async window, so the post-await re-check must refuse the cache.
  tokens = 96_000
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'a slot invalidated inside writeCheckpoint\'s async window must degrade to a synchronous summary — its cached result is never committed')
})

test('concurrent awaitReady waiters share one counted keep-alive: an early abort never unrefs the timer another waiter still needs (child process, no --test-force-exit)', async (t) => {
  const { spawnSync } = await import('node:child_process')
  // The child holds no event-loop handle of its own: the abort scheduling timer is
  // unref'd, the run promise never settles, and only the entry's timeout timer can
  // finish the entry. If the first waiter's early abort strips the timer's ref (the
  // uncounted .ref()/.unref() bug), the process exits before the entry ever completes
  // and CHILD_DONE is never printed; with counted references the loop stays alive
  // until the timeout aborts the entry, both waiters settle, and the process exits
  // cleanly on its own — which also proves background entries never block exit.
  const childSource = `
    import { createPreCompactionManager } from ${JSON.stringify(new URL('../src/host/pre-compact.js', import.meta.url).pathname)}
    const manager = createPreCompactionManager({ timeoutMs: 120 })
    const entry = manager.start({
      sessionId: 's',
      epoch: 0,
      routeKey: 'deepseek/v4',
      range: { start: 1, end: 2, prefixSeqs: [1, 2], prefixTokens: 2_000, head: [{ role: 'user', content: [] }] },
      run: () => new Promise(() => {}),
    })
    if (!entry) { console.error('NO_ENTRY'); process.exit(2) }
    const first = new AbortController()
    const waiter1 = manager.awaitReady('s', { epoch: 0, routeKey: 'deepseek/v4', signal: first.signal })
    const waiter2 = manager.awaitReady('s', { epoch: 0, routeKey: 'deepseek/v4' })
    const abortTimer = setTimeout(() => first.abort(), 30)
    abortTimer.unref()
    await Promise.all([waiter1, waiter2])
    console.log('CHILD_DONE')
  `
  const childPath = join(mkdtempSync(join(tmpdir(), 'dsb-waiters-')), 'child.mjs')
  writeFileSync(childPath, childSource)
  const result = spawnSync(process.execPath, [childPath], { timeout: 10_000, encoding: 'utf8' })
  t.after(() => rmSync(join(childPath, '..'), { recursive: true, force: true }))
  assert.match(result.stdout, /CHILD_DONE/, `child output: ${result.stdout} ${result.stderr}`)
  assert.equal(result.signal, null, 'the child must exit on its own once the entry settles — never hang so long the harness kills it')
})

test('pruneToolResults invalidates pre-compaction and tail bloat rejects pre-compaction, both falling back to sync compaction', async (t) => {
  // Subtest 1: pruneToolResults modifies surface -> invalidates pre-compact -> falls back to sync compaction.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-prune-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

    const events = makeEvents([
      { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'read_file' }] } } },
      { type: 'tool/result', data: { message: { toolCallId: 'c1', ok: true, content: [{ type: 'text', text: 'X'.repeat(5_000) }] } } },
    ])
    const session = makeSyntheticSession(events)
    let tokens = 82_000
    let nodeTokens = [
      { seq: 0, tokens: 2_000 },
      { seq: 1, tokens: 20_000 },
      { seq: 2, tokens: 20_000 },
      { seq: 3, tokens: 40_000 },
    ]
    let compactionCalls = 0
    const compaction = {
      async compactIfNeeded(_agent, _trigger, signal) {
        await this.summarize({ messages: session.deriveMessages() }, agent, signal)
        tokens = 20_000
        return { ok: true }
      },
      async compactNow() { return { ok: true } },
      async compactRegion(_s, _e, agentArg, signal) {
        await this.summarize({ messages: session.deriveMessages().slice(0, 3) }, agentArg, signal)
        tokens = 20_000
        return { ok: true }
      },
      async summarize() { return { summary: [] } },
    }
    const pruner = {
      pruneSession(sess) {
        // Replace seq 3 with a new pruned seq 99 (reduces slightly, still >= hard).
        sess.replaceSeq(3, { seq: 99, type: 'tool/result', data: { message: { toolCallId: 'c1', ok: true, content: [{ type: 'text', text: '[pruned]' }] } } })
        nodeTokens = nodeTokens.map(n => (n.seq === 3 ? { seq: 99, tokens: 38_000 } : n))
        tokens = 92_000
        return { pruned: [{ originalSeq: 3, replacementSeq: 99 }], charsRemoved: 4_000 }
      },
    }
    const ctx = fakeContext({
      services: {
        compaction,
        toolResultPruner: pruner,
        tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) },
      },
    })
    Object.assign(ctx, {
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'v4' }],
        resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
        stream(options) {
          if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
          compactionCalls += 1
          return makeStream({ text: `- Summary #${compactionCalls}` })()
        },
      },
      sessions: { messageProjections: [], flush: async () => {} },
      sessionController: {
        resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
      },
      workspaceRegistry: { archiveSession: async () => {} },
    })
    createRuntime(ctx, { home })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

    const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
    ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
    const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

    // Step 2: starts and completes pre-compact over [1, 2, 3].
    await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
    await waitFor(() => compactionCalls === 1)

    // Step 3: crosses hard (91.2k); pruner mutates surface (seq 3 -> 99) -> invalidates pre-compact -> sync compaction runs (2nd LLM call).
    tokens = 94_000
    await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
    assert.equal(compactionCalls, 2, 'pruning surface must invalidate pre-compact and trigger sync compaction fallback')
  }

  // Subtest 2: tail bloat (tailTokens + checkpointTokens >= target) rejects pre-compact and falls back to sync compaction.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-tailbloat-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

    const events = makeEvents([
      { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
    ])
    const session = makeSyntheticSession(events)
    let tokens = 80_000
    const nodeTokens = [
      { seq: 0, tokens: 2_000 },
      { seq: 1, tokens: 39_000 },
      { seq: 2, tokens: 39_000 },
    ]
    let compactionCalls = 0
    const regionRanges = []
    const compaction = {
      async compactIfNeeded(_agent, _trigger, signal) {
        await this.summarize({ messages: session.deriveMessages() }, agent, signal)
        tokens = 20_000
        return { ok: true }
      },
      async compactNow() { return { ok: true } },
      async compactRegion(start, end, agentArg, signal) {
        regionRanges.push([start, end])
        await this.summarize({ messages: session.deriveMessages().slice(0, 4) }, agentArg, signal)
        tokens = 20_000
        return { ok: true }
      },
      async summarize() { return { summary: [] } },
    }
    const ctx = fakeContext({
      services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
    })
    Object.assign(ctx, {
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'v4' }],
        resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
        stream(options) {
          if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
          compactionCalls += 1
          return makeStream({ text: `- Summary #${compactionCalls}` })()
        },
      },
      sessions: { messageProjections: [] },
      sessionController: {
        resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
      },
      workspaceRegistry: { archiveSession: async () => {} },
    })
    createRuntime(ctx, { home })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

    const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
    ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
    const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

    await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
    await waitFor(() => compactionCalls === 1)

    // Giant tail bloats to 92k alone (>= hard 91.2k)! Pre-compact must be rejected and fall back to sync compaction.
    session.pushEvent({ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'huge tail 1' }] } })
    session.pushEvent({ seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'huge tail 2' }] } } })
    session.pushEvent({ seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'tail latest u' }] } })
    session.pushEvent({ seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'tail latest a' }] } } })
    nodeTokens.push({ seq: 3, tokens: 45_000 }, { seq: 4, tokens: 45_000 }, { seq: 5, tokens: 10_000 }, { seq: 6, tokens: 10_000 })
    tokens = 190_000

    await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
    assert.equal(compactionCalls, 2, 'tail bloat past target must abandon pre-compact and fall back to sync compaction')
    assert.deepEqual(regionRanges, [[1, 4]], 'sync retained-tail fallback must compact through seq 4 instead of stale [1, 2]')
  }
})

test('lifecycle & route invalidation hooks abort in-flight pre-compaction across model switch, epoch bump, startSwitch, idle unload, forgetSessionParts, and ctx.dispose', async (t) => {
  const triggerInvalidationCase = async (tCtx, triggerName) => {
    const home = mkdtempSync(join(tmpdir(), `dsb-precompact-inv-${triggerName}-`))
    writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

    const events = makeEvents([
      { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
    ])
    const session = makeSyntheticSession(events)
    const nodeTokens = [
      { seq: 0, tokens: 2_000 },
      { seq: 1, tokens: 40_000 },
      { seq: 2, tokens: 40_000 },
    ]
    let capturedSignal
    let startedResolve
    const startedPromise = new Promise(r => { startedResolve = r })
    let compactionCalls = 0
    const compaction = {
      async compactIfNeeded() { return null },
      async compactNow() { return { ok: true } },
      async compactRegion(_s, _e, agentArg, signal) {
        await this.summarize({ messages: session.deriveMessages() }, agentArg, signal)
        return { ok: true }
      },
      async summarize() { return { summary: [] } },
    }
    const ctx = fakeContext({
      services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: 82_000, nodes: nodeTokens }) } },
    })
    Object.assign(ctx, {
      llm: {
        listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
        listModels: async () => [{ id: 'v4' }, { id: 'gpt-5' }],
        resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
        stream(options) {
          compactionCalls += 1
          if (compactionCalls === 1) {
            capturedSignal = options.signal
            startedResolve()
            return (async function* () {
              await new Promise(resolve => {
                options.signal?.addEventListener('abort', () => resolve(), { once: true })
              })
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
            })()
          }
          return makeStream({ text: '- Fresh summary' })()
        },
      },
      sessions: { messageProjections: [], flush: async () => {} },
      sessionController: {
        resolveAgent: async sessionId => ({ agent: { id: sessionId, status: 'idle', session, whenIdle: async () => {}, runMaintenance: async fn => fn(new AbortController().signal), inbox: { nextStep: [], nextTurn: [] } } }),
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
      },
      workspaceRegistry: { archiveSession: async () => {} },
    })
    const rt = createRuntime(ctx, { home })
    tCtx.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    await rt.load()

    const agent = {
      id: 'b2',
      status: 'running',
      inbox: { nextStep: [], nextTurn: [] },
      whenIdle: async () => {},
      runMaintenance: async fn => fn(new AbortController().signal),
      session,
    }
    ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
    const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

    await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
    await startedPromise
    assert.equal(capturedSignal.aborted, false, `${triggerName}: signal must start un-aborted`)

    if (triggerName === 'model-switch') {
      await preStep({ agent, step: 3, messages: [], modelSelection: { provider: 'openai', model: 'gpt-5' }, signal: new AbortController().signal }, async () => 'ok')
    } else if (triggerName === 'epoch-change') {
      rt.contextRuntime.bumpEpoch('b2', 'test-epoch')
      // Next pre-step sees new epoch 1 -> supersedes & aborts epoch 0 entry.
      await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
    } else if (triggerName === 'start-switch') {
      agent.status = 'idle'
      await rt.recoverNewPart('b2', 'b2', { manual: true, clean: true }).catch(() => {})
    } else if (triggerName === 'volatile-release') {
      await rt.releaseSession('b2', { reason: 'idle-unload', force: true })
    } else if (triggerName === 'forget-permanently') {
      rt.forgetSessionParts('b2')
    } else if (triggerName === 'ctx-dispose') {
      await ctx.dispose()
    }

    assert.equal(capturedSignal.aborted, true, `${triggerName}: in-flight pre-compaction must be aborted immediately`)
  }

  for (const name of ['model-switch', 'epoch-change', 'start-switch', 'volatile-release', 'forget-permanently', 'ctx-dispose']) {
    await triggerInvalidationCase(t, name)
  }
})

test('groupVaultMask redaction and tokenMeter size-budget trimming still execute on the pre-compaction hit path', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-vault-budget-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  // Prefix is 4,000 tokens (budget = floor(4000 * 0.95) - 112 = 3,688):
  // raw summary is ~1,500 tokens so evaluatePreCompactHit passes (4,000 > 1,500 + 112 AND
  // projectedTotal = 92,000 - 4,000 + 1,500 = 89,500 < 91,200), while adding a 25k-char
  // summary forces tokenMeter trimming inside writeCheckpoint on the pre-compact hit path!
  const nodeTokens = [
    { seq: 0, tokens: 76_000 },
    { seq: 1, tokens: 2_000 },
    { seq: 2, tokens: 2_000 },
  ]
  const checkpoints = []
  let compactionCalls = 0
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agentArg, signal) {
      const ckpt = await this.summarize({ messages: session.deriveMessages().slice(0, 3) }, agentArg, signal)
      checkpoints.push(ckpt)
      tokens = 80_000
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        // Summary (~3,650 tokens) fits currentPrefixTokens - 112 (3,888) so hit succeeds,
        // while checkpointText + kept/framing exceeds budget (3,688) so tokenMeter MUST trim it!
        const bloated = `Secret token TOP_SECRET_VAULT_42.\n${'Verbose detail line. '.repeat(680)}`
        return makeStream({ text: bloated })()
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  rt.groupVaultMask = () => value => String(value).replaceAll('TOP_SECRET_VAULT_42', '[VAULT_MASKED]')
  rt.redactGroupVault = (_sid, value) => (Array.isArray(value)
    ? value.map(b => (b?.type === 'text' ? { ...b, text: b.text.replaceAll('TOP_SECRET_VAULT_42', '[VAULT_MASKED]') } : b))
    : value)

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  // Step 2: pre-compact runs.
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await waitFor(() => compactionCalls === 1)

  // Step 3: push past hard (91.2k) with small tail.
  session.pushEvent({ seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u2' }] } })
  nodeTokens.push({ seq: 3, tokens: 12_000 })
  tokens = 91_400

  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 1, 'must reuse pre-compaction without a 2nd LLM call')
  assert.equal(checkpoints.length, 1)
  const text = checkpoints[0].summary[0].text
  assert.doesNotMatch(text, /TOP_SECRET_VAULT_42/, 'groupVaultMask must still redact pre-compacted summary text')
  assert.match(text, /\[VAULT_MASKED\]/)
  const rawText = JSON.stringify(checkpoints[0].rawOutput)
  assert.doesNotMatch(rawText, /TOP_SECRET_VAULT_42/, 'redactGroupVault must still redact pre-compacted rawOutput')
  const finalCost = meter.estimateMessage(createUserMessage({ content: [{ type: 'text', text }] }))
  const budget = Math.floor(4_000 * 0.95) - 112
  assert.ok(finalCost <= budget, `tokenMeter budget trim must still apply on pre-compact hit (${finalCost} <= ${budget})`)
})

test('config options: preCompact: false disables, preCompactRatio: 0.85 triggers early including idle, invalid ratio falls back to 1.0, and capIsBinding hits midTurnSoft', async (t) => {
  const chunk = 'Config test context line. '.repeat(260)

  // 1) preCompact: false completely disables background pre-compaction.
  {
    const { calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.55, // check = 25.3k, hard = 43.7k
      preCompact: false,
      toolOutput: ({ path }) => `OUT[${path}]:\n${chunk}`,
      onTurn(step) {
        if (step === 1) {
          return { toolCall: { id: 'tc-off-1', name: 'inspect_file', args: { path: 'a.js' } }, usage: { inputTokens: 27_000, outputTokens: 200 } }
        }
        if (step === 2) {
          return { toolCall: { id: 'tc-off-2', name: 'inspect_file', args: { path: 'b.js' } }, usage: { inputTokens: 44_200, outputTokens: 200 } }
        }
        return { text: 'DONE', usage: { inputTokens: 10_000, outputTokens: 100 } }
      },
    })
    await runTurn(`Run with preCompact disabled\n${chunk}`)
    const ckptCalls = calls.filter(c => c.kind === 'checkpoint')
    assert.equal(ckptCalls.length, 1)
    assert.equal(ckptCalls[0].turnCountAtStart, 2, 'with preCompact: false, compaction must only start synchronously at hard (after step 2), never at step 2 pre-step')
  }

  // 2) preCompactRatio: 0.85 triggers early in idle checkContext at 0.85 * check (< check).
  {
    const { calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.6, // usable=46k, check=27,600 -> preCompactLine = floor(27,600 * 0.85) = 23,460
      preCompactRatio: 0.85,
      onTurn(step) {
        if (step === 1) return { text: `EARLY_TURN1\n${chunk}`, usage: { inputTokens: 22_000, outputTokens: 2_500 } } // 24.5k >= 23,460 and < 27,600!
        return { text: 'OK', usage: { inputTokens: 5_000, outputTokens: 100 } }
      },
    })
    await runTurn(`Early preCompactRatio prompt\n${chunk}`)
    const fired = await waitFor(() => calls.some(c => c.kind === 'checkpoint'))
    assert.equal(fired, true, 'explicit preCompactRatio: 0.85 must trigger background pre-compaction at 0.85 * check even below check')
  }

  // 3) Invalid preCompactRatio (1.5) safely falls back to 1.0 -> does NOT fire below check!
  {
    const { calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 50_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.6, // check=27,600
      preCompactRatio: 1.5,
      onTurn() {
        return { text: `TURN_BELOW_CHECK\n${chunk}`, usage: { inputTokens: 22_000, outputTokens: 2_500 } }
      },
    })
    await runTurn(`Invalid ratio prompt\n${chunk}`)
    await new Promise(r => setTimeout(r, 80))
    assert.equal(calls.filter(c => c.kind === 'checkpoint').length, 0, 'invalid preCompactRatio must fall back to 1.0 and never fire below check')
  }

  // 4) capIsBinding (explicit checkTokens) triggers pre-compact at check and hits cleanly at midTurnSoft (< hard)!
  {
    const midPrefixChunk = 'Binding checkTokens realistic prefix body. '.repeat(600) // ~6.4k real tokens
    const { agent, calls, runTurn } = await bootRealDshBot(t, {
      contextWindow: 100_000,
      defaultMaxTokens: 4_000,
      checkRatio: 0.8,
      checkTokens: 20_000, // usable=96k, check=20k (binding!), midTurnSoft=30k, hard=91.2k
      toolOutput: ({ path }) => `CAP_OUT[${path}]:\n${path === 'cap1.js' ? midPrefixChunk : midPrefixChunk}`,
      onTurn(step) {
        if (step === 1) {
          return { toolCall: { id: 'tc-cap-1', name: 'inspect_file', args: { path: 'cap1.js' } }, usage: { inputTokens: 16_000, outputTokens: 200 } }
        }
        // Before step 2: tokens ~23k (>= check 20k, < midTurnSoft 30k) -> fires background pre-compact over ~13k real tokens!
        if (step === 2) {
          return { toolCall: { id: 'tc-cap-2', name: 'inspect_file', args: { path: 'cap2.js' } }, usage: { inputTokens: 25_000, outputTokens: 200 } }
        }
        // Before step 3: tokens ~31.6k (>= midTurnSoft 30k, < hard 91.2k) -> hits pre-compact with zero extra LLM call!
        return { text: 'CAP_BINDING_DONE', usage: { inputTokens: 10_000, outputTokens: 100 } }
      },
    })
    await runTurn(`Binding checkTokens prompt\n${midPrefixChunk}`)
    const ckptCalls = calls.filter(c => c.kind === 'checkpoint')
    assert.equal(ckptCalls.length, 1, 'capIsBinding midTurnSoft hit must reuse pre-compaction with zero extra LLM call')
    assert.equal(ckptCalls[0].turnCountAtStart, 1, 'pre-compaction must have started at step 2 pre-step (between check=20k and midTurnSoft=30k)')
    const step3Req = calls.filter(c => c.kind === 'turn').find(c => c.step === 3)
    assert.ok(step3Req.messages.some(m => m.role === 'user' && (m.content ?? []).some(b => String(b.text ?? '').includes('[Checkpoint 1]'))))
    assert.ok(step3Req.messages.some(m => m.role === 'tool' && (m.content ?? []).some(b => String(b.text ?? '').includes('CAP_OUT[cap2.js]'))))
    assert.equal(agent.session.id, 'm1')
  }
})

test('Plan A zero-waste gates skip step 1 under default ratio and skip when model-free tool pruning alone drops below check', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-zerowaste-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'read_file' }] } } },
    { type: 'tool/result', data: { message: { toolCallId: 'c1', ok: true, content: [{ type: 'text', text: 'BIG_TOOL_OUTPUT '.repeat(6_000) }] } } },
  ])
  const session = makeSyntheticSession(events)
  let compactionCalls = 0
  let prunable = true
  const pruner = {
    pruneContent: content => (prunable && content.some(b => (b.text?.length ?? 0) > 100) ? [{ type: 'text', text: '[pruned]' }] : null),
    pruneSession: () => ({ pruned: [], charsRemoved: 0 }),
  }
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion() { return { ok: true } },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: {
      compaction,
      toolResultPruner: pruner,
      tokenMeter: {
        ...meter,
        measure: () => ({
          totalTokens: 82_000, // check=76.8k, hard=91.2k
          nodes: [
            { seq: 0, tokens: 2_000 },
            { seq: 1, tokens: 20_000 },
            { seq: 2, tokens: 20_000 },
            { seq: 3, tokens: 40_000 },
          ],
        }),
      },
    },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream() {
        compactionCalls += 1
        return makeStream({ text: '- Summary' })()
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  // 1) Even when not prunable, step 1 under default preCompactRatio === 1.0 must NOT trigger pre-compaction.
  prunable = false
  await preStep({ agent, step: 1, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(compactionCalls, 0, 'default Plan A must not waste a pre-compaction LLM call on step 1')

  // 2) On step 2 when model-free pruning alone brings tokens below lines.check, must NOT trigger pre-compaction.
  prunable = true
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(compactionCalls, 0, 'Plan A must not spend a pre-compaction LLM call when model-free pruning covers lines.check')

  // 3) On step 2 once pruning cannot cover lines.check, Plan A triggers exactly once.
  prunable = false
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(await waitFor(() => compactionCalls === 1), true, 'Plan A must trigger once on step 2 when pruning cannot cover lines.check')
})

test('a summarize rooted outside the owning compaction invocation never consumes the handoff slot', async (t) => {
  // The slot is bound to the exact compaction invocation that validated it, through
  // the invocation's async context. A foreign writeCheckpoint rooted outside that
  // context — fired from a bare caller while the owner's compactRegion is suspended
  // inside writeCheckpoint's async window — must write its own synchronous summary
  // instead of committing the cache condensed for the owner's operation. The owner
  // then resumes and still consumes the hit with zero extra LLM calls.
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-invocation-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  let openRegionGate
  const regionGate = new Promise(r => { openRegionGate = r })
  let signalRegionOpen
  const regionOpen = new Promise(r => { signalRegionOpen = r })
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agentArg, signal) {
      // Signal the test before the owner's summarize starts: the foreign call must
      // root outside this invocation's async context, which a call from inside this
      // method never could.
      signalRegionOpen()
      await regionGate
      await this.summarize({ messages: session.deriveMessages() }, agentArg, signal)
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        const stream = makeStream({ text: compactionCalls === 1 ? '- PRECOMPACT_CACHED summary' : '- SYNC_FOREIGN summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1, 'the background pre-compaction ran exactly once')

  // Step 3 hits hard: condense consumes the entry, hands the slot to its own
  // invocation and enters compactRegion, which suspends on the test gate.
  tokens = 96_000
  const step3 = preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await regionOpen

  // The foreign summarize is invoked from here — the test body's async root, with no
  // invocation token in scope — while the owner's invocation is suspended mid-commit.
  const foreignResult = await compaction.summarize({ messages: session.deriveMessages() }, agent, new AbortController().signal)
  const foreignText = (foreignResult.summary ?? []).map(block => block.text ?? '').join('\n')
  assert.ok(
    foreignText.includes('SYNC_FOREIGN') && !foreignText.includes('PRECOMPACT_CACHED'),
    `a summarize outside the owning invocation must carry its own synchronous summary, never the cache: ${foreignText.slice(0, 120)}`,
  )

  // The owner resumes: its own summarize runs inside the invocation context and
  // consumes the hit without any further LLM call.
  openRegionGate()
  await step3
  assert.equal(compactionCalls, 2, 'only the foreign summarize paid an LLM call — the owner still consumed the cache for free')
})


test('a route flip inside writeCheckpoint\'s async window after validation refuses the cached summary', async (t) => {
  // The re-verification after the async boundary must compare against the live route
  // re-read at that point, not the config captured at entry: a route flip that lands
  // mid-commit invalidates the handoff contract even when no event listener ran.
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-routeflip-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  let liveProvider = 'deepseek'
  let liveModel = 'v4'
  const eventsSession = makeSyntheticSession(events)
  const session = {
    ...eventsSession,
    requestHeader: () => ({ config: { provider: liveProvider, model: liveModel, reasoningEffort: 'high', maxTokens: 4_000 }, tools: [{ name: 'read_file' }] }),
  }
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  const compactionProviders = []
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agentArg, signal) {
      // The flip lands in the microtask right after validation — inside
      // writeCheckpoint's async tail, before the commit.
      const pending = this.summarize({ messages: session.deriveMessages() }, agentArg, signal)
      queueMicrotask(() => { liveProvider = 'openai'; liveModel = 'gpt-5' })
      await pending
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'v4' }, { id: 'gpt-5' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        compactionProviders.push(options.provider)
        const stream = makeStream({ text: compactionCalls === 1 ? '- STALE_ROUTE summary' : '- SYNC_AFTER_ROUTEFLIP summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1)

  tokens = 96_000
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'a route flip inside the async window must abandon the compaction — the cached route-bound result is never committed')
  assert.deepEqual(
    compactionProviders,
    ['deepseek', 'openai'],
    'no summary request may go out on the abandoned route after the flip: the compaction restarts on the live route',
  )
})

test('a route-changed event while a handoff slot is active revokes the slot even though its entry is already consumed', async (t) => {
  // Once condense consumes the background entry there is no row left in the manager
  // for the route-change scan to compare. The scan must look at the active slot too:
  // a header event with a different route revokes it, and writeCheckpoint degrades
  // to a synchronous summary.
  const home = mkdtempSync(join(tmpdir(), 'dsb-precompact-routeevent-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const events = makeEvents([
    { type: 'system/message', data: { content: [{ type: 'text', text: 'sys' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'u1' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
  ])
  const session = makeSyntheticSession(events)
  let tokens = 82_000
  const nodeTokens = [
    { seq: 0, tokens: 2_000 },
    { seq: 1, tokens: 40_000 },
    { seq: 2, tokens: 40_000 },
  ]
  let compactionCalls = 0
  let rtRef
  const compaction = {
    async compactIfNeeded() { return null },
    async compactNow() { return { ok: true } },
    async compactRegion(_s, _e, agentArg, signal) {
      // The route-change event lands in the microtask right after validation, inside
      // writeCheckpoint's async window: the scan must revoke the active slot even
      // though its background entry was dropped at consumption time.
      const pending = this.summarize({ messages: session.deriveMessages() }, agentArg, signal)
      queueMicrotask(() => {
        rtRef?.emitForTest?.('session/event', session, {
          type: 'request/header',
          data: { header: { config: { provider: 'openai', model: 'gpt-5' } } },
        })
      })
      await pending
      return { ok: true }
    },
    async summarize() { return { summary: [] } },
  }
  const ctx = fakeContext({
    services: { compaction, tokenMeter: { ...meter, measure: () => ({ totalTokens: tokens, nodes: nodeTokens }) } },
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'v4' }, { id: 'gpt-5' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 }),
      stream(options) {
        if (options.purpose === 'steward') return makeStream({ text: JSON.stringify({ action: 'compact' }) })()
        compactionCalls += 1
        const stream = makeStream({ text: compactionCalls === 1 ? '- STALE_SLOT summary' : '- SYNC_AFTER_REVOKE summary' })()
        if (compactionCalls === 1 && precompactStreamDone !== undefined) {
          return (async function* () {
            yield* stream
            precompactStreamDone()
          })()
        }
        return stream
      },
    },
    sessions: { messageProjections: [] },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session } }),
      page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
    },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  rtRef = {
    emitForTest: (name, ...args) => {
      for (const listener of ctx.listeners.get(name) ?? []) listener(...args)
    },
  }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  await rt.load()

  const agent = { id: 'b2', status: 'running', inbox: { nextStep: [], nextTurn: [] }, session }
  ctx.listeners.get('agent/created').find(l => /adoptCompaction/.test(String(l)))({ agent })
  const preStep = ctx.listeners.get('agent/pre-step').find(l => /adoptCompaction/.test(String(l)))

  let precompactStreamDone
  const precompactDone = new Promise(r => { precompactStreamDone = r })
  await preStep({ agent, step: 2, messages: [], signal: new AbortController().signal }, async () => 'ok')
  await precompactDone
  assert.equal(compactionCalls, 1)

  tokens = 96_000
  await preStep({ agent, step: 3, messages: [], signal: new AbortController().signal }, async () => 'ok')
  assert.equal(compactionCalls, 2, 'a route-changed event must revoke the active handoff slot — the cache degrades to a synchronous summary')
})
