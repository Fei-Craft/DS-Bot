import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { CANARY, CANARY_TOOL, baseTeam, dmEvents, openHost, readJson, seedArtifacts } from './clear-bot-history-helpers.js'

function openClearingHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
    ...options,
  })
}

const noise = warnings => warnings.filter(line => !/needs the team tools|working folder/.test(line))
const priorSwitching = { 'dm-1': { botId: 'b1', archiveOnly: true, since: 1, attempts: 1 } }

async function failureOf(rt, botId, options) {
  try {
    await rt.clearBotHistory(botId, options)
    return undefined
  } catch (error) {
    return error
  }
}

test('bad targets and busy turns are refused before anything is created', async (t) => {
  const h = openClearingHost(t)
  const { rt, agents, created, archived } = h
  await rt.load()
  const baselineArchived = [...archived]
  const expectRefusal = async (botId, code, pattern, options) => {
    const error = await failureOf(rt, botId, options)
    assert.ok(error, `${String(botId)} should be refused`)
    assert.equal(error.code, code)
    assert.match(error.message, pattern)
  }
  await expectRefusal('nope', 'bot/not-found', /^Unknown Bot$/)
  await expectRefusal('  ', 'bot/not-found', /^Unknown Bot$/)
  await expectRefusal(42, 'bot/not-found', /^Unknown Bot$/)
  await expectRefusal(undefined, 'bot/not-found', /^Unknown Bot$/)

  agents.get('dm-2').status = 'running'
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  agents.get('dm-2').status = 'idle'

  agents.get('dm-2').inbox.nextStep.push({ id: 'm1' })
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  agents.get('dm-2').inbox.nextStep.length = 0
  agents.get('dm-2').inbox.nextTurn.push({ id: 'm2' })
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  agents.get('dm-2').inbox.nextTurn.length = 0

  rt.live.set('dm-2', { turn: 1 })
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  rt.live.delete('dm-2')

  rt.runningJobs = () => [{ id: 'job-1' }]
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.runningJobs
  rt.hasSubagents = () => true
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.hasSubagents
  rt.hasDispatchedSessions = () => true
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.hasDispatchedSessions
  rt.waitsForApproval = () => true
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.waitsForApproval

  rt.state.switching['dm-2'] = { botId: 'b1' }
  await expectRefusal('b1', 'bot/busy', /This conversation is already moving to a new part/)
  delete rt.state.switching['dm-2']
  rt.state.switching['dm-2'] = { botId: 'b1', roomId: 'r1' }
  const otherRoomSwitch = await failureOf(rt, 'b1')
  assert.equal(otherRoomSwitch, undefined, 'a group part switch does not block the private chat')
  delete rt.state.switching['dm-2']

  rt.isCheckingContext = () => true
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.isCheckingContext
  rt.isCompactingPart = () => true
  await expectRefusal('b1', 'bot/busy', /Wait for the current turn to finish/)
  delete rt.isCompactingPart

  const origResolve = h.ctx.sessionController.resolveAgent
  h.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2') throw Object.assign(new Error('the session file is gone'), { code: 'session/not-found' })
    return origResolve(id)
  }
  const missingTurn = await failureOf(rt, 'b1')
  assert.equal(missingTurn, undefined, 'a missing current Session is still cleared')
  h.ctx.sessionController.resolveAgent = origResolve

  const createdBeforeRefusals = created.length
  const originalReadOnly = rt.readOnly
  rt.readOnly = () => 'The team is open elsewhere'
  const readOnly = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(readOnly.ok, false)
  assert.equal(readOnly.error.code, 'bot/read-only')
  assert.equal(readOnly.error.message, 'The team is open elsewhere')
  rt.readOnly = originalReadOnly

  const badChannel = await rt.channelCall('clear-bot-history', { botId: 17 })
  assert.equal(badChannel.ok, false)
  assert.equal(badChannel.error.code, 'bot/invalid')
  assert.match(badChannel.error.message, /Unknown Bot/)

  const unknownChannel = await rt.channelCall('clear-bot-history', { botId: 'nope' })
  assert.equal(unknownChannel.ok, false)
  assert.equal(unknownChannel.error.code, 'bot/not-found')
  assert.equal(created.length, createdBeforeRefusals, 'refused calls create nothing')
  assert.equal(created.length, 2, 'only the two clears that went through created a fresh Session')
  assert.equal(archived.includes(created.at(-1).sessionId), false, 'the newest fresh Session is the live chat')
  assert.equal(rt.chatOf('b1'), created.at(-1).sessionId)
  assert.deepEqual(baselineArchived, [])
  assert.deepEqual(archived, ['dm-2', 'dm-1', created[0].sessionId])
})

test('a second clear of the same Bot is refused while the first is still running', async (t) => {
  const h = openClearingHost(t)
  const { rt, created } = h
  await rt.load()
  const origCreate = h.ctx.sessionController.create
  let release
  const gate = new Promise(resolve => { release = resolve })
  let first = true
  h.ctx.sessionController.create = async (request) => {
    if (first) {
      first = false
      await gate
    }
    return origCreate(request)
  }
  const running = rt.channelCall('clear-bot-history', { botId: 'b1' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const second = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'bot/busy')
  assert.match(second.error.message, /This chat is already being cleared/)
  const other = await rt.channelCall('clear-bot-history', { botId: 'b2' })
  assert.equal(other.ok, true, JSON.stringify(other))
  release()
  const done = await running
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(created.filter(entry => entry.sessionId).length, 2)
  const again = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(again.ok, true, JSON.stringify(again))
})

test('a failed state save rolls everything back, archives the unused fresh session, and can be retried', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, archived, created, warnings } = h
  await rt.load()
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN Keep me' })).ok, true)
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length > 0)
  const before = JSON.parse(JSON.stringify({
    bot: rt.state.bots.b1,
    switching: rt.state.switching,
    questions: rt.state.questions,
    views: rt.state.views,
    resolvedViews: rt.state.resolvedViews,
    closedCards: rt.state.closedCards,
    closedCardSeqs: rt.state.closedCardSeqs,
    exchangeTurns: rt.state.exchangeTurns,
  }))
  const diskBefore = readJson(join(home, 'state.json'))
  const origSave = rt.save
  let failOnce = true
  rt.save = (opts) => {
    if (opts?.stage && failOnce) {
      failOnce = false
      return origSave({ ...opts, stage() { const undo = opts.stage(); undo(); throw new Error('disk full') } })
    }
    return origSave(opts)
  }
  const cards = []
  rt.resolveUserQuestionWait = (entry) => cards.push(entry)
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/refused')
  assert.equal(reply.error.message, 'disk full')
  assert.deepEqual(archived, [created[0].sessionId], 'the unused fresh Session is archived')
  assert.equal(created.length, 1)
  assert.deepEqual(cards, [], 'pending cards are not resolved when the save failed')

  const after = {
    bot: rt.state.bots.b1,
    switching: rt.state.switching,
    questions: rt.state.questions,
    views: rt.state.views,
    resolvedViews: rt.state.resolvedViews,
    closedCards: rt.state.closedCards,
    closedCardSeqs: rt.state.closedCardSeqs,
    exchangeTurns: rt.state.exchangeTurns,
  }
  assert.equal(after.bot.sessionId, before.bot.sessionId)
  assert.deepEqual(after.bot.segments, before.bot.segments)
  assert.deepEqual(after.bot.retiredChatSessions, before.bot.retiredChatSessions)
  assert.equal(after.bot.retiredChatSessions, undefined)
  assert.equal(after.bot.cacheAffinitySessionId, before.bot.cacheAffinitySessionId)
  assert.equal(after.bot.cacheAffinityId, before.bot.cacheAffinityId)
  assert.equal(after.bot.foregroundNoteGeneration, before.bot.foregroundNoteGeneration)
  assert.deepEqual(after.bot.agentPresetDefaultPending, before.bot.agentPresetDefaultPending)
  assert.deepEqual(after.bot.failures, before.bot.failures)
  assert.deepEqual(after.bot.blocked, before.bot.blocked)
  assert.equal(after.bot.sessionMissing, before.bot.sessionMissing)
  assert.deepEqual(after.bot.tasks, before.bot.tasks)
  assert.deepEqual(after.bot.schedules, before.bot.schedules)
  assert.deepEqual(after.switching, before.switching)
  assert.deepEqual(after.questions, before.questions)
  assert.deepEqual(after.views, before.views)
  assert.deepEqual(after.resolvedViews, before.resolvedViews)
  assert.deepEqual(after.closedCards, before.closedCards)
  assert.deepEqual(after.closedCardSeqs, before.closedCardSeqs)
  assert.deepEqual(after.exchangeTurns, before.exchangeTurns)
  const diskAfter = readJson(join(home, 'state.json'))
  assert.equal(diskAfter.bots.b1.sessionId, diskBefore.bots.b1.sessionId, 'the file on disk keeps the old chat pointer')
  assert.equal(diskAfter.bots.b1.retiredChatSessions, undefined)
  assert.deepEqual(diskAfter.bots.b1.segments.map(segment => segment.sessionId), ['dm-1'])
  assert.deepEqual(diskAfter.switching, diskBefore.switching)
  assert.deepEqual(diskAfter.questions, diskBefore.questions)
  assert.deepEqual(diskAfter.views, diskBefore.views)
  assert.deepEqual(diskAfter.exchangeTurns, diskBefore.exchangeTurns)
  assert.deepEqual(diskAfter.bots.b1.tasks, diskBefore.bots.b1.tasks)

  assert.equal(existsSync(join(home, 'btw', 'b1')), true)
  assert.equal(existsSync(join(home, 'side', 'b1.json')), true)
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), true)
  assert.equal(existsSync(join(home, 'segment-notes', 'dm-1.md')), true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), true)
  assert.equal(existsSync(join(home, 'memory', 'archive')), false)
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length > 0)
  assert.ok((await rt.searchToolsOwnChat('b1', { query: CANARY_TOOL })).lines.length > 0)
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  assert.ok(db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('dm-1').n > 0)
  db.close()
  assert.deepEqual(noise(warnings), ['ds-bot: state write failed: disk full'])

  const retry = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.notEqual(retry.value.sessionId, created[0].sessionId)
  assert.equal(rt.chatOf('b1'), retry.value.sessionId)
  assert.equal(existsSync(join(home, 'btw', 'b1')), false)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  assert.deepEqual((await rt.searchOwnChat('b1', CANARY)).lines, [])
  assert.deepEqual(noise(warnings), ['ds-bot: state write failed: disk full'])
})

test('a change to the chat during creation archives the fresh session and leaves the chat as it was', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created } = h
  await rt.load()
  const origCreate = h.ctx.sessionController.create
  h.ctx.sessionController.create = async (request) => {
    const out = await origCreate(request)
    rt.state.bots.b1.sessionId = 'dm-1'
    return out
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/stale')
  assert.match(reply.error.message, /This chat changed while it was being cleared/)
  assert.deepEqual(archived, [created[0].sessionId])
  assert.equal(rt.state.bots.b1.sessionId, 'dm-1')
  assert.equal(rt.state.bots.b1.retiredChatSessions, undefined)
  assert.equal(existsSync(join(h.home, 'btw', 'b1')), true)
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length > 0)
})

test('a changed chat noticed at commit time archives the fresh session and keeps the external change', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created } = h
  await rt.load()
  const origSave = rt.save
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.beforeCommit === 'function') {
      return origSave({
        ...opts,
        beforeCommit() {
          rt.state.bots.b1.sessionId = 'dm-3'
          return opts.beforeCommit()
        },
      })
    }
    return origSave(opts)
  }
  const changed = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(changed.ok, false)
  assert.equal(changed.error.code, 'bot/stale')
  assert.match(changed.error.message, /This chat changed while it was being cleared/)
  assert.deepEqual(archived, [created[0].sessionId])
  assert.equal(rt.state.bots.b1.sessionId, 'dm-3')
  assert.equal(rt.state.bots.b1.retiredChatSessions, undefined)
  assert.deepEqual(rt.state.bots.b1.segments.map(segment => segment.sessionId), ['dm-1'])
  assert.deepEqual(rt.state.switching, priorSwitching)
  assert.equal(existsSync(join(h.home, 'btw', 'b1')), true)
  assert.equal(existsSync(join(h.home, 'side', 'b1.json')), true)
  assert.equal(existsSync(join(h.home, 'chat-tails', 'b1.json')), true)
  assert.equal(existsSync(join(h.home, 'segment-notes', 'dm-1.md')), true)
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length > 0)
  assert.equal(rt.state.questions['dm-2'].id, 'q-2')
})

test('a host that turns read-only at commit time keeps the fresh part live and leaves the chat as it was', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created, warnings } = h
  await rt.load()
  const origSave = rt.save
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.commit === 'function') {
      return origSave({
        ...opts,
        commit() {
          rt.readOnly = () => 'Another window took over'
          return opts.commit()
        },
      })
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/stale')
  assert.equal(archived.includes(created[0].sessionId), false, 'no compensating save is attempted while read-only, so the fresh part stays live')
  assert.equal(rt.state.bots.b1.sessionId, 'dm-2')
  assert.deepEqual(rt.state.bots.b1.segments.map(segment => segment.sessionId), ['dm-1'])
  assert.equal(rt.state.bots.b1.retiredChatSessions, undefined)
  assert.deepEqual(rt.state.switching, priorSwitching)
  assert.equal(existsSync(join(h.home, 'btw', 'b1')), true)
  assert.equal(existsSync(join(h.home, 'side', 'b1.json')), true)
  assert.equal(existsSync(join(h.home, 'chat-tails', 'b1.json')), true)
  assert.equal(existsSync(join(h.home, 'segment-notes', 'dm-1.md')), true)
  const disk = readJson(join(h.home, 'state.json'))
  assert.equal(disk.bots.b1.sessionId, created[0].sessionId, 'the staged snapshot was published before the commit went stale')
  assert.ok(warnings.some(line => line.includes('stale clear of Chief happened while read-only')))
})

test('a compensating save that still fails keeps the fresh part live instead of archiving it', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created, warnings } = h
  await rt.load()
  const origSave = rt.save
  let transactionalDone = false
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.commit === 'function') {
      transactionalDone = true
      return origSave({
        ...opts,
        commit() {
          rt.state.bots.b1.permission = 'never'
          return opts.commit()
        },
      })
    }
    if (transactionalDone) return Promise.reject(Object.assign(new Error('lock lost again'), { code: 'ELOCKLOST' }))
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/stale')
  assert.equal(archived.includes(created[0].sessionId), false, 'the fresh part stays unarchived while disk still points at it')
  assert.equal(rt.state.bots.b1.sessionId, 'dm-2', 'memory keeps the old chat')
  assert.ok(warnings.some(line => line.includes('could not re-sync state')), warnings.join('\n'))
  const disk = readJson(join(h.home, 'state.json'))
  assert.equal(disk.bots.b1.sessionId, created[0].sessionId, 'the failed re-sync leaves the published snapshot on disk')
})

test('a cleanup failure keeps the old part pending and heldBack finishes its archive', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, archived, warnings } = h
  await rt.load()
  const moves = []
  const origMove = rt.moveSchedules
  let failMove = true
  rt.moveSchedules = async (from, to, opts) => {
    moves.push({ from, to, hasResolveTarget: typeof opts?.resolveTarget === 'function', targetNow: opts?.resolveTarget?.() })
    if (failMove) throw new Error('schedule db locked')
    return origMove(from, to, opts)
  }
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failArchive = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failArchive && id === 'dm-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  assert.deepEqual(moves, [
    { from: 'dm-2', to: freshId, hasResolveTarget: true, targetNow: freshId },
    { from: 'dm-1', to: freshId, hasResolveTarget: true, targetNow: freshId },
  ])
  assert.deepEqual(archived, [])
  assert.equal(rt.chatOf('b1'), freshId)
  assert.deepEqual((await rt.searchOwnChat('b1', CANARY)).lines, [], 'search stops finding the cleared history immediately')
  for (const sid of ['dm-2', 'dm-1']) {
    const owner = rt.state.switching[sid]
    assert.equal(owner.botId, 'b1')
    assert.equal(owner.archiveOnly, true)
    assert.equal(owner.attempts, 1)
    assert.equal(owner.stalled, undefined)
    assert.equal(typeof owner.since, 'number')
  }
  const disk = readJson(join(home, 'state.json'))
  assert.deepEqual(Object.keys(disk.switching).sort(), ['dm-1', 'dm-2'], 'the pending cleanup is saved for restart recovery')
  for (const sid of ['dm-1', 'dm-2']) {
    assert.equal(disk.switching[sid].botId, 'b1')
    assert.equal(disk.switching[sid].archiveOnly, true)
    assert.equal(typeof disk.switching[sid].since, 'number')
  }
  assert.equal(disk.bots.b1.sessionId, freshId)
  assert.deepEqual(noise(warnings), [
    'ds-bot: schedules of cleared part dm-2 not moved yet: schedule db locked',
    'ds-bot: schedules of cleared part dm-1 not moved yet: schedule db locked',
  ])

  failMove = false
  failArchive = false
  const held = await rt.heldBack()
  assert.ok(held)
  assert.deepEqual(rt.state.switching, {})
  assert.deepEqual([...archived].sort(), ['dm-1', 'dm-2'])
  assert.deepEqual(moves.slice(2), [
    { from: 'dm-1', to: freshId, hasResolveTarget: true, targetNow: freshId },
    { from: 'dm-2', to: freshId, hasResolveTarget: true, targetNow: freshId },
  ])
  const saved = readJson(join(home, 'state.json'))
  assert.deepEqual(saved.switching, {})
  assert.equal(saved.bots.b1.sessionId, freshId)
  assert.deepEqual(saved.bots.b1.retiredChatSessions, ['dm-2', 'dm-1'])
  assert.deepEqual(noise(warnings), [
    'ds-bot: schedules of cleared part dm-2 not moved yet: schedule db locked',
    'ds-bot: schedules of cleared part dm-1 not moved yet: schedule db locked',
  ])
})

test('a schedule move that succeeds lets the archive proceed, while an archive failure stays retryable', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, warnings } = h
  await rt.load()
  const moved = []
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    moved.push([from, to, opts?.resolveTarget?.()])
    return origMove(from, to, opts)
  }
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failFirst = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failFirst && id === 'dm-1') {
      failFirst = false
      throw new Error('archive backend down')
    }
    return origArchive(id, opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  assert.deepEqual(moved, [['dm-2', freshId, freshId], ['dm-1', freshId, freshId]])
  assert.deepEqual(archived, ['dm-2'])
  assert.deepEqual(Object.keys(rt.state.switching), ['dm-1'])
  assert.equal(rt.state.switching['dm-1'].attempts, 1)
  assert.deepEqual(noise(warnings), ['ds-bot: cleared chat part dm-1 not archived yet: archive backend down'])

  const held = await rt.heldBack()
  assert.ok(held)
  assert.deepEqual(rt.state.switching, {})
  assert.deepEqual([...archived].sort(), ['dm-1', 'dm-2'])
  assert.equal(rt.state.bots.b1.sessionId, freshId)
})

test('a part the backend no longer knows is treated as archived, and a missing Session never blocks clearing', async (t) => {
  const h = openClearingHost(t)
  const { rt, agents, archived, warnings } = h
  await rt.load()
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'dm-1') throw Object.assign(new Error('unknown session'), { name: 'WorkspaceUnknownSessionError' })
    return origArchive(id, opts)
  }
  agents.delete('dm-2')
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.deepEqual(archived, ['dm-2'])
  assert.deepEqual(rt.state.switching, {})
  assert.deepEqual(rt.state.bots.b1.retiredChatSessions, ['dm-2', 'dm-1'])
  assert.deepEqual(noise(warnings), [])
})

test('clearing a Bot that never started a conversation leaves other Bots untouched', async (t) => {
  const team = baseTeam()
  team.bots.b1.segments = []
  team.bots.b1.sessionId = 'dm-2'
  delete team.bots.b1.tasks
  delete team.bots.b1.failures
  delete team.bots.b1.blocked
  delete team.bots.b1.sessionMissing
  delete team.bots.b1.cacheAffinitySessionId
  delete team.bots.b1.cacheAffinityId
  delete team.bots.b1.foregroundNoteGeneration
  delete team.bots.b1.agentPresetDefaultPending
  team.questions = {}
  team.views = {}
  team.exchangeTurns = {}
  team.closedCards = {}
  team.closedCardSeqs = {}
  team.resolvedViews = {}
  team.switching = {}
  const h = openClearingHost(t, { team })
  const { rt, archived } = h
  await rt.load()
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.clearedParts, 1)
  assert.deepEqual(archived, ['dm-2'])
  assert.deepEqual(rt.state.bots.b1.retiredChatSessions, ['dm-2'])
  assert.deepEqual(rt.state.bots.b1.segments, [])
  assert.equal(rt.state.bots.b1.failures, undefined)
  assert.equal(rt.state.bots.b1.blocked, undefined)
  assert.equal(rt.state.bots.b1.sessionMissing, undefined)
  assert.equal(rt.state.bots.b1.agentPresetDefaultPending, undefined)
  assert.equal(rt.state.bots.b2.sessionId, 'dm-b2')
  assert.equal(rt.state.bots.b2.failures['dm-b2'].code, 'KEEP')
  assert.deepEqual(rt.state.bots.b2.schedules, [{ id: 'sch-b2', text: 'keep' }])
  const saved = JSON.parse(readFileSync(join(h.home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.bots.b1.retiredChatSessions, ['dm-2'])
  assert.equal(saved.bots.b2.sessionId, 'dm-b2')
})

test('a schedule service that is still attaching does not burn the archive retry budget', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived } = h
  await rt.load()
  const calls = []
  let finishCalled = false
  const origMove = rt.moveSchedules
  rt.moveSchedules = (fromId, toId, opts = {}) => {
    calls.push([fromId, toId, opts])
    if (fromId === 'dm-2') {
      return Promise.reject(Object.assign(new Error('schedule service is still attaching'), { code: 'schedule/pending' }))
    }
    return Promise.resolve(() => { finishCalled = true })
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const pending = rt.state.switching['dm-2']
  assert.ok(pending, 'the not-yet-archived part keeps its retry record')
  assert.equal(pending.archiveOnly, true)
  assert.equal(pending.attempts, undefined, 'waiting for the schedule service consumes no retry attempts')
  assert.equal(pending.stalled, undefined)
  assert.equal(archived.includes('dm-2'), false)
  assert.ok(calls.find(([fromId]) => fromId === 'dm-2')?.[2].stopActivity === true, 'the clear moves schedules with stopActivity')
  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.equal(finishCalled, true, 'the schedule finalize callback runs after the archive')
  assert.equal(archived.includes('dm-2'), true, 'the held-back retry archives the part once schedules attach')
  assert.equal(rt.state.switching['dm-2'], undefined)
})

test('a manual new part cannot start while the chat is being cleared', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx } = h
  await rt.load()
  let releaseCreate
  const gate = new Promise(resolve => { releaseCreate = resolve })
  const original = ctx.sessionController.create.bind(ctx.sessionController)
  ctx.sessionController.create = async request => {
    await gate
    return original(request)
  }
  const clearing = rt.channelCall('clear-bot-history', { botId: 'b1' })
  const untilMarked = async () => {
    for (let i = 0; i < 250 && rt.isClearingSession('dm-2') !== true; i++) await new Promise(resolve => setTimeout(resolve, 20))
    return rt.isClearingSession('dm-2') === true
  }
  assert.equal(await untilMarked(), true)
  await assert.rejects(rt.recoverNewPart('b1', 'dm-2', { manual: true }), /Could not start a new part right now/)
  releaseCreate()
  const reply = await clearing
  assert.equal(reply.ok, true, JSON.stringify(reply))
})

test('a permission change during the clear aborts it instead of publishing a stale preset', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created } = h
  await rt.load()
  const origSave = rt.save
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.commit === 'function') {
      return origSave({
        ...opts,
        commit() {
          rt.state.bots.b1.permission = 'read-only'
          return opts.commit()
        },
      })
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, 'bot/stale')
  assert.deepEqual(archived, [created[0].sessionId], 'the unused fresh part was recycled')
  assert.equal(rt.state.bots.b1.sessionId, 'dm-2')
  assert.equal(rt.state.bots.b1.permission, 'read-only', 'the concurrent permission edit survives')
  assert.equal(rt.state.bots.b1.retiredChatSessions, undefined)
})

test('a lost session with open delegated waits is refused instead of silently cleared', async (t) => {
  const h = openClearingHost(t)
  const { rt, warnings } = h
  await rt.load()
  const origResolve = rt.resolveAgent
  rt.resolveAgent = async (sessionId, ...rest) => {
    if (sessionId === 'dm-2') throw Object.assign(new Error('session dm-2 not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    return origResolve(sessionId, ...rest)
  }
  const waits = [{ waitId: 'w-1', workId: 'work-1', required: true, kind: 'call' }]
  rt.existingCoordDb = () => ({
    isClosed: () => false,
    getWorkBySessionId: () => ({ workId: 'work-1', status: 'waiting' }),
    getForegroundWork: () => undefined,
    listWaits: ({ status }) => (status === 'open' ? waits : []),
    listInbox: () => [],
  })
  const error = await rt.clearBotHistory('b1').then(() => null, e => e)
  assert.ok(error, 'the clear is refused')
  assert.equal(error.code, 'bot/busy')
  assert.match(error.message, /current turn/)
  rt.existingCoordDb = () => ({
    isClosed: () => false,
    getWorkBySessionId: () => undefined,
    getForegroundWork: () => undefined,
    listWaits: () => [],
    listInbox: () => [],
  })
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true, 'with no open waits a lost session can still be cleared')
  assert.equal(rt.state.bots.b1.retiredChatSessions.includes('dm-2'), true)
  assert.equal(warnings.some(line => line.includes('findUserQuestionWaitsByCard')), false, 'the card wait lookup tolerates a coordination db without the card query')
  assert.equal(warnings.some(line => line.includes('card closed listener failed')), false)
})

test('a turn that starts while the clear save is queued aborts it before commit', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created, agents } = h
  await rt.load()
  const origSave = rt.save
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.beforeCommit === 'function') {
      agents.get('dm-2').status = 'running'
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, false, JSON.stringify(reply))
  assert.equal(reply.error.code, 'bot/stale')
  assert.deepEqual(archived, [created[0].sessionId], 'the unused fresh part is recycled')
  assert.equal(rt.chatOf('b1'), 'dm-2', 'the old chat stays in place')
  assert.equal(rt.state.bots.b1.retiredChatSessions, undefined)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, undefined)
})

test('compaction that starts while the clear save is queued aborts it before commit', async (t) => {
  const h = openClearingHost(t)
  const { rt, archived, created } = h
  await rt.load()
  const origSave = rt.save
  let flipped = false
  const origIsCompacting = rt.isCompactingPart
  rt.save = (opts) => {
    if (opts?.stage && typeof opts.beforeCommit === 'function' && !flipped) {
      flipped = true
      rt.isCompactingPart = id => id === 'dm-2' || origIsCompacting(id)
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  rt.isCompactingPart = origIsCompacting
  assert.equal(reply.ok, false, JSON.stringify(reply))
  assert.equal(reply.error.code, 'bot/stale')
  assert.deepEqual(archived, [created[0].sessionId])
  assert.equal(rt.chatOf('b1'), 'dm-2')
})

const priorOrphanSwitching = { 'dm-1': { botId: 'b1', archiveOnly: true, since: 1, attempts: 1, freshId: 'orphan-1' } }

test('a failed schedule move keeps the prior orphan freshId on the clear record until heldBack retires it', async (t) => {
  const h = openClearingHost(t, { team: baseTeam({ switching: priorOrphanSwitching }) })
  const { rt, home, archived } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    if (from === 'dm-1') throw new Error('schedule db locked')
    return origMove(from, to, opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const entry = rt.state.switching['dm-1']
  assert.equal(entry?.archiveOnly, true)
  assert.equal(entry?.freshId, 'orphan-1', 'the prior orphan freshId survives the overwrite')
  const disk = readJson(join(home, 'state.json'))
  assert.equal(disk.switching['dm-1']?.freshId, 'orphan-1', 'the persisted record keeps the orphan freshId')
  assert.equal(disk.switching['dm-1']?.archiveOnly, true)
  assert.equal(archived.includes('orphan-1'), false)

  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.ok(archived.includes('dm-1'), 'heldBack archives the cleared part')
  assert.ok(archived.includes('orphan-1'), 'heldBack retires the orphan fresh part too')
  assert.deepEqual(rt.state.switching, {})
})

test('a schedule service still attaching keeps the prior orphan freshId and heldBack retires it later', async (t) => {
  const h = openClearingHost(t, { team: baseTeam({ switching: priorOrphanSwitching }) })
  const { rt, archived } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = (from, to, opts) => {
    if (from === 'dm-1') return Promise.reject(Object.assign(new Error('schedule service is still attaching'), { code: 'schedule/pending' }))
    return origMove(from, to, opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const pending = rt.state.switching['dm-1']
  assert.equal(pending?.archiveOnly, true)
  assert.equal(pending?.freshId, 'orphan-1')
  assert.equal(pending?.attempts, undefined, 'waiting for the schedule service consumes no retry attempts')
  assert.equal(archived.includes('dm-1'), false)
  assert.equal(archived.includes('orphan-1'), false)

  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.ok(archived.includes('dm-1'))
  assert.ok(archived.includes('orphan-1'))
  assert.deepEqual(rt.state.switching, {})
})

test('an orphan fresh part that still fails to archive waits as orphanOnly on the cleared part record', async (t) => {
  const h = openClearingHost(t, { team: baseTeam({ switching: priorOrphanSwitching }) })
  const { rt, archived } = h
  await rt.load()
  const origMove = rt.moveSchedules
  rt.moveSchedules = async (from, to, opts) => {
    if (from === 'dm-1') throw new Error('schedule db locked')
    return origMove(from, to, opts)
  }
  const origArchive = h.ctx.workspaceRegistry.archiveSession
  let failOrphan = true
  h.ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (failOrphan && id === 'orphan-1') throw new Error('archive backend down')
    return origArchive(id, opts)
  }
  await rt.channelCall('clear-bot-history', { botId: 'b1' })
  rt.moveSchedules = origMove
  await rt.heldBack()
  assert.ok(archived.includes('dm-1'), 'the cleared part itself is archived')
  assert.equal(archived.includes('orphan-1'), false)
  const entry = rt.state.switching['dm-1']
  assert.equal(entry?.orphanOnly, true)
  assert.equal(entry?.archiveOnly, undefined, 'only the orphan remains to archive')
  assert.equal(entry?.botCleanupDone, true, 'the one-shot Bot cleanup marker survives the orphanOnly downgrade')
  assert.equal(entry?.freshId, 'orphan-1')

  failOrphan = false
  await rt.heldBack()
  assert.ok(archived.includes('orphan-1'), 'heldBack retries the orphan fresh part')
  assert.deepEqual(rt.state.switching, {})
})

test('a prior freshId that became the new chat is never archived by the clear cleanup', async (t) => {
  const h = openClearingHost(t, {
    team: baseTeam({ switching: priorOrphanSwitching }),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'orphan-1': [] },
  })
  const { rt, archived } = h
  await rt.load()
  const origCreate = h.ctx.sessionController.create
  h.ctx.sessionController.create = async (request) => {
    const made = await origCreate(request)
    return { ...made, sessionId: 'orphan-1' }
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.sessionId, 'orphan-1')
  assert.equal(rt.chatOf('b1'), 'orphan-1')
  assert.ok(archived.includes('dm-1'), 'the old part is still archived')
  assert.equal(archived.includes('orphan-1'), false, 'the live new chat is held by the team and must not be archived')
  assert.deepEqual(rt.state.switching, {}, 'the merged record is cleaned')
})
