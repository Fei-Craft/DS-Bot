import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const messages = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => {
  const seq = first + index
  return { who: 'User', text: `message-${seq}.`, seq }
})
const cursorOf = (value) => {
  const match = /after_seq: (\d+)/.exec(value)
  assert.ok(match, `the result must tell the caller where to continue: ${value}`)
  return Number(match[1])
}

async function start(t, room = {}, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-group-read-'))
  const contexts = []
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: Object.fromEntries(['a', 'b', 'c'].map(id => [id, { id, name: id, sessionId: id, createdAt: 1 }])),
    rooms: {
      r1: { id: 'r1', name: 'Ops', named: true, members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' }, log: [], seq: 0, seen: {}, ...room },
      r2: { id: 'r2', name: 'Other', named: true, members: ['c'], sessions: { c: 'gc' }, log: messages(1, 1), seq: 1 },
    },
    agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  t.after(async () => {
    for (const ctx of contexts) await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const boot = async () => {
    const ctx = fakeContext()
    Object.assign(ctx, {
      llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined },
      sessionController: {
        resolveAgent: async id => ({ agent: ctx.scopeAgent(id) }),
        ...(options.page ? { page: options.page } : {}),
      },
      sessions: { flush: async () => {} },
    })
    contexts.push(ctx)
    const rt = createRuntime(ctx, { home })
    await rt.load()
    const tool = rt.teamTools.find(item => item.name === 'read_group_chat')
    const read = (args = {}, sessionId = 'a') => tool.execute({ group: 'Ops', ...args }, { agent: { id: sessionId } })
    return { ctx, rt, tool, read, restart: async () => { await rt.save(); await ctx.dispose(); return boot() } }
  }
  return boot()
}

test('a default group read keeps the latest thirty messages and gives both pagination cursors', async (t) => {
  const host = await start(t, { log: messages(1, 40), seq: 40 })
  const read = await host.read()
  assert.match(read, /^Latest in "Ops" \(oldest first\):\nUser: message-11\./)
  assert.doesNotMatch(read, /message-10\./)
  assert.match(read, /message-40\./)
  assert.match(read, /pass before_seq: 11 to read earlier, or after_seq: 40 to continue/)
  assert.equal(cursorOf(read), 40)
})

test('reusing a group cursor returns no old message bodies', async (t) => {
  const host = await start(t, { log: messages(1, 3), seq: 3, seen: { b: 1 } })
  const read = await host.read({ after_seq: 3 })
  assert.match(read, /No new messages in "Ops" after #3/)
  assert.doesNotMatch(read, /message-/)
  assert.equal(cursorOf(read), 3)
  assert.deepEqual(host.rt.state.rooms.r1.seen, { b: 1 })
})

test('group readers keep independent cursors while new lines arrive with #seq prefixes', async (t) => {
  const host = await start(t, { log: messages(1, 3), seq: 3 })
  const before = cursorOf(await host.read())
  host.rt.logRoom(host.rt.state.rooms.r1, { who: 'User', text: 'message-4.' })
  await host.rt.ledger.flush('group-r1')
  const next = await host.read({ after_seq: before })
  assert.match(next, /^In "Ops" after #3 \(oldest first\):\n#4 User: message-4\./)
  assert.doesNotMatch(next, /message-[123]\./)
  assert.equal(cursorOf(next), 4)
  const other = await host.read({ after_seq: 1 }, 'b')
  assert.match(other, /#2 User: message-2\./)
  assert.match(other, /#3 User: message-3\./)
  assert.match(other, /#4 User: message-4\./)
  assert.doesNotMatch(other, /message-1\./)
  assert.deepEqual(host.rt.state.rooms.r1.seen, {})
})

test('incremental group reads page from the full ledger beyond room.log retention without false gaps', async (t) => {
  for (const count of [31, 60, 100]) {
    await t.test(`${count} unread messages`, async (t) => {
      const host = await start(t)
      const room = host.rt.state.rooms.r1
      for (let seq = 1; seq <= count; seq += 1) {
        host.rt.logRoom(room, { who: 'User', text: `message-${seq}.` })
      }
      await host.rt.ledger.flush('group-r1')
      assert.equal(room.log.length, Math.min(count, 60))
      let cursor = 0
      const seen = []
      for (let expectedStart = 1; expectedStart <= count; expectedStart += 30) {
        const expectedEnd = Math.min(expectedStart + 29, count)
        const page = await host.read({ after_seq: cursor })
        assert.doesNotMatch(page, /no longer/)
        assert.match(page, new RegExp(`#${expectedStart} User: message-${expectedStart}\\.`))
        assert.match(page, new RegExp(`#${expectedEnd} User: message-${expectedEnd}\\.`))
        if (expectedStart > 1) assert.doesNotMatch(page, new RegExp(`message-${expectedStart - 1}\\.`))
        if (expectedEnd < count) {
          assert.doesNotMatch(page, new RegExp(`message-${expectedEnd + 1}\\.`))
          assert.match(page, /More messages exist/)
        } else {
          assert.doesNotMatch(page, /More messages exist/)
        }
        cursor = cursorOf(page)
        assert.equal(cursor, expectedEnd)
        seen.push(cursor)
      }
      assert.ok(seen.at(-1) === count)
    })
  }
})

test('new group messages between pages are read after the previous page cursor', async (t) => {
  const host = await start(t, { log: messages(1, 31), seq: 31 })
  const first = await host.read({ after_seq: 0 })
  host.rt.logRoom(host.rt.state.rooms.r1, { who: 'User', text: 'message-32.' })
  await host.rt.ledger.flush('group-r1')
  const second = await host.read({ after_seq: cursorOf(first) })
  assert.match(second, /#31 User: message-31\./)
  assert.match(second, /#32 User: message-32\./)
  assert.doesNotMatch(second, /message-30\./)
  assert.equal(cursorOf(second), 32)
})

test('a group write during a read or backfill is either returned or left after its cursor', async (t) => {
  await t.test('during empty incremental read', async (t) => {
    const host = await start(t, { log: messages(1, 2), seq: 2 })
    const pending = host.read({ after_seq: 2 })
    host.rt.logRoom(host.rt.state.rooms.r1, { who: 'User', text: 'message-3.' })
    const first = await pending
    const next = await host.read({ after_seq: cursorOf(first) })
    assert.equal([first, next].filter(read => /message-3\./.test(read)).length, 1)
    assert.equal(cursorOf(next), 3)
    await host.rt.ledger.flush('group-r1')
  })

  await t.test('during async backfill after live room.seq advances', async (t) => {
    let release
    let markStarted
    const started = new Promise((resolve) => { markStarted = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    const host = await start(t, { log: messages(41, 42), seq: 42 }, {
      page: async () => {
        markStarted()
        await gate
        return { records: [], hasMore: false }
      },
    })
    const pending = host.read({ after_seq: 40 })
    // Force an async backfill with seq 41..42 present and 1..40 absent, while writing 43 mid-await.
    const pendingWithGap = host.read({ after_seq: 10 })
    await started
    host.rt.logRoom(host.rt.state.rooms.r1, { who: 'User', text: 'message-43.' })
    release()
    const [steady, gapped] = await Promise.all([pending, pendingWithGap])
    assert.match(steady, /#41 User: message-41\./)
    assert.match(gapped, /Messages 11–40 are no longer in this group's ledger\./)
    const followUp = await host.read({ after_seq: cursorOf(gapped) })
    assert.equal([gapped, followUp].filter(read => /message-43\./.test(read)).length, 1)
    assert.equal(cursorOf(followUp), 43)
    await host.rt.ledger.flush('group-r1')
  })
})

test('an expired group cursor names the missing range when backfill cannot recover it and still pages retained lines', async (t) => {
  const host = await start(t, { log: messages(41, 100), seq: 100 })
  const first = await host.read({ after_seq: 10 })
  assert.match(first, /Messages 11–40 are no longer in this group's ledger\./)
  assert.doesNotMatch(first, /latest 60/)
  assert.match(first, /#41 User: message-41\./)
  assert.match(first, /#70 User: message-70\./)
  assert.doesNotMatch(first, /message-71\./)
  assert.equal(cursorOf(first), 70)
  const second = await host.read({ after_seq: 70 })
  assert.doesNotMatch(second, /no longer/)
  assert.match(second, /#71 User: message-71\./)
  assert.match(second, /#100 User: message-100\./)
  assert.equal(cursorOf(second), 100)
})

test('after_seq backfills missing older lines from Session history and asks to retry on transient failures', async (t) => {
  const sessionEvents = messages(1, 50).map(line => ({
    seq: line.seq,
    type: 'user/message',
    time: 1000 + line.seq,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: line.text }] },
  }))
  const recoveredHost = await start(t, { log: messages(41, 50), seq: 50 }, {
    page: async () => ({ records: sessionEvents.map(event => ({ event })), hasMore: false }),
  })
  const page = await recoveredHost.read({ after_seq: 10 })
  assert.doesNotMatch(page, /no longer/)
  assert.match(page, /#11 User: message-11\./)
  assert.match(page, /#40 User: message-40\./)
  assert.equal(cursorOf(page), 40)

  const failingHost = await start(t, { log: messages(41, 50), seq: 50 }, {
    page: async () => { throw new Error('temporary history read failure') },
  })
  const failed = await failingHost.read({ after_seq: 10 })
  assert.match(failed, /^Messages in "Ops" after #10 could not be recovered just now \(its Session history could not be read: temporary history read failure\)\. Try again later\.$/)
})

test('after_seq filters transient and control ledger records without false gaps while keeping goal notices', async (t) => {
  await t.test('leading working rows and control events do not trigger a false gap or hide goal notices', async (t) => {
    const host = await start(t)
    const book = 'group-r1'
    host.rt.ledger.append(book, { event: 'round', from: 1, to: 10 })
    for (let seq = 1; seq <= 3; seq += 1) {
      host.rt.ledger.append(book, { seq, kind: 'working', who: 'b', botId: 'b', text: `working-${seq}` })
    }
    host.rt.ledger.append(book, { seq: 4, kind: 'approval', who: 'b', botId: 'b', text: 'approval-4' })
    host.rt.ledger.append(book, { seq: 5, event: 'dispatched', messageId: 'm-5' })
    host.rt.ledger.append(book, { seq: 6, kind: 'notice', reason: 'goal', event: 'start', title: 'Ship', count: 2, next: 'Build' })
    host.rt.ledger.append(book, { seq: 7, who: 'User', text: 'message-7.' })
    await host.rt.ledger.flush(book)
    host.rt.state.rooms.r1.seq = 7

    const read = await host.read({ after_seq: 0 })
    assert.doesNotMatch(read, /no longer/)
    assert.doesNotMatch(read, /working-|approval-4|dispatched/)
    assert.match(read, /#6 \[Goal "Ship" started with 2 stages; stage 1 "Build" is current\.\]/)
    assert.match(read, /#7 User: message-7\./)
    assert.equal(cursorOf(read), 7)
  })

  await t.test('a leading working row does not mask a real missing gap after it', async (t) => {
    const host = await start(t)
    const book = 'group-r1'
    host.rt.ledger.append(book, { seq: 1, kind: 'working', who: 'b', botId: 'b', text: 'working-1' })
    host.rt.ledger.append(book, { seq: 41, who: 'User', text: 'message-41.' })
    await host.rt.ledger.flush(book)
    host.rt.state.rooms.r1.seq = 41

    const read = await host.read({ after_seq: 0 })
    assert.match(read, /Messages 2–40 are no longer in this group's ledger\./)
    assert.match(read, /#41 User: message-41\./)
    assert.equal(cursorOf(read), 41)
  })

  await t.test('a gap followed only by non-member rows advances the cursor to the gap end', async (t) => {
    const host = await start(t)
    const book = 'group-r1'
    host.rt.ledger.append(book, { seq: 41, kind: 'working', who: 'b', botId: 'b', text: 'working-41' })
    await host.rt.ledger.flush(book)
    host.rt.state.rooms.r1.seq = 41

    const first = await host.read({ after_seq: 10 })
    assert.match(first, /Messages 11–40 are no longer in this group's ledger\./)
    assert.match(first, /No new messages in "Ops" after #10/)
    assert.equal(cursorOf(first), 40)
    const second = await host.read({ after_seq: 40 })
    assert.doesNotMatch(second, /no longer/)
    assert.match(second, /No new messages in "Ops" after #40/)
    assert.equal(cursorOf(second), 40)
  })
})

test('before_seq and after_seq agree on superseded messages, control events, and goal notices', async (t) => {
  const host = await start(t)
  const book = 'group-r1'
  host.rt.ledger.append(book, { seq: 1, who: 'User', text: 'opening line.' })
  host.rt.ledger.append(book, { seq: 2, kind: 'notice', reason: 'goal', event: 'start', title: 'Ship', count: 2, next: 'Build' })
  host.rt.ledger.append(book, { seq: 3, kind: 'working', who: 'b', botId: 'b', text: 'working-3' })
  host.rt.ledger.append(book, { seq: 4, event: 'dispatched', messageId: 'm-4' })
  host.rt.ledger.append(book, { seq: 5, who: 'User', text: 'claimed user message' })
  host.rt.ledger.append(book, { event: 'supersede', targetSeq: 5 })
  host.rt.ledger.append(book, { seq: 6, who: 'User', text: 'claimed user message', session: true })
  await host.rt.ledger.flush(book)
  host.rt.state.rooms.r1.seq = 6

  let openCalls = 0
  let recordCalls = 0
  const origOpen = host.rt.ledger.open
  const origRecord = host.rt.ledger.record
  host.rt.ledger.open = (name) => { openCalls += 1; return origOpen(name) }
  host.rt.ledger.record = (name, seq) => { recordCalls += 1; return origRecord(name, seq) }

  const forward = await host.read({ after_seq: 0 })
  assert.equal(openCalls, 1, `expected single ledger.open for after_seq, got ${openCalls}`)
  assert.equal(recordCalls, 0, `expected zero ledger.record for after_seq, got ${recordCalls}`)

  openCalls = 0
  recordCalls = 0
  const backward = await host.read({ before_seq: 7 })
  assert.equal(openCalls, 1, `expected single ledger.open for before_seq, got ${openCalls}`)
  assert.equal(recordCalls, 0, `expected zero ledger.record for before_seq, got ${recordCalls}`)

  const bodyLines = (text) => text.split('\n').filter(line => line.startsWith('#'))
  assert.deepEqual(bodyLines(backward), bodyLines(forward))
  assert.deepEqual(bodyLines(forward), [
    '#1 User: opening line.',
    '#2 [Goal "Ship" started with 2 stages; stage 1 "Build" is current.]',
    '#6 User: claimed user message',
  ])
})

test('default read omits before_seq when the only earlier ledger row is superseded', async (t) => {
  const host = await start(t)
  const book = 'group-r1'
  host.rt.ledger.append(book, { seq: 1, who: 'User', text: 'superseded opening' })
  host.rt.ledger.append(book, { event: 'supersede', targetSeq: 1 })
  host.rt.ledger.append(book, { seq: 2, who: 'User', text: 'claimed opening', session: true })
  await host.rt.ledger.flush(book)
  const room = host.rt.state.rooms.r1
  room.seq = 2
  room.log = [{ seq: 2, who: 'User', text: 'claimed opening', session: true }]

  const latest = await host.read()
  assert.doesNotMatch(latest, /before_seq:/)
  assert.equal(cursorOf(latest), 2)
  assert.match(await host.read({ before_seq: 2 }), /^No earlier messages in "Ops" before #2\.$/)
})

test('after_seq opens the ledger exactly once without calling ledger.record', async (t) => {
  const host = await start(t, { log: messages(1, 35), seq: 35 })
  let openCalls = 0
  let recordCalls = 0
  const origOpen = host.rt.ledger.open
  const origRecord = host.rt.ledger.record
  host.rt.ledger.open = (name) => { openCalls += 1; return origOpen(name) }
  host.rt.ledger.record = (name, seq) => { recordCalls += 1; return origRecord(name, seq) }

  const page = await host.read({ after_seq: 0 })
  assert.match(page, /#1 User: message-1\./)
  assert.match(page, /#30 User: message-30\./)
  assert.equal(openCalls, 1, `expected single ledger.open call, got ${openCalls}`)
  assert.equal(recordCalls, 0, `expected zero ledger.record calls, got ${recordCalls}`)
})

test('tool parameter descriptions reflect ledger retention and configured page size', async (t) => {
  const host = await start(t)
  const props = host.tool.parameters.properties
  assert.doesNotMatch(props.after_seq.description, /latest 60/i)
  assert.match(props.after_seq.description, /up to 30 later messages/)
  assert.match(props.after_seq.description, /seq, before_seq, or query/)
  assert.match(props.before_seq.description, /up to 30 earlier messages/)
})

test('empty group reads return a usable zero cursor', async (t) => {
  const host = await start(t)
  assert.equal(cursorOf(await host.read()), 0)
  const read = await host.read({ after_seq: 0 })
  assert.match(read, /No new messages in "Ops" after #0/)
  assert.equal(cursorOf(read), 0)
})

test('invalid group cursors are rejected before any history is returned', async (t) => {
  const host = await start(t, { log: messages(1, 2), seq: 2 })
  for (const after_seq of [-1, Number.MAX_SAFE_INTEGER + 1]) {
    const read = await host.read({ after_seq })
    assert.match(read, /after_seq must be a non-negative safe integer/)
    assert.doesNotMatch(read, /message-/)
  }
  for (const after_seq of [1.5, '1', null, NaN, Infinity]) {
    await assert.rejects(async () => host.read({ after_seq }), { code: 'INVALID_ARGS' })
  }
})

test('a group cursor cannot be combined with seq, before_seq, or a non-empty query', async (t) => {
  const host = await start(t, { log: messages(1, 2), seq: 2 })
  assert.match(await host.read({ seq: 1, after_seq: 0 }), /either seq or after_seq, not both/)
  assert.match(await host.read({ before_seq: 2, after_seq: 0 }), /either before_seq or after_seq, not both/)
  assert.match(await host.read({ query: 'message', after_seq: 0 }), /either query or after_seq, not both/)
  const blankQuery = await host.read({ query: '   ', after_seq: 0 })
  assert.match(blankQuery, /#1 User: message-1\./)
})

test('a cursor ahead of the group offers recovery instead of silently skipping future lines', async (t) => {
  const host = await start(t, { log: messages(1, 2), seq: 2 })
  const read = await host.read({ after_seq: 100 })
  assert.match(read, /ahead.*latest seq 2/)
  assert.match(read, /without after_seq/)
  assert.doesNotMatch(read, /message-/)
})

test('incremental reads keep the long-line limit and single-seq full reads', async (t) => {
  const long = `start-${'x'.repeat(21_000)}-end`
  const host = await start(t, { log: [{ who: 'User', text: long, seq: 1 }], seq: 1 })
  const read = await host.read({ after_seq: 0 })
  assert.match(read, /#1 User: start-/)
  assert.match(read, /cut; 21010 characters in all; read_group_chat with seq 1 reads it whole/)
  assert.ok(read.length < 2300)
  assert.equal(cursorOf(read), 1)
  const whole = await host.read({ seq: 1 })
  assert.match(whole, /^User: start-/)
  assert.ok(whole.length > 20_000 && whole.length < 20_200)
  assert.doesNotMatch(whole, /after_seq:/)
})

test('textless group events advance the cursor and keep their meaning', async (t) => {
  const host = await start(t, {
    log: [{ who: 'b', botId: 'b', kind: 'stopped', seq: 1 }, ...messages(2, 2)],
    seq: 2,
  })
  const read = await host.read({ after_seq: 0 })
  assert.match(read, /#1 \[The user stopped b's work here\]/)
  assert.match(read, /#2 User: message-2\./)
  assert.equal(cursorOf(read), 2)
})

test('incremental reads enforce the same group visibility as other reads', async (t) => {
  const host = await start(t, { log: messages(1, 1), seq: 1 })
  assert.match(await host.read({ after_seq: 0 }, 'b'), /message-1\./)
  assert.match(await host.read({ group: 'Other', after_seq: 0 }), /message-1\./)
  assert.match(await host.read({ after_seq: 0 }, 'c'), /No group chat called "Ops" that you can see/)
  assert.match(await host.read({ after_seq: 0 }, 'outsider'), /Only Bots on the team/)
})

test('the group cursor continues after a runtime restart', async (t) => {
  const host = await start(t, { log: messages(1, 3), seq: 3 })
  const before = cursorOf(await host.read())
  host.rt.logRoom(host.rt.state.rooms.r1, { who: 'User', text: 'message-4.' })
  const again = await host.restart()
  const read = await again.read({ after_seq: before })
  assert.match(read, /#4 User: message-4\./)
  assert.doesNotMatch(read, /message-[123]\./)
  assert.equal(cursorOf(read), 4)
})

test('unversioned group logs gain sequence numbers before incremental reads', async (t) => {
  const host = await start(t, { log: [{ who: 'User', text: 'legacy-one' }, { who: 'User', text: 'legacy-two' }], seq: undefined })
  const read = await host.read({ after_seq: 1 })
  assert.doesNotMatch(read, /legacy-one/)
  assert.match(read, /#2 User: legacy-two/)
  assert.equal(cursorOf(read), 2)
})
