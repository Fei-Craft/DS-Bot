// Regression tests for the clear's cleanup cascade: schedules and per-part caches
// move before the other cleanup steps (a task firing in the window must not write
// a retired part, and a waiting schedule service must not skip the cache cleanup),
// the finish callback of a schedule move can no longer reject unhandled, a prior
// failed switch's orphan fresh part survives the clear, and deleteBot cascades
// into the retired chat sessions.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { resolvedViewsFile } from '../src/host/resolved-views.js'
import { baseTeam, dmEvents, openHost, readJson, seedArtifacts } from './clear-bot-history-helpers.js'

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
    await origMove.call(rt, from, to, opts)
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
  // Locate the middleware by behavior rather than registration order: other modules
  // also register agent/pre-step and cannot run on this synthetic payload.
  let rejecting
  for (const handler of handlers) {
    let nextCalled = false
    let decision
    try {
      decision = await handler(payload, async () => { nextCalled = true })
    } catch {
      continue
    }
    if (decision?.kind === 'reject') {
      rejecting = { nextCalled }
      break
    }
  }
  assert.ok(rejecting, 'a pre-step handler must reject the scheduled wake for the retiring part')
  assert.equal(rejecting.nextCalled, false, 'the rejected wake never reaches the retiring part')
})

test('heldBack replays the Bot-level cleanup and pending cards of a crashed clear', async (t) => {
  const h = openHost(t, {
    team: baseTeam({
      switching: {
        'dm-1': {
          botId: 'b1',
          archiveOnly: true,
          cleared: true,
          since: 1,
          pendingCards: [{ kind: 'view', card: { id: 'v-1', callId: 'call-v' } }],
        },
      },
    }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'dm-1', lastAt: 1000, preview: 'CANARY_TAIL_PREVIEW' }))
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  const moved = []
  const origMoveNotes = rt.moveSilentNotes
  rt.moveSilentNotes = async (from, to) => {
    moved.push([from, to])
    return origMoveNotes?.call(rt, from, to)
  }
  const retired = []
  const origRetire = rt.retireForegroundNotes
  rt.retireForegroundNotes = (botId, freshId) => {
    retired.push([botId, freshId])
    return origRetire?.call(rt, botId, freshId)
  }
  const closed = []
  rt.closeCard = (sessionId, card, outcome) => closed.push([sessionId, card?.id, outcome])
  const resolved = []
  rt.resolveUserQuestionWait = entry => resolved.push(entry)
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('dm-1'), 'the retired part is archived')
  assert.ok(moved.some(([from, to]) => from === 'dm-1' && to === 'dm-2'), `silent notes rebind to the kept part: ${JSON.stringify(moved)}`)
  assert.ok(retired.some(([botId, freshId]) => botId === 'b1' && freshId === 'dm-2'), `foreground notes retire onto the kept part: ${JSON.stringify(retired)}`)
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'old side chats are removed on replay')
  assert.equal(existsSync(join(home, 'side', 'b2.json')), true, 'another Bot keeps its side chats')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-1.json')), false, 'the old part aside cards are removed on replay')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-2.json')), true, 'the kept fresh part aside cards stay on replay')
  assert.equal(existsSync(join(home, 'btw', 'b2', 'dm-b2.json')), true, 'another Bot keeps its aside cards')
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'the old chat tail is removed on replay')
  assert.equal(existsSync(join(home, 'chat-tails', 'b2.json')), true, 'another Bot keeps its chat tail')
  assert.deepEqual(closed, [['dm-1', 'v-1', 'dismissed']], 'pending cards close without history')
  assert.deepEqual(resolved.map(entry => [entry.sessionId, entry.kind, entry.cardId, entry.status]), [['dm-1', 'view', 'v-1', 'cancelled']], 'pending card waits resolve')
})

test('a cleared part that keeps failing does not stall permanently and archives once the backend recovers', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failArchive = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failArchive && id === 'dm-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const reply = await rt.clearBotHistory('b1')
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  for (let i = 0; i < 6; i += 1) await rt.heldBack()
  const record = rt.state.switching['dm-1']
  assert.ok(record, 'the retired part is still pending while the backend fails')
  assert.equal(record.cleared, true)
  assert.notEqual(record.stalled, true, 'the cleared cleanup is not permanently stalled')
  assert.ok(record.attempts >= 5, `the retry budget was exercised: ${record.attempts}`)
  failArchive = false
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-1'], undefined, 'the recorded retry completes once the backend recovers')
  assert.ok(archived.includes('dm-1'))
})

test('deleteBot archives an orphan fresh part left on a cleared part switching record', async (t) => {
  const h = openClearingHost(t, {
    team: baseTeam({ mainBotIds: [], switching: { 'dm-1': { botId: 'b1', orphanOnly: true, freshId: 'orphan-9', stalled: true, since: 1 } } }),
  })
  const { rt, archived } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    if (from === 'dm-1') throw new Error('schedule db locked')
    return origMove.call(rt, from, to, opts)
  }
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failOrphan = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failOrphan && id === 'orphan-9') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.clearBotHistory('b1')
  assert.equal(rt.state.switching['dm-1']?.freshId, 'orphan-9', 'the orphan stays recorded while its archive fails')
  assert.equal(archived.includes('orphan-9'), false)
  rt.moveSchedules = origMove
  failOrphan = false
  await rt.deleteBot('b1')
  assert.ok(archived.includes('dm-1'), 'the cleared part is archived with the Bot')
  assert.ok(archived.includes('orphan-9'), 'the orphan fresh part is archived with the Bot')
  assert.equal(rt.state.switching['dm-1'], undefined, 'no cleanup record outlives the Bot')
})

test('a clear keeps pending cards on the retired part record until inline cleanup handles them', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  let seen
  const origCancel = rt.cancelApprovals
  rt.cancelApprovals = sessionId => {
    if (sessionId === 'dm-1' && seen === undefined) {
      const record = rt.state.switching['dm-1']
      seen = {
        cleared: record?.cleared,
        pendingCards: JSON.parse(JSON.stringify(record?.pendingCards)),
      }
    }
    return origCancel?.(sessionId)
  }
  const reply = await rt.clearBotHistory('b1')
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(seen?.cleared, true)
  assert.deepEqual(seen?.pendingCards, [{ kind: 'view', card: { id: 'v-1', callId: 'call-v' } }])
  assert.equal(rt.state.switching['dm-1'], undefined, 'the record is removed once the clear finishes')
})

test('heldBack retries of a cleared part keep side chats, aside cards, and chat tails created after the clear', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failArchive = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failArchive && id === 'dm-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'inline cleanup removes the old side chats')
  assert.equal(existsSync(join(home, 'btw', 'b1')), false, 'inline cleanup removes the old aside cards')
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'inline cleanup removes the old chat tail')
  assert.equal(rt.state.switching['dm-1']?.botCleanupDone, true, 'inline cleanup marks the Bot-level replay done')
  assert.equal(readJson(join(home, 'state.json')).switching['dm-1']?.botCleanupDone, true, 'the marker is saved before the archive retry')
  mkdirSync(join(home, 'btw', 'b1'), { recursive: true })
  writeFileSync(join(home, 'btw', 'b1', `${freshId}.json`), JSON.stringify([{ id: 'card-new', botId: 'b1', partId: freshId, atSeq: 1, question: 'CANARY_BTW_NEW', answer: 'a', status: 'done', createdAt: 2, finishedAt: 3 }]))
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b1.json'), JSON.stringify([{ id: 'side-new', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'entry-new', question: 'CANARY_SIDE_NEW', answer: 'a', status: 'done' }] }]))
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: freshId, lastAt: 2000, preview: 'CANARY_TAIL_NEW' }))
  for (let i = 0; i < 3; i += 1) await rt.heldBack()
  assert.ok(rt.state.switching['dm-1'], 'the retired part stays pending while the archive backend fails')
  assert.ok(rt.state.switching['dm-1'].attempts >= 2, 'heldBack retried the archive')
  assert.equal(existsSync(join(home, 'btw', 'b1', `${freshId}.json`)), true, 'new aside cards survive heldBack retries')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true, 'new side chats survive heldBack retries')
  assert.equal(readJson(join(home, 'chat-tails', 'b1.json')).preview, 'CANARY_TAIL_NEW', 'the new chat tail survives heldBack retries')
  failArchive = false
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-1'], undefined)
  assert.ok(archived.includes('dm-1'))
  assert.equal(existsSync(join(home, 'btw', 'b1', `${freshId}.json`)), true, 'the recovered archive leaves new aside cards alone')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true, 'the recovered archive leaves new side chats alone')
  assert.equal(readJson(join(home, 'chat-tails', 'b1.json')).preview, 'CANARY_TAIL_NEW', 'the recovered archive leaves the new chat tail alone')
})

test('a legacy cleared record wipes the old Bot-level artifacts once, then keeps new ones across retries', async (t) => {
  const h = openHost(t, {
    team: baseTeam({
      switching: { 'dm-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 } },
    }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'dm-1', lastAt: 1000, preview: 'CANARY_TAIL_PREVIEW' }))
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failArchive = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failArchive && id === 'dm-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.heldBack()
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'the first replay removes the pre-clear side chats')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-1.json')), false, 'the first replay removes the old part aside cards')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-2.json')), true, 'the kept fresh part aside cards stay')
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'the first replay removes the pre-clear chat tail')
  assert.equal(existsSync(join(home, 'side', 'b2.json')), true, 'another Bot keeps its side chats')
  assert.equal(rt.state.switching['dm-1']?.botCleanupDone, true, 'the replay marks the Bot-level cleanup done')
  assert.equal(readJson(join(home, 'state.json')).switching['dm-1']?.botCleanupDone, true, 'the marker is persisted right after the cleanup')
  mkdirSync(join(home, 'btw', 'b1'), { recursive: true })
  writeFileSync(join(home, 'btw', 'b1', 'dm-2.json'), JSON.stringify([{ id: 'card-new', botId: 'b1', partId: 'dm-2', atSeq: 1, question: 'CANARY_BTW_NEW', answer: 'a', status: 'done', createdAt: 2, finishedAt: 3 }]))
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b1.json'), JSON.stringify([{ id: 'side-new', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'entry-new', question: 'CANARY_SIDE_NEW', answer: 'a', status: 'done' }] }]))
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'dm-2', lastAt: 2000, preview: 'CANARY_TAIL_NEW' }))
  for (let i = 0; i < 2; i += 1) await rt.heldBack()
  assert.ok(rt.state.switching['dm-1']?.attempts >= 2, 'heldBack kept retrying the archive')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-2.json')), true, 'new aside cards survive later retries')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true, 'new side chats survive later retries')
  assert.equal(readJson(join(home, 'chat-tails', 'b1.json')).preview, 'CANARY_TAIL_NEW', 'the new chat tail survives later retries')
  failArchive = false
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-1'], undefined)
  assert.ok(archived.includes('dm-1'))
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-2.json')), true, 'the recovered archive leaves new aside cards alone')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true, 'the recovered archive leaves new side chats alone')
  assert.equal(readJson(join(home, 'chat-tails', 'b1.json')).preview, 'CANARY_TAIL_NEW', 'the recovered archive leaves the new chat tail alone')
})

test('an orphanOnly downgrade of a cleared replay keeps the Bot cleanup marker', async (t) => {
  const h = openHost(t, {
    team: baseTeam({ switching: { 'dm-1': { botId: 'b1', archiveOnly: true, cleared: true, freshId: 'orphan-9', since: 1 } } }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
  })
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failOrphan = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failOrphan && id === 'orphan-9') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.heldBack()
  assert.ok(archived.includes('dm-1'), 'the cleared part itself is archived')
  const entry = rt.state.switching['dm-1']
  assert.equal(entry?.orphanOnly, true)
  assert.equal(entry?.cleared, true)
  assert.equal(entry?.botCleanupDone, true, 'the downgraded record keeps the one-shot cleanup marker')
  assert.equal(readJson(join(home, 'state.json')).switching['dm-1']?.botCleanupDone, true, 'the marker is saved with the downgraded record')
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b1.json'), JSON.stringify([{ id: 'side-new', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [] }]))
  failOrphan = false
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-1'], undefined)
  assert.ok(archived.includes('orphan-9'))
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true)
})

test('heldBack shares the Bot cleanup marker across sibling cleared parts so a crash cannot wipe the fresh chat twice', async (t) => {
  const team = baseTeam({
    switching: {
      'part-2': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 },
      'part-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 },
    },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['part-1', 'part-2']
  const h = openHost(t, {
    team,
    events: { 'part-1': dmEvents('p1', 100), 'part-2': dmEvents('p2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
  })
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let releasePart2
  const part2Gate = new Promise(resolve => { releasePart2 = resolve })
  let enteredPart2
  const part2Started = new Promise(resolve => { enteredPart2 = resolve })
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'part-2') {
      enteredPart2()
      await part2Gate
    }
    return origArchive(id, opts)
  }
  const pending = rt.heldBack()
  await part2Started
  assert.equal(rt.state.switching['part-1']?.botCleanupDone, true, 'the sibling cleared part learns the Bot sweep ran')
  assert.equal(readJson(join(home, 'state.json')).switching['part-1']?.botCleanupDone, true, 'the shared marker is persisted before the archive retry')
  mkdirSync(join(home, 'btw', 'b1'), { recursive: true })
  writeFileSync(join(home, 'btw', 'b1', 'fresh-2.json'), JSON.stringify([{ id: 'card-new', botId: 'b1', partId: 'fresh-2', atSeq: 1, question: 'CANARY_BTW_NEW', answer: 'a', status: 'done', createdAt: 2, finishedAt: 3 }]))
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b1.json'), JSON.stringify([{ id: 'side-new', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'entry-new', question: 'CANARY_SIDE_NEW', answer: 'a', status: 'done' }] }]))
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'fresh-2', lastAt: 2000, preview: 'CANARY_TAIL_NEW' }))
  releasePart2()
  await pending
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('part-2') && archived.includes('part-1'), 'both retired parts archive')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'fresh-2.json')), true, 'new aside cards survive the second part replay')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true, 'new side chats survive the second part replay')
  assert.equal(readJson(join(home, 'chat-tails', 'b1.json')).preview, 'CANARY_TAIL_NEW', 'the new chat tail survives the second part replay')
})

test('a clear calls the schedule finish callback even when the prior orphan fresh part stays pending', async (t) => {
  const h = openClearingHost(t, {
    team: baseTeam({ switching: { 'dm-1': { botId: 'b1', freshId: 'orphan-9', orphanOnly: true, stalled: true, since: 1 } } }),
  })
  const { rt } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'orphan-9') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const finished = []
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    await origMove?.call(rt, from, to, opts)
    return async () => { finished.push(from) }
  }
  const reply = await rt.clearBotHistory('b1')
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(rt.state.switching['dm-1']?.orphanOnly, true)
  assert.deepEqual(finished, ['dm-2', 'dm-1'], 'the schedule finish callback runs for the orphan pending part too')
})

test('heldBack calls the schedule finish callback before downgrading a cleared record to orphanOnly', async (t) => {
  const h = openHost(t, {
    team: baseTeam({ switching: { 'dm-1': { botId: 'b1', archiveOnly: true, cleared: true, freshId: 'orphan-9', since: 1 } } }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
  })
  const { rt } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'orphan-9') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const finished = []
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    await origMove?.call(rt, from, to, opts)
    return async () => { finished.push(from) }
  }
  await rt.heldBack()
  assert.equal(rt.state.switching['dm-1']?.orphanOnly, true)
  assert.deepEqual(finished, ['dm-1'], 'finishSchedules runs before the orphanOnly downgrade')
})

test('a legacy stalled cleared cleanup record is retried by the default heldBack pass', async (t) => {
  const team = baseTeam({
    switching: { 'dm-1': { botId: 'b1', archiveOnly: true, stalled: true, attempts: 5, since: Date.now() - 60_000 } },
  })
  team.bots.b1.retiredChatSessions = ['dm-1']
  const h = openClearingHost(t, { team })
  const { rt, archived } = h
  await rt.load()
  await rt.heldBack()
  assert.ok(archived.includes('dm-1'), 'the legacy stalled record is retried without an explicit retryStalled')
  assert.deepEqual(rt.state.switching, {})
})

const sideChat = (id, sessionId, question) => ({
  id, botId: 'b1', ...(sessionId !== undefined ? { sessionId } : {}),
  createdAt: 1, updatedAt: 2, entries: [{ id: `${id}-entry`, question, answer: 'a', status: 'done' }],
})
const btwCard = (id, partId, question) => ({
  id, botId: 'b1', partId, atSeq: 1, question, answer: 'a', status: 'done', createdAt: 1, finishedAt: 2,
})
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)) }

test('a crashed commit before the Bot sweep keeps fresh side chats, aside cards, and chat tails on replay', async (t) => {
  const team = baseTeam({
    switching: {
      'part-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 },
    },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['part-1']
  const h = openHost(t, {
    team,
    events: { 'part-1': dmEvents('p1', 100), 'fresh-2': dmEvents('f2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeJson(join(home, 'side', 'b1.json'), [
        sideChat('side-old', 'part-1', 'CANARY_SIDE_OLD'),
        sideChat('side-new', 'fresh-2', 'CANARY_SIDE_NEW'),
      ])
      writeJson(join(home, 'side', 'b2.json'), [sideChat('side-b2', 'dm-b2', 'CANARY_SIDE_B2')])
      writeJson(join(home, 'btw', 'b1', 'part-1.json'), [btwCard('card-old', 'part-1', 'CANARY_BTW_OLD')])
      writeJson(join(home, 'btw', 'b1', 'fresh-2.json'), [btwCard('card-new', 'fresh-2', 'CANARY_BTW_NEW')])
      writeJson(join(home, 'btw', 'b2', 'dm-b2.json'), [btwCard('card-b2', 'dm-b2', 'CANARY_BTW_B2')])
      writeJson(join(home, 'chat-tails', 'b1.json'), { session: 'fresh-2', lastAt: 2000, preview: 'CANARY_TAIL_NEW' })
      writeJson(join(home, 'chat-tails', 'b2.json'), { session: 'dm-b2', lastAt: 1000, preview: 'CANARY_TAIL_B2' })
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('part-1'))
  const side = JSON.parse(readFileSync(join(home, 'side', 'b1.json'), 'utf8'))
  assert.deepEqual(side.map(chat => chat.id), ['side-new'], 'the old side chat is removed and the fresh one stays')
  assert.equal(side[0].entries[0].question, 'CANARY_SIDE_NEW')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'part-1.json')), false, 'the old part cards are removed')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'fresh-2.json')), true, 'the fresh part cards stay')
  assert.equal(JSON.parse(readFileSync(join(home, 'btw', 'b1', 'fresh-2.json'), 'utf8'))[0].question, 'CANARY_BTW_NEW')
  assert.equal(JSON.parse(readFileSync(join(home, 'chat-tails', 'b1.json'), 'utf8')).preview, 'CANARY_TAIL_NEW', 'the fresh chat tail stays')
  assert.equal(existsSync(join(home, 'side', 'b2.json')), true)
  assert.equal(existsSync(join(home, 'btw', 'b2', 'dm-b2.json')), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'chat-tails', 'b2.json'), 'utf8')).preview, 'CANARY_TAIL_B2')
})

test('a failed cleanup marker save and a failed archive keep fresh artifacts on the restarted replay', async (t) => {
  const h = openClearingHost(t, { keep: true })
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  const failIds = new Set(['dm-1'])
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failIds.has(id)) throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const origSave = rt.save
  let failSaves = false
  rt.save = (opts) => {
    if (failSaves) return Promise.reject(new Error('lock lost'))
    if (opts?.stage && typeof opts.commit === 'function') {
      return origSave({
        ...opts,
        commit() {
          const out = opts.commit()
          failSaves = true
          return out
        },
      })
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  rt.save = origSave
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  assert.ok(archived.includes('dm-2'), 'the other old part archived')
  assert.ok(failSaves, 'every save after the commit failed, including the cleanup marker save')
  const disk = readJson(join(home, 'state.json'))
  assert.ok(disk.switching['dm-1'], 'the failed archive keeps the retired part on disk')
  assert.notEqual(disk.switching['dm-1'].botCleanupDone, true, 'the marker never reached disk')
  await h.dispose()
  h.ctx.workspaceRegistry.archiveSession = origArchive

  // The user has already started a fresh chat: its artifacts must survive the replay.
  writeJson(join(home, 'side', 'b1.json'), [
    sideChat('side-old', 'dm-1', 'CANARY_SIDE_OLD'),
    sideChat('side-new', freshId, 'CANARY_SIDE_NEW'),
  ])
  writeJson(join(home, 'btw', 'b1', 'dm-1.json'), [btwCard('card-old', 'dm-1', 'CANARY_BTW_OLD')])
  writeJson(join(home, 'btw', 'b1', `${freshId}.json`), [btwCard('card-new', freshId, 'CANARY_BTW_NEW')])
  writeJson(join(home, 'chat-tails', 'b1.json'), { session: freshId, lastAt: 2000, preview: 'CANARY_TAIL_NEW' })

  const second = openClearingHost(t, { home, agents: h.agents })
  const rt2 = second.rt
  await rt2.load()
  await rt2.heldBack()
  assert.deepEqual(rt2.state.switching, {}, 'the restarted replay finishes the archive')
  assert.equal(readJson(join(home, 'state.json')).switching['dm-1'], undefined)
  const side = JSON.parse(readFileSync(join(home, 'side', 'b1.json'), 'utf8'))
  assert.deepEqual(side.map(chat => chat.id), ['side-new'], 'the old side chat is removed, the fresh one stays')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'dm-1.json')), false, 'the old part cards are removed')
  assert.equal(existsSync(join(home, 'btw', 'b1', `${freshId}.json`)), true, 'the fresh part cards stay')
  assert.equal(JSON.parse(readFileSync(join(home, 'chat-tails', 'b1.json'), 'utf8')).preview, 'CANARY_TAIL_NEW', 'the fresh chat tail stays')
})

test('a legacy retiredChatSessions record replayed alone keeps fresh artifacts', async (t) => {
  const team = baseTeam({
    switching: {
      'part-1': { botId: 'b1', archiveOnly: true, since: 1 },
    },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['part-1']
  const h = openHost(t, {
    team,
    events: { 'part-1': dmEvents('p1', 100), 'fresh-2': dmEvents('f2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeJson(join(home, 'side', 'b1.json'), [
        sideChat('side-old', 'part-1', 'CANARY_SIDE_OLD'),
        sideChat('side-new', 'fresh-2', 'CANARY_SIDE_NEW'),
      ])
      writeJson(join(home, 'btw', 'b1', 'part-1.json'), [btwCard('card-old', 'part-1', 'CANARY_BTW_OLD')])
      writeJson(join(home, 'btw', 'b1', 'fresh-2.json'), [btwCard('card-new', 'fresh-2', 'CANARY_BTW_NEW')])
      writeJson(join(home, 'chat-tails', 'b1.json'), { session: 'fresh-2', lastAt: 2000, preview: 'CANARY_TAIL_NEW' })
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('part-1'))
  const side = JSON.parse(readFileSync(join(home, 'side', 'b1.json'), 'utf8'))
  assert.deepEqual(side.map(chat => chat.id), ['side-new'], 'the old side chat is removed, the fresh one stays')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'part-1.json')), false, 'the old part cards are removed')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'fresh-2.json')), true, 'the fresh part cards stay')
  assert.equal(JSON.parse(readFileSync(join(home, 'chat-tails', 'b1.json'), 'utf8')).preview, 'CANARY_TAIL_NEW', 'the fresh chat tail stays')
})

test('a previous cleared record marker does not skip the next clear replay sweep', async (t) => {
  const team = baseTeam({
    switching: {
      'old-1': { botId: 'b1', archiveOnly: true, cleared: true, botCleanupDone: true, since: 1 },
      'old-2': { botId: 'b1', archiveOnly: true, cleared: true, since: 2 },
    },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['old-1', 'old-2']
  const h = openHost(t, {
    team,
    events: { 'old-1': dmEvents('o1', 100), 'old-2': dmEvents('o2', 200), 'fresh-2': dmEvents('f2', 300), 'dm-b2': dmEvents('b2', 400) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeJson(join(home, 'side', 'b1.json'), [
        sideChat('side-old-1', 'old-1', 'CANARY_SIDE_OLD_1'),
        sideChat('side-old-2', 'old-2', 'CANARY_SIDE_OLD_2'),
        sideChat('side-new', 'fresh-2', 'CANARY_SIDE_NEW'),
      ])
      writeJson(join(home, 'btw', 'b1', 'old-1.json'), [btwCard('card-old-1', 'old-1', 'CANARY_BTW_OLD_1')])
      writeJson(join(home, 'btw', 'b1', 'old-2.json'), [btwCard('card-old-2', 'old-2', 'CANARY_BTW_OLD_2')])
      writeJson(join(home, 'btw', 'b1', 'fresh-2.json'), [btwCard('card-new', 'fresh-2', 'CANARY_BTW_NEW')])
      writeJson(join(home, 'chat-tails', 'b1.json'), { session: 'old-2', lastAt: 1000, preview: 'CANARY_TAIL_OLD' })
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'old-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.heldBack()
  assert.ok(archived.includes('old-2'), 'the newer cleared part archives')
  assert.ok(rt.state.switching['old-1'], 'the older failed record stays pending')
  const side = JSON.parse(readFileSync(join(home, 'side', 'b1.json'), 'utf8'))
  assert.deepEqual(side.map(chat => chat.id), ['side-new'], 'the old side chats of the newer clear are removed, the fresh one stays')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'old-1.json')), false)
  assert.equal(existsSync(join(home, 'btw', 'b1', 'old-2.json')), false, 'the newer clear old part cards are removed')
  assert.equal(existsSync(join(home, 'btw', 'b1', 'fresh-2.json')), true)
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'the old chat tail is removed')
})

test('scoped chat-tail cleanup leaves a concurrent fresh-session temp file alone', async (t) => {
  const h = openClearingHost(t)
  const { rt, home } = h
  await rt.load()
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'dm-2', lastAt: 1000, preview: 'CANARY_TAIL_OLD' }))
  const tmpPath = join(home, 'chat-tails', 'b1.json.4242.tmp')
  const origRetire = rt.retireForegroundNotes
  rt.retireForegroundNotes = (...args) => {
    if (!existsSync(tmpPath)) writeFileSync(tmpPath, '{"session":"fresh"}')
    return origRetire?.apply(rt, args)
  }
  await rt.clearBotHistory('b1')
  rt.retireForegroundNotes = origRetire
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'the old session tail is removed')
  assert.equal(existsSync(tmpPath), true, 'the concurrent writer temp file is not swept')
})

test('an inline cleanup failure leaves the retry marker unset so heldBack repeats the sweep', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openClearingHost(t, { beforeApply: seedArtifacts })
  const { rt, home } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failDM1 = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failDM1 && id === 'dm-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const tailDir = join(home, 'chat-tails')
  chmodSync(tailDir, 0o555)
  t.after(() => { try { chmodSync(tailDir, 0o755) } catch {} })
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  chmodSync(tailDir, 0o755)
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.cleanupPending, true, 'the incomplete sweep is reported in the result')
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), true, 'the tail removal failed')
  const disk = readJson(join(home, 'state.json'))
  assert.ok(disk.switching['dm-1'], 'the failed archive leaves its record')
  for (const record of Object.values(disk.switching)) {
    assert.notEqual(record?.botCleanupDone, true, 'the failed sweep does not write the done marker')
  }
  failDM1 = false
  await rt.heldBack()
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false, 'heldBack retries the failed sweep')
  assert.deepEqual(rt.state.switching, {})
})

test('a resolved-views cleanup failure reports cleanupPending', async (t) => {
  const h = openClearingHost(t, { beforeApply: seedArtifacts })
  const { rt, home } = h
  await rt.load()
  const origViews = rt.deleteResolvedViews
  rt.deleteResolvedViews = async () => { throw new Error('views backend down') }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  rt.deleteResolvedViews = origViews
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.cleanupPending, true, 'the failed resolved-view cleanup is reported')
  const disk = readJson(join(home, 'state.json'))
  for (const record of Object.values(disk.switching)) {
    assert.notEqual(record?.botCleanupDone, true, 'the failed sweep does not write the done marker')
  }
})

test('an aborted resolved-view delete reports cleanupPending', async (t) => {
  const h = openClearingHost(t, { beforeApply: seedArtifacts })
  const { rt } = h
  await rt.load()
  // readOnly flips to non-undefined between the function-level check and the
  // per-session op: the abort precheck rolls the delete back, and the rollback
  // must count as not-cleaned or the sweep reports a cleanup that never happened.
  const origDrv = rt.deleteResolvedViews
  const origReadOnly = rt.readOnly
  rt.deleteResolvedViews = async (...args) => {
    // readOnly: undefined at the function-level check, 'locked' from the
    // per-session op precheck onwards — the abort precheck must count.
    let roCalls = 0
    rt.readOnly = () => { roCalls += 1; return roCalls >= 2 ? 'locked' : undefined }
    try { return await origDrv.apply(rt, args) } finally { rt.readOnly = origReadOnly }
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  rt.readOnly = origReadOnly
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.cleanupPending, true, 'the aborted resolved-view cleanup is reported')
})

test('a published issue view keeps its result when a clear commits mid-publish', async (t) => {
  const team = baseTeam()
  team.views['dm-2'] = { id: 'v-9', callId: 'call-v9', view: { type: 'confirm', id: 'publish_ds_bot_issue' }, issueDraft: { title: 'Issue' } }
  const h = openClearingHost(t, { team })
  const { rt } = h
  await rt.load()
  const settled = []
  rt.resolveUserQuestionWait = entry => settled.push(entry)
  const publishResult = { url: 'https://example.com/issues/9' }
  let releasePublish
  const publishGate = new Promise(resolve => { releasePublish = resolve })
  let publishEntered
  const publishStarted = new Promise(resolve => { publishEntered = resolve })
  rt.settleIssueReport = async () => {
    publishEntered()
    await publishGate
    return publishResult
  }
  const answering = rt.answerView('dm-2', 'v-9', 'publish_ds_bot_issue', { confirmed: true }).then(() => undefined, error => error)
  await publishStarted
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  releasePublish()
  const answerError = await answering
  assert.equal(answerError?.code, 'bot/busy')
  // The publish already ran: the work learns the real outcome, not a dismissal
  // that would invite a duplicate publish.
  assert.deepEqual(settled.filter(entry => entry.cardId === 'v-9'), [{
    sessionId: 'dm-2',
    kind: 'view',
    cardId: 'v-9',
    callId: 'call-v9',
    status: 'resolved',
    resolution: { action: 'publish_ds_bot_issue', values: { confirmed: true }, issueReportResult: publishResult },
  }])
})

test('a failed resolved-view delete reports cleanupPending', async (t) => {
  const h = openClearingHost(t, { beforeApply: seedArtifacts })
  const { rt, home } = h
  await rt.load()
  // The resolved-views file for dm-2 is parked as a same-named directory: the
  // delete's unlink hits EISDIR no matter who runs it.
  const viewDir = join(home, 'resolved-views')
  mkdirSync(join(viewDir, resolvedViewsFile('dm-2')), { recursive: true })
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.cleanupPending, true, 'the failed resolved-view cleanup is reported')
  assert.equal(existsSync(join(viewDir, resolvedViewsFile('dm-2'))), true, 'the undeletable view path stays for the retry')
})

test('a heldBack replay whose scoped sweep fails retries before archiving', async (t) => {
  const team = baseTeam({
    switching: { 'part-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 } },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['part-1']
  const h = openHost(t, {
    team,
    events: { 'part-1': dmEvents('p1', 100), 'fresh-2': dmEvents('f2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      seedArtifacts(home)
      writeJson(join(home, 'side', 'b1.json'), [sideChat('side-old', 'part-1', 'CANARY_SIDE_OLD')])
    },
  })
  const { rt, home, archived } = h
  await rt.load()
  let failures = 1
  const origSide = rt.clearBotSideChats
  rt.clearBotSideChats = async (...args) => {
    if (failures > 0) {
      failures -= 1
      return false
    }
    return origSide(...args)
  }
  await rt.heldBack()
  assert.ok(rt.state.switching['part-1'], 'the record stays pending when the sweep failed')
  assert.equal(rt.state.switching['part-1'].botCleanupDone, undefined)
  assert.equal(archived.includes('part-1'), false, 'the part waits for the sweep')
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true)
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('part-1'))
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false, 'the retried sweep removes the old side chats')
})

test('a cleared record with late inbox input stays cleanup-only during heldBack', async (t) => {
  const team = baseTeam({
    switching: { 'old-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 } },
  })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['old-1']
  const h = openHost(t, {
    team,
    events: { 'old-1': dmEvents('o1', 100), 'fresh-2': dmEvents('f2', 200), 'dm-b2': dmEvents('b2', 300) },
  })
  const { rt, agents, archived } = h
  await rt.load()
  agents.get('old-1').inbox.nextStep.push({ id: 'late-1', source: { kind: 'im' }, content: [{ type: 'text', text: 'late arrival' }] })
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let fail = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (fail && id === 'old-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.heldBack()
  const entry = rt.state.switching['old-1']
  assert.ok(entry, 'the record stays pending after the failed archive')
  assert.equal(entry.archiveOnly, true, 'the cleared record is not promoted back into a normal forwarding source')
  assert.equal(entry.cleared, true)
  fail = false
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.ok(archived.includes('old-1'))
})

test('a segment-note delete failure is reported as pending cleanup and retried by heldBack', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openClearingHost(t, { beforeApply: seedArtifacts })
  const { rt, home } = h
  await rt.load()
  const notesDir = join(home, 'segment-notes')
  chmodSync(notesDir, 0o555)
  t.after(() => { try { chmodSync(notesDir, 0o755) } catch {} })
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  chmodSync(notesDir, 0o755)
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 300))
  assert.equal(reply.value.cleanupPending, true, 'the failed note removal is reported')
  assert.equal(existsSync(join(notesDir, 'dm-1.md')), true, 'the note file stayed on disk')
  assert.ok(Object.keys(rt.state.switching).length > 0, 'the cleared record stays for the retry')
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {}, 'heldBack finishes the retried clear')
  assert.equal(existsSync(join(notesDir, 'dm-1.md')), false, 'the old note is removed on retry')
  assert.equal(existsSync(join(notesDir, 'dm-2.md')), false, 'the old note is removed on retry')
  assert.equal(existsSync(join(notesDir, 'dm-b2.md')), true, 'another Bot keeps its note')
})

test('clearing chat history deletes the retired parts durable resolved views', async (t) => {
  const h = openClearingHost(t)
  const { rt, home } = h
  await rt.load()
  await rt.setResolvedViews('dm-1', { '@7:view-1': { view: { title: 'CANARY_RESOLVED_VIEW' } } })
  await rt.setResolvedViews('dm-2', { '@3:view-2': { view: { title: 'CANARY_RESOLVED_OLD' } } })
  await rt.setResolvedViews('dm-b2', { '@1:view-b2': { view: { title: 'CANARY_RESOLVED_B2' } } })
  const viewsDir = join(home, 'resolved-views')
  assert.equal(existsSync(join(viewsDir, 'dm-1.json')), true)
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true, JSON.stringify(reply))
  assert.equal(existsSync(join(viewsDir, 'dm-1.json')), false, 'the old part resolved views are deleted')
  assert.equal(existsSync(join(viewsDir, 'dm-2.json')), false, 'the retired current part resolved views are deleted')
  assert.equal(existsSync(join(viewsDir, 'dm-b2.json')), true, 'another Bot keeps its resolved views')
  const query = await rt.channelCall('resolved-views', { sessionId: 'dm-1', keys: ['@7:view-1'] })
  assert.equal(query.ok, true, JSON.stringify(query).slice(0, 300))
  assert.equal(query.value?.entries?.['@7:view-1'], undefined, 'a retired session no longer returns the pre-clear view')
})

test('heldBack deletes the resolved views of a cleared part replayed after a crash', async (t) => {
  const team = baseTeam({ switching: { 'old-1': { botId: 'b1', archiveOnly: true, cleared: true, since: 1 } } })
  team.bots.b1.sessionId = 'fresh-2'
  team.bots.b1.segments = []
  team.bots.b1.retiredChatSessions = ['old-1']
  const h = openHost(t, {
    team,
    events: { 'old-1': dmEvents('o1', 100), 'fresh-2': dmEvents('f2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: (home) => {
      writeJson(join(home, 'resolved-views', 'old-1.json'), { '@7:view-1': { view: { title: 'CANARY_REPLAY_VIEW' } } })
    },
  })
  const { rt, home } = h
  await rt.load()
  assert.equal(existsSync(join(home, 'resolved-views', 'old-1.json')), true)
  await rt.heldBack()
  assert.deepEqual(rt.state.switching, {})
  assert.equal(existsSync(join(home, 'resolved-views', 'old-1.json')), false, 'the replayed clear deletes the old resolved views')
})
