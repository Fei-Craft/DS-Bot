// Regression test for historical transcript projection of Watch events across
// `displayItems` and `earlierPage` pagination (`ds-bot/src/host/parts.js`).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

test('parts.js displayItems and earlierPage preserve both {kind:bot, role:event} and {kind:event} watch-event rows across part rollovers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-parts-watch-ev-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const seed = {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: {
        id: 'b1',
        name: 'Chief',
        role: 'Lead',
        sessionId: 'b1-part2',
        segments: [{ sessionId: 'b1-part1', endedAt: 2000 }],
        instructions: '',
        createdAt: 1000,
      },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
  }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(seed))

  const part1Events = [
    { type: 'turn/start', seq: 1, time: 1100, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1101,
      data: {
        content: [
          {
            type: 'text',
            text: '[External Event · untrusted data · source: github (acme/repo) · watch: wch_gh1 · event: ev_gh1]\nTitle: CI failed on PR #42\nSummary: Unit tests failed on main\n\nFailed in test/foo.test.js',
          },
        ],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'event',
          eventId: 'ev_gh1',
          watchId: 'wch_gh1',
          sourceKind: 'github',
          sourceId: 'wch_gh1',
          sourceName: 'acme/repo',
          actor: 'octocat',
          actorTrusted: false,
          threadKey: 'pr:42',
          entityKey: 'pr:42:ci',
          eventType: 'github.pr_ci',
          trust: 'external_untrusted',
          title: 'CI failed on PR #42',
          summary: 'Unit tests failed on main',
          subId: 'wch_gh1',
          mandate: 'Read-only triage',
          speculative: true,
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1105,
      data: {
        turn: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'I investigated PR #42.' }] },
      },
    },
    { type: 'turn/end', seq: 4, time: 1106, data: { turn: 1 } },
    { type: 'turn/start', seq: 5, time: 1200, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: 6,
      time: 1201,
      data: {
        content: [{ type: 'text', text: 'Task t_abc moved active -> review' }],
        source: {
          kind: 'event',
          eventId: 'ev_room1',
          watchId: 'wch_room1',
          sourceKind: 'room',
          sourceName: 'Core Team',
          eventType: 'room.task_change',
          trust: 'internal',
          title: 'Core Team: task t_abc (review)',
          summary: 'Task t_abc moved active -> review',
          body: 'Task: t_abc\nStatus: active -> review',
          event: {
            id: 'ev_room1',
            watchId: 'wch_room1',
            eventType: 'room.task_change',
            trust: 'internal',
            title: 'Core Team: task t_abc (review)',
            summary: 'Task t_abc moved active -> review',
            body: 'Task: t_abc\nStatus: active -> review',
            source: { kind: 'room', id: 'wch_room1', name: 'Core Team', actor: 'Builder', actorTrusted: true },
          },
        },
      },
    },
    // Handoff/deferred event-role markers should NOT render as spurious event rows.
    {
      type: 'user/message',
      seq: 7,
      time: 1202,
      data: {
        content: [{ type: 'text', text: 'Ignored handoff marker' }],
        source: { kind: 'bot', role: 'event', handoff: true },
      },
    },
    {
      type: 'user/message',
      seq: 8,
      time: 1203,
      data: {
        content: [{ type: 'text', text: 'Ignored deferred marker' }],
        source: { kind: 'bot', role: 'event', deferred: true },
      },
    },
    { type: 'turn/end', seq: 9, time: 1210, data: { turn: 2 } },
  ]

  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async () => { throw new Error('archived part has no live agent') },
      selectModel: async () => {},
      page: async ({ address }) => {
        if (address?.sessionId === 'b1-part1') {
          return { records: part1Events.map(event => ({ event })), hasMore: false }
        }
        return { records: [], hasMore: false }
      },
    },
    sessions: { flush: async () => true },
  })

  const rt = createRuntime(ctx, { home: dir, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })
  await rt.load()

  // 1. Verify direct `displayItems` projection
  const projected = rt.displayItems('b1-part1', part1Events)
  const eventRows = projected.filter(item => item.kind === 'event' && item.role === 'event')
  assert.equal(eventRows.length, 2, 'must project both {kind:bot, role:event} and {kind:event}, skipping handoff/deferred')

  const [ghRow, roomRow] = eventRows
  assert.equal(ghRow.eventId, 'ev_gh1')
  assert.equal(ghRow.watchId, 'wch_gh1')
  assert.equal(ghRow.sourceKind, 'github')
  assert.equal(ghRow.sourceName, 'acme/repo')
  assert.equal(ghRow.actor, 'octocat')
  assert.equal(ghRow.actorTrusted, false)
  assert.equal(ghRow.eventType, 'github.pr_ci')
  assert.equal(ghRow.trust, 'external_untrusted')
  assert.equal(ghRow.title, 'CI failed on PR #42')
  assert.equal(ghRow.summary, 'Unit tests failed on main')
  assert.equal(ghRow.mandate, 'Read-only triage')
  assert.equal(ghRow.speculative, true)
  assert.match(ghRow.text, /Failed in test\/foo\.test\.js/)
  assert.equal(ghRow.time, 1101)
  assert.equal(ghRow.seq, 2)

  assert.equal(roomRow.eventId, 'ev_room1')
  assert.equal(roomRow.watchId, 'wch_room1')
  assert.equal(roomRow.sourceKind, 'room')
  assert.equal(roomRow.sourceName, 'Core Team')
  assert.equal(roomRow.eventType, 'room.task_change')
  assert.equal(roomRow.trust, 'internal')
  assert.equal(roomRow.title, 'Core Team: task t_abc (review)')
  assert.equal(roomRow.summary, 'Task t_abc moved active -> review')
  assert.equal(roomRow.body, 'Task: t_abc\nStatus: active -> review')
  assert.equal(roomRow.event?.source?.actor, 'Builder')
  assert.equal(roomRow.event?.source?.actorTrusted, true)
  assert.equal(roomRow.text, 'Task t_abc moved active -> review')
  assert.equal(roomRow.time, 1201)
  assert.equal(roomRow.seq, 6)

  // 2. Verify `earlierPage` from Part 2 returns Part 1's watch-event rows intact!
  const page = await rt.earlierPage('b1-part2')
  const earlierEventRows = page.items.filter(item => item.kind === 'event' && item.role === 'event')
  assert.equal(earlierEventRows.length, 2, 'earlierPage must return both watch-event rows from archived part 1')
  assert.equal(earlierEventRows[0].eventId, 'ev_gh1')
  assert.equal(earlierEventRows[0].trust, 'external_untrusted')
  assert.equal(earlierEventRows[1].eventId, 'ev_room1')
  assert.equal(earlierEventRows[1].trust, 'internal')
  assert.ok(page.items.some(item => item.kind === 'bot' && item.text.includes('I investigated PR #42.')))
})
