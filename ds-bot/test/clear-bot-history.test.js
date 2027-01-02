import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { CANARY, CANARY_TOOL, baseTeam, dmEvents, openHost, readJson, seedArtifacts } from './clear-bot-history-helpers.js'

const ids = ['dm-1', 'dm-2']

function openClearingHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
    ...options,
  })
}

function openDb(home) {
  return new DatabaseSync(join(home, 'chat-index.sqlite'))
}

test('clearing a Bot chat replaces its parts with an empty session and keeps everything else', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, archived, agents, lifecycle, created, warnings } = h
  await rt.load()
  const before = await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN Keep me' })
  assert.equal(before.ok, true, JSON.stringify(before))
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length >= 4, 'old parts are indexed and searchable')
  assert.ok((await rt.searchToolsOwnChat('b1', { query: CANARY_TOOL })).lines.length >= 2, 'old tool outputs are searchable')
  assert.ok((await rt.searchOwnChat('b2', CANARY)).lines.length > 0, 'other Bot is indexed too')
  const cards = []
  rt.resolveUserQuestionWait = (entry) => cards.push(entry)

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(reply.value.clearedParts, 2)
  const freshId = reply.value.sessionId
  assert.equal(typeof freshId, 'string')
  assert.notEqual(freshId, 'dm-2')
  assert.deepEqual(created.map(entry => entry.sessionId), [freshId])

  assert.equal(rt.chatOf('b1'), freshId)
  assert.deepEqual(rt.partsOf('b1').map(part => part.sessionId), [freshId])
  assert.deepEqual(rt.partsOfThread('b1', 'dm-1').map(part => part.sessionId), [freshId])
  const bot = rt.state.bots.b1
  assert.equal(bot.sessionId, freshId)
  assert.deepEqual(bot.segments, [])
  assert.deepEqual(bot.retiredChatSessions, ['dm-2', 'dm-1'])
  assert.equal(bot.cacheAffinitySessionId, undefined)
  assert.equal(bot.cacheAffinityId, undefined)
  assert.equal(bot.foregroundNoteGeneration, freshId)
  assert.equal(bot.agentPresetDefaultPending, undefined, 'old parts leave the default-preset pending list; the fresh part already runs the default')
  assert.equal(bot.agentPresetDefault, true)
  assert.equal(bot.memoryClearGeneration, undefined, 'keeping memory leaves in-flight reviews alone')
  assert.deepEqual(bot.failures, { 'g-b1-1': { code: 'KEEP', consecutive: 1 } })
  assert.equal(bot.blocked, undefined)
  assert.equal(bot.sessionMissing, undefined)
  assert.equal(bot.name, 'Chief')
  assert.equal(bot.role, 'Lead')
  assert.equal(bot.instructions, 'Stay sharp')
  assert.equal(bot.model, 'deepseek/deepseek-chat')
  assert.equal(bot.effort, 'high')
  assert.equal(bot.workDir, '/tmp/work')
  assert.equal(bot.permission, 'ask')
  assert.equal(bot.pinned, true)
  assert.deepEqual(bot.schedules, [{ id: 'sch-1', text: 'daily ping' }])
  assert.deepEqual(bot.tasks.map(task => task.id), ['t1', 't2'])
  assert.deepEqual(bot.tasks[0].inheritedSegments, [{ sessionId: 'other-part', throughSeq: 2 }])
  assert.equal(bot.tasks[1].inheritedSegments, undefined)
  assert.equal(bot.tasks[0].sessionId, 'task-1')

  assert.equal(rt.pastOwners.get('dm-1')?.botId, 'b1')
  assert.equal(rt.pastOwners.get('dm-2')?.botId, 'b1')
  assert.equal(rt.selfOf('dm-1'), 'b1')
  assert.equal(rt.isTeamSession('dm-1'), true)
  assert.equal(rt.isBotSession('dm-1'), false)
  assert.equal(rt.isBotSession(freshId), true)

  assert.deepEqual(cards.map(entry => [entry.sessionId, entry.kind, entry.cardId, entry.status, entry.resolution]), [
    ['dm-2', 'question', 'q-2', 'cancelled', { dismissed: true }],
    ['dm-1', 'view', 'v-1', 'cancelled', { dismissed: true }],
  ])
  assert.equal(rt.state.questions['dm-2'], undefined)
  assert.equal(rt.state.questions['dm-1'], undefined)
  assert.deepEqual(rt.state.questions['dm-b2'], { id: 'q-b2', question: 'Other?', options: [{ label: 'Yes' }], askedAt: 1 })
  assert.equal(rt.state.views['dm-1'], undefined)
  assert.equal(rt.state.views['dm-2'], undefined)
  assert.deepEqual(Object.keys(rt.state.views), ['dm-b2'])
  // dev's legacy-resolved-views migration empties the seeded resolvedViews at load; the
  // clear must not resurrect entries for the cleared parts either way.
  assert.deepEqual(rt.state.resolvedViews, {})
  assert.deepEqual(Object.keys(rt.state.closedCards), ['dm-b2'])
  assert.deepEqual(Object.keys(rt.state.closedCardSeqs), ['dm-b2'])
  assert.deepEqual(Object.keys(rt.state.exchangeTurns), ['dm-b2'])
  assert.deepEqual(rt.state.switching, {})

  assert.ok(archived.includes('dm-1'))
  assert.ok(archived.includes('dm-2'))
  assert.equal(archived.includes(freshId), false)
  assert.equal(archived.includes('g-b1-1'), false)
  assert.equal(archived.includes('dm-b2'), false)
  for (const sid of ids) {
    assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === sid), `close ${sid}`)
    assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === sid), `forget ${sid}`)
  }
  assert.equal(lifecycle.some(([, id]) => id === freshId || id === 'g-b1-1' || id === 'dm-b2'), false)

  const b2 = rt.state.bots.b2
  assert.equal(b2.sessionId, 'dm-b2')
  assert.deepEqual(b2.segments, [])
  assert.deepEqual(b2.failures, { 'dm-b2': { code: 'KEEP', consecutive: 1 } })
  assert.deepEqual(b2.schedules, [{ id: 'sch-b2', text: 'keep' }])
  assert.equal(rt.state.rooms.r1.sessions.b1, 'g-b1-1')
  assert.equal(rt.state.rooms.r1.log.length, 1)
  assert.equal(rt.state.rooms.r1.members.includes('b1'), true)

  const disk = readJson(join(home, 'state.json'))
  assert.equal(disk.bots.b1.sessionId, freshId)
  assert.deepEqual(disk.bots.b1.retiredChatSessions, ['dm-2', 'dm-1'])
  assert.equal(disk.bots.b1.memoryClearGeneration, undefined)
  assert.deepEqual(disk.switching, {})
  assert.equal(disk.bots.b2.sessionId, 'dm-b2')
  assert.equal(disk.rooms.r1.sessions.b1, 'g-b1-1')

  assert.equal(existsSync(join(home, 'btw', 'b1')), false)
  assert.equal(existsSync(join(home, 'btw', 'b2', 'dm-b2.json')), true)
  assert.equal(existsSync(join(home, 'side', 'b1.json')), false)
  assert.equal(existsSync(join(home, 'side', 'b2.json')), true)
  assert.equal(existsSync(join(home, 'chat-tails', 'b1.json')), false)
  assert.equal(existsSync(join(home, 'chat-tails', 'b2.json')), true)
  for (const sid of ids) {
    assert.equal(existsSync(join(home, 'segment-notes', `${sid}.md`)), false)
    assert.equal(existsSync(join(home, 'memory', 'snapshots', `${sid}.md`)), false)
  }
  assert.equal(existsSync(join(home, 'segment-notes', 'dm-b2.md')), true)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-b2.md')), true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), true, 'memory stays unless asked')
  assert.equal(rt.btwView().b1, undefined)
  assert.ok(rt.btwView().b2?.length > 0)
  assert.deepEqual(await rt.btwPartCards('b1', 'dm-1'), [])
  assert.equal(rt.sideView().b1, undefined)
  assert.ok(rt.sideView().b2?.length > 0)

  assert.deepEqual((await rt.searchOwnChat('b1', CANARY)).lines, [])
  assert.deepEqual((await rt.searchToolsOwnChat('b1', { query: CANARY_TOOL })).lines, [])
  assert.deepEqual((await rt.searchOwnChat('b1', CANARY, { askingId: 'dm-2' })).lines, [])
  const b2Search = await rt.searchOwnChat('b2', CANARY)
  assert.ok(b2Search.lines.length > 0)
  assert.ok(b2Search.lines.every(line => !line.includes('dm1') && !line.includes('dm2')))

  const db = openDb(home)
  t.after(() => db.close())
  for (const table of ['messages', 'tool_outputs', 'tool_calls', 'marks', 'tool_marks']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session = ?`).get('dm-1').n, 0, table)
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session = ?`).get('dm-2').n, 0, table)
  }
  assert.ok(db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('dm-b2').n > 0)
  assert.deepEqual(db.prepare("SELECT DISTINCT session FROM lines WHERE lines MATCH 'CANARY'").all().map(row => row.session), ['dm-b2'])
  assert.deepEqual(db.prepare("SELECT DISTINCT session FROM tool_lines WHERE tool_lines MATCH 'CANARY_TOOL_OUTPUT_4715'").all().map(row => row.session), ['dm-b2'])
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')

  const read = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  const freshQuery = await read.execute({ query: CANARY }, { agent: { id: freshId } })
  assert.match(freshQuery, /Nothing in your own chat mentions/)
  assert.doesNotMatch(freshQuery, /dm1 user said|dm2 user said|dm1 reply|dm2 reply/)
  const freshTools = await read.execute({ view: 'tools', query: CANARY_TOOL }, { agent: { id: freshId } })
  assert.match(freshTools, /No tool calls in your own chat matched/)
  assert.doesNotMatch(freshTools, /tool output/)
  const freshAll = await read.execute({ scope: 'all', query: CANARY }, { agent: { id: freshId } })
  assert.doesNotMatch(freshAll, /dm1 user said|dm2 user said|dm1 reply|dm2 reply|tool output/)
  const freshBrowse = await read.execute({ view: 'browse', after_seq: -1 }, { agent: { id: freshId } })
  assert.match(freshBrowse, /No messages in your own chat part 1/)
  const freshOverview = await read.execute({ view: 'overview' }, { agent: { id: freshId } })
  assert.match(freshOverview, /Your own chat overview \(1 part\)/)
  assert.match(freshOverview, /0 msg, 0 tools/)
  assert.doesNotMatch(freshOverview, /CANARY/)
  const oldQuery = await read.execute({ query: CANARY }, { agent: { id: 'dm-2' } })
  assert.equal(oldQuery, 'Only Bots on the team can use read_own_chat.')
  const oldTool = await read.execute({ view: 'tools', query: CANARY_TOOL }, { agent: { id: 'dm-1' } })
  assert.equal(oldTool, 'Only Bots on the team can use read_own_chat.')
  const b2Read = await read.execute({ query: CANARY }, { agent: { id: 'dm-b2' } })
  assert.match(b2Read, /Nothing in your own chat mentions/)

  const overview = await rt.overviewOwnChat('b1')
  assert.deepEqual(overview.parts.map(part => [part.number, part.sessionId, part.messages, part.tools]), [[1, freshId, 0, 0]])
  const page = await rt.chatPage('b1')
  assert.equal(page.sessionId, freshId)
  assert.deepEqual(page.items, [])
  const earlier = await rt.channelCall('earlier', { sessionId: 'dm-1' })
  assert.equal(earlier.ok, true, JSON.stringify(earlier))
  assert.deepEqual(earlier.value.items, [])
  assert.equal(earlier.value.cursor, null)

  const memory = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.equal(memory.ok, true)
  assert.ok(memory.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN')), 'long-term memory is kept by default')

  const state = await rt.channelCall('state', {})
  assert.equal(state.ok, true, JSON.stringify(state).slice(0, 300))
  const viewBot = state.value.bots.find(entry => entry.id === 'b1')
  assert.equal(viewBot.sessionId, freshId)
  assert.deepEqual(viewBot.parts, [])
  assert.equal('retiredChatSessions' in viewBot, false)
  assert.equal('memoryClearGeneration' in viewBot, false)
  assert.equal(viewBot.preview ?? '', '')
  assert.doesNotMatch(JSON.stringify(state.value.bots), /CANARY_TAIL_PREVIEW/)
  assert.equal(state.value.btwCards.b1, undefined)
  assert.ok(state.value.btwCards.b2?.length > 0)
  assert.equal(state.value.sideChats.b1, undefined)
  assert.ok(state.value.sideChats.b2?.length > 0)
  assert.equal(state.value.questions['dm-2'], undefined)
  assert.equal(state.value.questions['dm-1'], undefined)
  assert.ok(state.value.questions['dm-b2'] !== undefined)
  assert.equal(state.value.views['dm-1'], undefined)
  assert.ok(state.value.views['dm-b2'] !== undefined)
  assert.equal(state.value.exchangeTurns['dm-1'], undefined)
  assert.equal(state.value.exchangeTurns['dm-2'], undefined)
  assert.equal(state.value.exchangeTurns['dm-b2'], 1)

  const tailPath = join(home, 'chat-tails', 'b1.json')
  if (existsSync(tailPath)) {
    const tailFile = readJson(tailPath)
    assert.equal(tailFile.session, freshId)
    assert.equal(tailFile.preview, '')
  }
  assert.equal(readJson(join(home, 'chat-tails', 'b2.json')).preview, 'CANARY_TAIL_B2')

  const noise = warnings.filter(line => !/needs the team tools|working folder/.test(line))
  assert.deepEqual(noise, [])
  assert.equal(agents.get('dm-2').status, 'idle')
})

test('sends to the old chat are refused while the clear runs, and the marker clears afterwards', async (t) => {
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
  assert.equal(await untilMarked(), true, 'the old chats are marked while the clear waits on the fresh part')
  assert.equal(rt.isClearingSession('dm-1'), true)
  assert.equal(rt.isClearingBot('b1'), true, 'the Bot itself is marked so side/btw caches refuse to resurrect')
  const refused = await rt.sendUser({ sessionId: 'dm-2', content: [{ type: 'text', text: 'late message' }] })
    .then(() => null, error => error)
  assert.notEqual(refused, null, 'a send into the clearing chat is refused')
  assert.equal(refused.code, 'bot/busy')
  assert.match(refused.message, /being cleared/)
  releaseCreate()
  const reply = await clearing
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(rt.isClearingSession('dm-2'), false, 'the marker is gone once the clear settles')
  assert.equal(rt.isClearingSession(reply.value.sessionId), false)
})

test('sends are refused while the fresh part is still being cleaned up, and memory archives before cleanup', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Keep me' })).ok, true)
  let entered
  const started = new Promise(resolve => { entered = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const origClear = rt.clearBotSideChats
  rt.clearBotSideChats = async (...args) => {
    entered()
    await gate
    return origClear(...args)
  }
  const clearing = rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  await started
  const freshId = rt.chatOf('b1')
  assert.notEqual(freshId, 'dm-2', 'the fresh part is already committed')
  assert.equal(rt.isClearingSession(freshId), true, 'the fresh part stays fenced during post-commit cleanup')
  assert.equal(rt.isClearingBot('b1'), true)
  assert.equal(existsSync(join(h.home, 'memory', 'bots', 'b1')), false, 'own memory moved to the archive before side/post cleanup')
  for (const sessionRef of [freshId, 'b1']) {
    const refused = await rt.sendUser({ sessionId: sessionRef, content: [{ type: 'text', text: 'late message' }] })
      .then(() => null, error => error)
    assert.notEqual(refused, null, `sends to ${sessionRef} are refused while the clear runs`)
    assert.equal(refused.code, 'bot/busy')
    assert.match(refused.message, /being cleared/)
  }
  release()
  const reply = await clearing
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(rt.isClearingSession(freshId), false)
  await rt.sendUser({ sessionId: freshId, content: [{ type: 'text', text: 'after clear' }] }).then(() => true, () => false)
})

test('cleared question and view cards close their waiters without writing card history', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  const closed = []
  rt.onCardClosed(entry => closed.push(entry))
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.deepEqual(closed.map(entry => [entry.sessionId, entry.card?.id, entry.outcome]).sort(), [
    ['dm-1', 'v-1', 'dismissed'],
    ['dm-2', 'q-2', 'dismissed'],
  ])
  assert.equal(rt.state.questions['dm-2'], undefined)
  assert.equal(rt.state.views['dm-1'], undefined)
  assert.deepEqual(Object.keys(rt.state.closedCards), ['dm-b2'], 'the cleared parts leave no closed-card history behind')
  assert.deepEqual(Object.keys(rt.state.closedCardSeqs), ['dm-b2'])
})

test('input that reaches the old chat during the clear aborts it and recycles the fresh part', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx, agents, archived } = h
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
  agents.get('dm-2').status = 'running'
  releaseCreate()
  const reply = await clearing
  assert.equal(reply.ok, false, JSON.stringify(reply))
  assert.equal(reply.error.code, 'bot/stale')
  assert.ok(archived.length >= 1, 'the unused fresh part was recycled')
  assert.equal(rt.chatOf('b1'), 'dm-2', 'the old chat stays in place')
  assert.equal(rt.isClearingSession('dm-2'), false, 'the marker clears after the abort')
})

test('a model saved while the fresh part is prepared is the route the fresh part takes', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  const selections = []
  const origSelect = rt.selectSessionModel
  rt.selectSessionModel = (sessionId, selection, options) => {
    selections.push({ sessionId, selection })
    return origSelect(sessionId, selection, options)
  }
  let saved = false
  const origDesiredModel = rt.desiredModel
  rt.desiredModel = async bot => {
    const ref = bot?.model
    if (!saved && ref === 'deepseek/deepseek-chat') {
      saved = true
      // updateBot writes a model and level saved mid-preparation onto this same
      // Bot object, which no staleness check of the clear compares.
      rt.state.bots.b1.model = 'deepseek/v4'
      rt.state.bots.b1.effort = 'low'
    }
    return ref
  }
  const origDesiredEffort = rt.desiredEffort
  rt.desiredEffort = async bot => bot?.effort
  t.after(() => {
    rt.desiredModel = origDesiredModel
    rt.desiredEffort = origDesiredEffort
  })

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  const applied = selections.filter(entry => entry.sessionId === freshId)
  assert.deepEqual(applied.map(entry => entry.selection), [
    { provider: 'deepseek', model: 'v4', reasoningEffort: 'low' },
  ], 'the fresh part takes the route the Bot runs on now, not the one from before the save landed')
})

test('a cleared Bot stays empty and unsearchable after the host restarts', async (t) => {
  const h = openClearingHost(t, { keep: true })
  const { rt, home } = h
  await rt.load()
  const added = await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN Keep me' })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.ok((await rt.searchOwnChat('b1', CANARY)).lines.length > 0)
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  const saved = readJson(join(home, 'state.json'))
  assert.equal(saved.bots.b1.sessionId, freshId)
  await h.dispose()

  const second = openHost(t, { home, agents: h.agents, keep: false })
  const rt2 = second.rt
  await rt2.load()
  assert.equal(rt2.chatOf('b1'), freshId)
  assert.deepEqual(rt2.partsOf('b1').map(part => part.sessionId), [freshId])
  assert.deepEqual(rt2.state.bots.b1.retiredChatSessions, ['dm-2', 'dm-1'])
  assert.equal(rt2.pastOwners.get('dm-1')?.botId, 'b1')
  assert.equal(rt2.pastOwners.get('dm-2')?.botId, 'b1')
  assert.equal(rt2.isBotSession('dm-1'), false)
  assert.deepEqual((await rt2.searchOwnChat('b1', CANARY)).lines, [])
  assert.deepEqual((await rt2.searchToolsOwnChat('b1', { query: CANARY_TOOL })).lines, [])
  assert.ok((await rt2.searchOwnChat('b2', CANARY)).lines.length > 0)
  const read = rt2.teamTools.find(tool => tool.name === 'read_own_chat')
  const freshQuery = await read.execute({ query: CANARY }, { agent: { id: freshId } })
  assert.match(freshQuery, /Nothing in your own chat mentions/)
  assert.doesNotMatch(freshQuery, /dm1 user said|dm2 user said|dm1 reply|dm2 reply/)
  assert.equal(await read.execute({ query: CANARY }, { agent: { id: 'dm-2' } }), 'Only Bots on the team can use read_own_chat.')
  const overview = await read.execute({ view: 'overview' }, { agent: { id: freshId } })
  assert.match(overview, /Your own chat overview \(1 part\)/)
  assert.match(overview, /0 msg, 0 tools/)
  assert.equal(rt2.btwView().b1, undefined)
  assert.equal(rt2.sideView().b1, undefined)
  const state = await rt2.channelCall('state', {})
  assert.equal(state.ok, true)
  const viewBot = state.value.bots.find(entry => entry.id === 'b1')
  assert.equal(viewBot.sessionId, freshId)
  assert.deepEqual(viewBot.parts, [])
  assert.equal(viewBot.preview ?? '', '')
  assert.doesNotMatch(JSON.stringify(state.value.bots), /CANARY_TAIL_PREVIEW/)
  assert.equal(state.value.btwCards.b1, undefined)
  assert.equal(state.value.sideChats.b1, undefined)
  assert.ok(state.value.btwCards.b2?.length > 0)
  assert.ok(state.value.sideChats.b2?.length > 0)
  const memory = await rt2.channelCall('memory-view', { botId: 'b1' })
  assert.ok(memory.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN')))
  assert.deepEqual(second.warnings.filter(line => !/needs the team tools|working folder/.test(line)), [])
})

test('cleared chat parts cannot be read back through the mobile image endpoint', async (t) => {
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XQAAAAASUVORK5CYII=',
    'base64',
  )
  const imageEvent = (time, callId, attachmentId) => ({
    seq: 5,
    time,
    type: 'tool/result',
    data: {
      callId,
      message: {
        toolCallId: callId,
        ok: true,
        content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', width: 1, height: 1, bytes: TINY_PNG.length } }],
      },
    },
  })
  const events = {
    'dm-1': [...dmEvents('dm1', 100), imageEvent(105, 'call-img-old', 'att-old')],
    'dm-2': dmEvents('dm2', 200),
    'dm-b2': [...dmEvents('b2', 300), imageEvent(305, 'call-img-b2', 'att-b2')],
  }
  const h = openHost(t, { team: baseTeam(), events, beforeApply: seedArtifacts })
  const { rt, ctx } = h
  const origGet = ctx.get
  ctx.get = name => name === 'attachments' ? { readImage: async () => ({ data: TINY_PNG }) } : origGet(name)
  await rt.load()
  const before = await rt.mobileEndpoint('image', { sessionId: 'dm-1', attachmentId: 'att-old' })
  assert.equal(before.mime, 'image/png', 'the old part image is readable before the clear')
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.ok(rt.botOf('b1').retiredChatSessions.includes('dm-1'))
  await assert.rejects(
    rt.mobileEndpoint('image', { sessionId: 'dm-1', attachmentId: 'att-old' }),
    error => error.code === 'bot/not-found',
    'the retired sessionId must not read the cleared image back',
  )
  const other = await rt.mobileEndpoint('image', { sessionId: 'dm-b2', attachmentId: 'att-b2' })
  assert.equal(other.mime, 'image/png', 'another Bot past session stays readable')
})

test('card answers are refused while a clear is in progress and do not resurrect the cards', async (t) => {
  const team = baseTeam()
  team.views['dm-2'] = { id: 'v-2', callId: 'call-v2', view: { type: 'confirm', id: 'go' }, issueDraft: { title: 'Issue' } }
  const h = openClearingHost(t, { team })
  const { rt, ctx, agents } = h
  await rt.load()
  const followups = []
  const origFollowup = agents.get('dm-2').followup.bind(agents.get('dm-2'))
  agents.get('dm-2').followup = (message) => { followups.push(message); return origFollowup(message) }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const origCreate = ctx.sessionController.create
  ctx.sessionController.create = async (request) => { entered(); await gate; return origCreate(request) }
  const clearing = rt.clearBotHistory('b1')
  await started
  assert.equal(rt.isClearingSession('dm-2'), true)
  const questionError = await rt.answerQuestion('dm-2', 'q-2', { selected: ['Yes'] }).then(() => undefined, error => error)
  assert.equal(questionError?.code, 'bot/busy', 'a question answer is refused while the chat is clearing')
  const viewError = await rt.answerView('dm-2', 'v-2', 'go', { confirmed: true }).then(() => undefined, error => error)
  assert.equal(viewError?.code, 'bot/busy', 'a view answer is refused while the chat is clearing')
  assert.ok(rt.state.questions['dm-2'], 'the question stays owned by the clear')
  assert.ok(rt.state.views['dm-2'], 'the view stays owned by the clear')
  assert.deepEqual(followups, [], 'nothing is written into the old Session')
  release()
  await clearing
  assert.equal(rt.state.questions['dm-2'], undefined)
  assert.equal(rt.state.views['dm-2'], undefined)
})

test('a card answer that loses the race to a clear drops its claim without restoring the card', async (t) => {
  const team = baseTeam()
  team.views['dm-2'] = { id: 'v-2', callId: 'call-v2', view: { type: 'confirm', id: 'go' }, issueDraft: { title: 'Issue' } }
  const h = openClearingHost(t, { team })
  const { rt, ctx, agents } = h
  await rt.load()
  const followups = []
  const origFollowup = agents.get('dm-2').followup.bind(agents.get('dm-2'))
  agents.get('dm-2').followup = (message) => { followups.push(message); return origFollowup(message) }
  const settledIssues = []
  rt.settleIssueReport = async (...args) => { settledIssues.push(args); return 'published' }
  const origResolve = ctx.sessionController.resolveAgent
  let release
  let gate = new Promise(resolve => { release = resolve })
  let entered
  let started = new Promise(resolve => { entered = resolve })
  let gated = false
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2' && !gated) {
      gated = true
      entered()
      await gate
    }
    return origResolve(id)
  }
  const answering = rt.answerQuestion('dm-2', 'q-2', { selected: ['Yes'] }).then(() => undefined, error => error)
  await started
  assert.equal(rt.state.questions['dm-2'], undefined, 'the answer claimed the card before the clear')
  await rt.clearBotHistory('b1')
  release()
  const questionError = await answering
  assert.equal(questionError?.code, 'bot/busy', 'the late answer is refused after the clear retired the part')
  assert.equal(rt.state.questions['dm-2'], undefined, 'the refused answer does not write the card back')
  assert.deepEqual(followups, [], 'the old Session gets no follow-up')

  // The same race for a view with an issue draft must not publish the issue.
  let releaseView
  gate = new Promise(resolve => { releaseView = resolve })
  entered = undefined
  started = new Promise(resolve => { entered = resolve })
  gated = false
  // A fresh clear target: the Bot's fresh session has no pending view, so put one there.
  const freshId = rt.chatOf('b1')
  rt.state.views[freshId] = { id: 'v-3', callId: 'call-v3', view: { type: 'confirm', id: 'publish_ds_bot_issue' }, issueDraft: { title: 'Issue' } }
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === freshId && !gated) {
      gated = true
      entered()
      await gate
    }
    return origResolve(id)
  }
  rt.chatOwners.set(freshId, 'b1')
  const viewing = rt.answerView(freshId, 'v-3', 'publish_ds_bot_issue', { confirmed: true }).then(() => undefined, error => error)
  await started
  assert.equal(rt.state.views[freshId], undefined, 'the view answer claimed the card before the clear')
  // Retire the fresh part through a second clear commit while the view answer awaits.
  rt.state.bots.b1.retiredChatSessions = [...(rt.state.bots.b1.retiredChatSessions ?? []), freshId]
  releaseView()
  const viewError = await viewing
  assert.equal(viewError?.code, 'bot/busy', 'the late view answer is refused')
  assert.equal(rt.state.views[freshId], undefined, 'the refused view answer does not write the card back')
  assert.deepEqual(settledIssues, [], 'no issue is published for the retired part')
})

test('a card answer refused during a clear that fails keeps the question card', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx } = h
  await rt.load()
  const resolvedWaits = []
  rt.resolveUserQuestionWait = entry => resolvedWaits.push(entry)
  let releaseAnswer
  const answerGate = new Promise(resolve => { releaseAnswer = resolve })
  let answerEntered
  const answerStarted = new Promise(resolve => { answerEntered = resolve })
  let gated = false
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2' && !gated) {
      gated = true
      answerEntered()
      await answerGate
    }
    return origResolve(id)
  }
  const answering = rt.answerQuestion('dm-2', 'q-2', { selected: ['Yes'] }).then(() => undefined, error => error)
  await answerStarted
  assert.equal(rt.state.questions['dm-2'], undefined, 'the answer claimed the question before the clear')
  let releaseClear
  const clearGate = new Promise(resolve => { releaseClear = resolve })
  let clearEntered
  const clearStarted = new Promise(resolve => { clearEntered = resolve })
  const origCreate = ctx.sessionController.create
  ctx.sessionController.create = async () => {
    clearEntered()
    await clearGate
    throw new Error('disk full')
  }
  const clearing = rt.clearBotHistory('b1').then(() => undefined, error => error)
  await clearStarted
  assert.equal(rt.isClearingSession('dm-2'), true)
  releaseAnswer()
  const answerError = await answering
  assert.equal(answerError?.code, 'bot/busy')
  assert.ok(rt.state.questions['dm-2'], 'the claimed question is restored while the clear is only in progress')
  releaseClear()
  const clearError = await clearing
  assert.ok(clearError, 'the clear failed before commit')
  ctx.sessionController.create = origCreate
  assert.ok(rt.state.questions['dm-2'], 'the question card survives the failed clear')
  assert.deepEqual(resolvedWaits, [], 'the card waiter is not resolved by the refused answer')
  assert.equal(rt.state.questions['dm-2'].id, 'q-2')
})

test('a card answer losing the race to a committed clear settles its waiter', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx } = h
  await rt.load()
  const settled = []
  rt.resolveUserQuestionWait = entry => settled.push(entry)
  const closed = []
  rt.closeCard = (...args) => closed.push(args)
  let releaseAnswer
  const answerGate = new Promise(resolve => { releaseAnswer = resolve })
  let answerEntered
  const answerStarted = new Promise(resolve => { answerEntered = resolve })
  let gated = false
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2' && !gated) {
      gated = true
      answerEntered()
      await answerGate
    }
    return origResolve(id)
  }
  const answering = rt.answerQuestion('dm-2', 'q-2', { selected: ['Yes'] }).then(() => undefined, error => error)
  await answerStarted
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  releaseAnswer()
  const answerError = await answering
  assert.equal(answerError?.code, 'bot/busy', 'the late answer is refused by the committed clear')
  assert.equal(rt.state.questions['dm-2'], undefined, 'the committed clear owns the claimed card')
  assert.deepEqual(settled.filter(entry => entry.cardId === 'q-2'), [{
    sessionId: 'dm-2',
    kind: 'question',
    cardId: 'q-2',
    callId: 'call-q',
    status: 'cancelled',
    resolution: { dismissed: true },
  }], 'the stranded waiter is settled as dismissed')
  assert.ok(closed.some(args => args[0] === 'dm-2' && args[1]?.id === 'q-2'), 'the card is closed for its listeners')
})

test('cards restored during a clear are closed by the inline cleanup, not dropped', async (t) => {
  const h = openClearingHost(t)
  const { rt, ctx } = h
  await rt.load()
  const settled = []
  rt.resolveUserQuestionWait = entry => settled.push(entry)
  const closed = []
  rt.closeCard = (...args) => closed.push(args)
  let releaseAnswer
  const answerGate = new Promise(resolve => { releaseAnswer = resolve })
  let answerEntered
  const answerStarted = new Promise(resolve => { answerEntered = resolve })
  let gated = false
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2' && !gated) {
      gated = true
      answerEntered()
      await answerGate
    }
    return origResolve(id)
  }
  const answering = rt.answerQuestion('dm-2', 'q-2', { selected: ['Yes'] }).then(() => undefined, error => error)
  await answerStarted
  let releaseClear
  const clearGate = new Promise(resolve => { releaseClear = resolve })
  let clearEntered
  const clearStarted = new Promise(resolve => { clearEntered = resolve })
  const origCreate = ctx.sessionController.create
  ctx.sessionController.create = async () => {
    clearEntered()
    await clearGate
    return origCreate()
  }
  const clearing = rt.channelCall('clear-bot-history', { botId: 'b1' })
  await clearStarted
  // The clear is staged but not committed: the answer's recheck only sees a
  // clear in progress, so it puts the claimed card back.
  releaseAnswer()
  const answerError = await answering
  assert.equal(answerError?.code, 'bot/busy')
  assert.ok(rt.state.questions['dm-2'], 'the in-progress clear does not own the card yet')
  releaseClear()
  const reply = await clearing
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(rt.state.questions['dm-2'], undefined, 'the commit claims the restored card')
  assert.deepEqual(settled.filter(entry => entry.cardId === 'q-2'), [{
    sessionId: 'dm-2',
    kind: 'question',
    cardId: 'q-2',
    callId: 'call-q',
    status: 'cancelled',
    resolution: { dismissed: true },
  }], 'the restored card does not strand its waiter')
})

test('a view answer refused during a clear that fails keeps the view and its issue draft', async (t) => {
  const team = baseTeam()
  team.views['dm-2'] = { id: 'v-2', callId: 'call-v2', view: { type: 'confirm', id: 'publish_ds_bot_issue' }, issueDraft: { title: 'Issue' } }
  const h = openClearingHost(t, { team })
  const { rt, ctx } = h
  await rt.load()
  const settledIssues = []
  rt.settleIssueReport = async (...args) => { settledIssues.push(args); return 'published' }
  let releaseAnswer
  const answerGate = new Promise(resolve => { releaseAnswer = resolve })
  let answerEntered
  const answerStarted = new Promise(resolve => { answerEntered = resolve })
  let gated = false
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'dm-2' && !gated) {
      gated = true
      answerEntered()
      await answerGate
    }
    return origResolve(id)
  }
  const answering = rt.answerView('dm-2', 'v-2', 'publish_ds_bot_issue', { confirmed: true }).then(() => undefined, error => error)
  await answerStarted
  assert.equal(rt.state.views['dm-2'], undefined, 'the view answer claimed the card before the clear')
  let releaseClear
  const clearGate = new Promise(resolve => { releaseClear = resolve })
  let clearEntered
  const clearStarted = new Promise(resolve => { clearEntered = resolve })
  const origCreate = ctx.sessionController.create
  ctx.sessionController.create = async () => {
    clearEntered()
    await clearGate
    throw new Error('disk full')
  }
  const clearing = rt.clearBotHistory('b1').then(() => undefined, error => error)
  await clearStarted
  releaseAnswer()
  const viewError = await answering
  assert.equal(viewError?.code, 'bot/busy')
  assert.ok(rt.state.views['dm-2'], 'the view card is restored while the clear is only in progress')
  releaseClear()
  const clearError = await clearing
  assert.ok(clearError, 'the clear failed before commit')
  ctx.sessionController.create = origCreate
  assert.equal(rt.state.views['dm-2']?.id, 'v-2', 'the view card survives the failed clear')
  assert.deepEqual(rt.state.views['dm-2']?.issueDraft, { title: 'Issue' }, 'the issue draft stays with the restored view')
  assert.deepEqual(settledIssues, [], 'no issue is published')
})
