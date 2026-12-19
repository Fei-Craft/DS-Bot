import test from 'node:test'
import assert from 'node:assert/strict'

import {
  canonicalHeadings,
  findMalformedToolHistory,
  isOrphanToolUseError,
  normalizeNoteHeadings,
  resolveHeldBackStartupDelayMs,
} from '../src/host/parts/helpers.js'
import { createPartsState } from '../src/host/parts/state.js'
import { createPartsCompaction } from '../src/host/parts/compaction.js'
import { createPartsHandoff } from '../src/host/parts/handoff.js'
import { createPartsHistory } from '../src/host/parts/history.js'
import { createPartsRecovery } from '../src/host/parts/recovery.js'

function mockRt(overrides = {}) {
  return {
    ctx: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get() { return undefined },
      on() { return () => {} },
      effect() {},
    },
    config: {},
    state: {
      bots: new Map(),
      rooms: new Map(),
      contextParts: {},
      exchangeTurns: {},
      held: {},
    },
    warn() {},
    save: async () => {},
    botOf: () => undefined,
    isBotSession: () => false,
    roomOf: () => undefined,
    isPrivacyScopedWork: () => false,
    sessionMentionRefs: () => undefined,
    projectScheduleContent: (_id, content) => content,
    ...overrides,
  }
}

test('parts/helpers pure utilities normalize headings, detect orphan tool use, and validate startup delay', () => {
  const restored = canonicalHeadings('## 任务\nRefactor\n## 决定\nDone', ['Working on', 'Decisions'])
  assert.equal(typeof restored, 'string')
  assert.ok(restored.includes('## Working on'))
  assert.ok(restored.includes('## Decisions'))

  const normalized = normalizeNoteHeadings('## Working on\nBuild refactor\n## Decisions\nIn progress', ['Working on', 'Decisions'])
  assert.equal(typeof normalized, 'string')
  assert.ok(normalized.includes('Build refactor'))

  assert.equal(isOrphanToolUseError(new Error('unexpected tool_use_id found in tool_result blocks')), true)
  assert.equal(isOrphanToolUseError(new Error('ordinary network timeout')), false)

  assert.equal(resolveHeldBackStartupDelayMs(undefined), 3_000)
  assert.equal(resolveHeldBackStartupDelayMs(0), 0)
  assert.equal(resolveHeldBackStartupDelayMs(250), 250)

  const malformed = findMalformedToolHistory([
    { type: 'assistant/message', data: { content: [{ type: 'tool-call', id: 'tc-1', name: 'read' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'next message without tool result' }] } },
  ])
  assert.ok(malformed !== null)
})

test('parts/compaction cancelIdleCompaction aborts active idle compaction controller', () => {
  const rt = mockRt()
  const ps = createPartsState(rt)
  const compaction = createPartsCompaction({ rt, ps, deps: {} })

  const controller = new AbortController()
  ps.idleCompactions.set('part-1', controller)
  assert.equal(controller.signal.aborted, false)

  compaction.cancelIdleCompaction('part-1')
  assert.equal(controller.signal.aborted, true)
})

test('parts/history displayItems projects user and assistant events using lightweight mocks', () => {
  const rt = mockRt()
  const ps = createPartsState(rt)
  const history = createPartsHistory({ rt, ps, deps: {} })

  const events = [
    {
      seq: 1,
      time: 1000,
      type: 'turn/start',
      data: { turn: 1 },
    },
    {
      seq: 2,
      time: 1001,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Hello from user' }],
      },
    },
    {
      seq: 3,
      time: 2000,
      type: 'assistant/message',
      data: {
        message: {
          content: [{ type: 'text', text: 'Reply from bot' }],
        },
      },
    },
  ]

  const items = history.displayItems('part-1', events)
  assert.equal(items.length, 2)
  assert.equal(items[0].kind, 'user')
  assert.equal(items[0].text, 'Hello from user')
  assert.equal(items[1].kind, 'bot')
  assert.equal(items[1].text, 'Reply from bot')
})

test('parts/handoff tracks pending/stalled switches and clears auto-switch chain and backoff', async () => {
  const rt = mockRt({
    botOf: id => (id === 'bot-1' ? { id: 'bot-1', sessionId: 'part-a' } : undefined),
  })
  rt.state.switching = {}
  const ps = createPartsState(rt)
  const handoff = createPartsHandoff({
    rt,
    ps,
    deps: {
      noteText: () => '',
      writeNote: async () => '',
      partLines: () => ({ check: 100, hard: 200, usable: 250 }),
    },
  })

  ps.autoSwitchChains.set('bot-1', { count: 2, lastAt: Date.now() })
  ps.switchFailures.set('bot-1', { attempts: 3, nextAt: Date.now() + 60_000 })
  handoff.clearAutoSwitchChain('bot-1')
  handoff.clearPartSwitchBackoff('bot-1')
  assert.equal(ps.autoSwitchChains.has('bot-1'), false)
  assert.equal(ps.switchFailures.has('bot-1'), false)

  // Stalled same-part switching entry is reported by isSamePartStalledSwitch and hasPendingPartSwitch(botId).
  rt.state.switching['part-a'] = {
    botId: 'bot-1',
    stalled: true,
    since: Date.now() - 10_000,
  }
  assert.equal(handoff.isSamePartStalledSwitch('part-a'), true)
  assert.equal(handoff.hasPendingPartSwitch('bot-1'), true)

  delete rt.state.switching['part-a']
  assert.equal(handoff.isSamePartStalledSwitch('part-a'), false)
  assert.equal(handoff.hasPendingPartSwitch('bot-1'), false)
})

test('parts/recovery releaseVolatilePartRuntime clears volatile runtime maps and calls clearTailState', () => {
  let clearedTail
  const rt = mockRt()
  const ps = createPartsState(rt)
  const recovery = createPartsRecovery({
    rt,
    ps,
    deps: {
      clearTailState(id) { clearedTail = id },
    },
  })

  ps.inFlightRouteEpoch.set('sess-1', 2)
  ps.handoffClaimedTargets.add('sess-1')
  ps.hardPreStepBackoff.set('sess-1', Date.now())

  recovery.releaseVolatilePartRuntime('sess-1')
  assert.equal(clearedTail, 'sess-1')
  assert.equal(ps.inFlightRouteEpoch.has('sess-1'), false)
  assert.equal(ps.handoffClaimedTargets.has('sess-1'), false)
  assert.equal(ps.hardPreStepBackoff.has('sess-1'), false)
  assert.equal(recovery.isGroupNewPartActive('room-none'), false)
})
