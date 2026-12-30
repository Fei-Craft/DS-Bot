// Regression tests for the clear's cleanup cascade: schedules and per-part caches
// move before the other cleanup steps (a task firing in the window must not write
// a retired part, and a waiting schedule service must not skip the cache cleanup),
// the finish callback of a schedule move can no longer reject unhandled, a prior
// failed switch's orphan fresh part survives the clear, and deleteBot cascades
// into the retired chat sessions.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CANARY, baseTeam, dmEvents, openHost } from './clear-bot-history-helpers.js'

function openClearingHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    ...options,
  })
}

test('schedules and caches move before the index purge, even when the schedule service waits', async (t) => {
  const h = openClearingHost(t)
  const { rt, warnings } = h
  await rt.load()
  const order = []
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    order.push(`move:${from}`)
    if (from === 'dm-1') {
      const error = Object.assign(new Error('schedule service not mounted'), { code: 'schedule/pending' })
      throw error
    }
    return origMove.call(rt, from, to, opts)
  }
  const origPurge = rt.purgeChatIndexSessions
  rt.purgeChatIndexSessions = async sessionIds => {
    order.push('purge')
    return origPurge.call(rt, sessionIds)
  }
  const approvals = []
  const origApprovals = rt.cancelApprovals
  rt.cancelApprovals = sessionId => { approvals.push(sessionId); return origApprovals?.(sessionId) }
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true)
  assert.ok(order.indexOf('move:dm-2') !== -1 && order.indexOf('move:dm-2') < order.indexOf('purge'), `schedules must move before the index purge: ${order.join(', ')}`)
  assert.deepEqual(approvals, ['dm-2', 'dm-1'], 'the cache cleanup runs for every old part, moved or not')
  assert.deepEqual(Object.keys(rt.state.switching), ['dm-1'], 'the waiting part stays pending for heldBack')
  assert.ok(warnings.some(line => line.includes('dm-1') && line.includes('wait for the schedule service')), warnings.join('\n'))
  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {}, 'heldBack finishes the waiting part')
})

test('a schedule finish callback that fails to save is awaited, caught, and never unhandled', async (t) => {
  const h = openClearingHost(t)
  const { rt, warnings } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    const finish = await origMove.call(rt, from, to, opts)
    return async () => { throw new Error('state lock lost') }
  }
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true)
  assert.deepEqual(rt.state.switching, {}, 'the archival itself still completes')
  assert.ok(warnings.some(line => line.includes('schedule cleanup of cleared part dm-2') && line.includes('state lock lost')), warnings.join('\n'))
  await new Promise(resolve => setTimeout(resolve, 50))
})

test('a prior failed switch leaves its orphan fresh part to the clear, which retires or re-queues it', async (t) => {
  const h = openClearingHost(t, {
    team: baseTeam({ switching: { 'dm-1': { botId: 'b1', freshId: 'orphan-9', orphanOnly: true, stalled: true, since: 1 } } }),
  })
  const { rt, archived } = h
  await rt.load()
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true)
  assert.ok(archived.includes('orphan-9'), 'the orphan fresh part is retired with the record')
  assert.deepEqual(rt.state.switching, {}, 'the merged record is fully cleaned')
})

test('an orphan that still fails to archive stays retryable through heldBack', async (t) => {
  const h = openClearingHost(t, {
    team: baseTeam({ switching: { 'dm-1': { botId: 'b1', freshId: 'orphan-9', orphanOnly: true, stalled: true, since: 1 } } }),
  })
  const { rt, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'orphan-9') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true)
  const entry = rt.state.switching['dm-1']
  assert.equal(entry?.orphanOnly, true)
  assert.equal(entry?.freshId, 'orphan-9')
  assert.equal(entry?.archiveOnly, undefined, 'the old part itself is archived; only the orphan remains')
  assert.ok(archived.includes('dm-1'))
  h.ctx.workspaceRegistry.archiveSession = origArchive
  await rt.heldBack()
  assert.ok(archived.includes('orphan-9'), 'heldBack retries the orphan')
  assert.deepEqual(rt.state.switching, {})
})

test('heldBack replays the per-part cleanup a crashed clear never ran', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async () => { throw new Error('schedule db locked') }
  await rt.clearBotHistory('b1')
  const approvals = []
  const origApprovals = rt.cancelApprovals
  rt.cancelApprovals = sessionId => { approvals.push(sessionId); return origApprovals?.(sessionId) }
  const notes = []
  const origNotes = rt.deleteSegmentNotes
  rt.deleteSegmentNotes = async sids => { notes.push(...sids); return origNotes?.(sids) }
  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  for (const sid of ['dm-1', 'dm-2']) {
    assert.ok(approvals.includes(sid), `heldBack replays the approval cleanup for ${sid}`)
    assert.ok(notes.includes(sid), `heldBack replays the segment note cleanup for ${sid}`)
  }
})

test('deleteBot cascades into the retired chat sessions a clear left pending', async (t) => {
  const h = openClearingHost(t, { team: baseTeam({ mainBotIds: [] }) })
  const { rt, archived } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from) => {
    if (from === 'dm-1') throw new Error('schedule db locked')
    return undefined
  }
  await rt.clearBotHistory('b1')
  assert.equal(rt.state.switching['dm-1']?.archiveOnly, true)
  rt.moveSchedules = origMove
  const released = []
  const origRelease = rt.releaseSession
  rt.releaseSession = (sessionId, opts) => { released.push(sessionId); return origRelease?.(sessionId, opts) }
  await rt.deleteBot('b1')
  assert.ok(archived.includes('dm-1'), 'the retired part is archived with the Bot')
  assert.ok(released.includes('dm-1'), 'the retired part is released with the Bot')
  assert.equal(rt.state.switching['dm-1'], undefined, 'no cleanup record outlives the Bot')
  assert.equal(rt.state.bots.b1, undefined)
})

test('a scheduled wake promised to a retiring part is rejected instead of starting a turn', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async () => { throw new Error('schedule db locked') }
  await rt.clearBotHistory('b1')
  rt.moveSchedules = origMove
  const handlers = ctx.listeners.get('agent/pre-step') ?? []
  assert.ok(handlers.length > 0)
  const payload = {
    agent: { id: 'dm-1', session: { id: 'dm-1' } },
    step: 1,
    messages: [{ id: 'm1', source: { kind: 'schedule' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER] ping' }] }],
  }
  // The parts pre-step registers last among the middleware; only its decision is
  // under test here, so earlier middleware that cannot run on a synthetic payload
  // is skipped.
  let nextCalled = false
  const decision = await handlers.at(-1)(payload, async () => { nextCalled = true })
  assert.equal(decision?.kind, 'reject', 'the scheduled wake must be rejected for the retiring part')
  assert.equal(nextCalled, false, 'the rejected wake never reaches the retiring part')
})
