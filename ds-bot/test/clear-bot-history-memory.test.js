import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANARY, baseTeam, dmEvents, openHost, seedArtifacts } from './clear-bot-history-helpers.js'

function openMemoryHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
    ...options,
  })
}

function journalRows(home) {
  const path = join(home, 'memory', 'journal.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

test('clearing with memory archives the Bot own memory and leaves team and other Bots alone', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  const ownAdd = await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Prefers tea' })
  assert.equal(ownAdd.ok, true, JSON.stringify(ownAdd))
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'team', text: 'CANARY_MEM_TEAM_B1 Ship on Friday' })).ok, true)
  assert.equal((await rt.channelCall('memory-add', { botId: 'b2', scope: 'own', text: 'CANARY_MEM_OWN_B2 Writes docs' })).ok, true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true)
  const rows = journalRows(home)
  const ownRow = rows.find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(ownRow, 'own add is journaled')

  const before = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.ok(before.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN_B1')))
  assert.ok(before.value.entries.some(entry => entry.text.includes('CANARY_MEM_TEAM_B1')))

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, 1, 'clearing memory invalidates in-flight memory reviews')
  const freshId = reply.value.sessionId

  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b2')), true)
  assert.equal(existsSync(join(home, 'memory', 'team')), true)
  const archives = readdirSync(join(home, 'memory', 'archive'))
  const mine = archives.filter(name => name.startsWith('b1-'))
  assert.equal(mine.length, 1)
  assert.equal(existsSync(join(home, 'memory', 'archive', mine[0], 'MEMORY.md')), true)
  const archivedText = readFileSync(join(home, 'memory', 'archive', mine[0], 'MEMORY.md'), 'utf8')
  assert.match(archivedText, /CANARY_MEM_OWN_B1/)
  const archiveRows = journalRows(home).filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(archiveRows.length, 1)
  assert.equal(archiveRows[0].to, `archive/${mine[0]}`)

  const after = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(after.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN_B1')), false)
  assert.ok(after.value.entries.some(entry => entry.text.includes('CANARY_MEM_TEAM_B1')), 'team memory is shared, not this Bot own')
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === ownRow.id), false, 'archived changes leave the history')
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_MEM_OWN_B1')), false)
  assert.ok(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_MEM_TEAM_B1')), 'team changes stay in history')
  const restore = await rt.channelCall('memory-restore', { botId: 'b1', id: ownRow.id })
  assert.equal(restore.ok, false)
  assert.equal(restore.error.code, 'bot/refused')
  assert.match(restore.error.message, /An archived memory cannot be restored from the change log\./)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'a refused restore does not recreate the memory folder')

  const b2View = await rt.channelCall('memory-view', { botId: 'b2' })
  assert.ok(b2View.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN_B2')))
  const b2History = await rt.channelCall('memory-history', { botId: 'b2' })
  assert.ok(b2History.value.rows.some(row => String(row.text ?? '').includes('CANARY_MEM_OWN_B2')))

  const b2AddRow = journalRows(home).find(row => row.op === 'add' && row.scope === 'bot:b2')
  const b2Restore = await rt.channelCall('memory-restore', { botId: 'b2', id: b2AddRow.id })
  assert.equal(b2Restore.ok, true, JSON.stringify(b2Restore).slice(0, 300))

  const teamHistory = await rt.channelCall('memory-history', { botId: 'b1' })
  const teamRow = teamHistory.value.rows.find(row => String(row.text ?? '').includes('CANARY_MEM_TEAM_B1'))
  assert.ok(teamRow)
  const teamRestore = await rt.channelCall('memory-restore', { botId: 'b1', id: teamRow.id })
  assert.equal(teamRestore.ok, true, JSON.stringify(teamRestore).slice(0, 300))

  assert.deepEqual((await rt.searchOwnChat('b1', CANARY)).lines, [])
  assert.deepEqual((await rt.searchToolsOwnChat('b1', { query: 'CANARY_TOOL_OUTPUT_4715' })).lines, [])
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-1.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-2.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-b2.md')), true)
  assert.equal(rt.chatOf('b1'), freshId)
  const noise = warnings.filter(line => !/needs the team tools|working folder/.test(line))
  assert.deepEqual(noise, [])
})

test('keeping memory leaves it usable, while cleared snapshots and other Bots stay intact', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  const ownAdd = await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_KEEP_ME Prefers tea' })
  assert.equal(ownAdd.ok, true, JSON.stringify(ownAdd))
  assert.equal((await rt.channelCall('memory-add', { botId: 'b2', scope: 'own', text: 'CANARY_MEM_B2 Writes docs' })).ok, true)
  const row = journalRows(home).find(entry => entry.op === 'add' && entry.scope === 'bot:b1')

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1' })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, undefined, 'keeping memory leaves in-flight memory reviews alone')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true)
  assert.equal(existsSync(join(home, 'memory', 'archive')), false)
  assert.equal(journalRows(home).some(entry => entry.op === 'archive'), false)
  const view = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.ok(view.value.entries.some(entry => entry.text.includes('CANARY_MEM_KEEP_ME')))
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.ok(history.value.rows.some(entry => entry.id === row.id))
  const restore = await rt.channelCall('memory-restore', { botId: 'b1', id: row.id })
  assert.equal(restore.ok, true, JSON.stringify(restore).slice(0, 300))
  const afterUndo = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.equal(afterUndo.value.entries.some(entry => entry.text.includes('CANARY_MEM_KEEP_ME')), false, 'restore undoes the add as usual')
  const b2 = await rt.channelCall('memory-view', { botId: 'b2' })
  assert.ok(b2.value.entries.some(entry => entry.text.includes('CANARY_MEM_B2')))
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-1.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-2.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'dm-b2.md')), true)
})

test('clearing memory with nothing saved still reports success', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  assert.equal(existsSync(join(home, 'memory', 'archive')), false)
  const noise = warnings.filter(line => !/needs the team tools|working folder/.test(line))
  assert.deepEqual(noise, [])
})

test('a failed or skipped memory archive reports memoryCleared false instead of fake success', async (t) => {
  const h = openMemoryHost(t)
  const { rt } = h
  await rt.load()
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Keep me' })).ok, true)
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = () => Promise.reject(new Error('disk gone'))
  const failed = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(failed.ok, true, JSON.stringify(failed))
  assert.equal(failed.value.memoryCleared, false, 'a thrown archive must not claim success')
  rt.archiveBotMemory = () => Promise.resolve(undefined)
  const skipped = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(skipped.ok, true, JSON.stringify(skipped))
  assert.equal(skipped.value.memoryCleared, false, 'a skipped archive must not claim success')
  rt.archiveBotMemory = origArchive
})

test('a second clear keeps the first private memory archive registered', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 First pass' })).ok, true)
  const first = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(first.ok, true, JSON.stringify(first))
  const firstPath = rt.state.bots.b1.archivePath
  assert.ok(firstPath?.startsWith(join(home, 'memory', 'archive')))

  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'the cleared memory is gone')
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Second pass' })).ok, true)
  const second = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.value.memoryCleared, true)
  const secondPath = rt.state.bots.b1.archivePath
  assert.notEqual(secondPath, firstPath)
  assert.deepEqual(rt.state.bots.b1.archivePaths, [firstPath, secondPath], 'both archives stay registered')
  assert.equal(existsSync(firstPath), true)
  assert.equal(existsSync(secondPath), true)

  const state = await rt.channelCall('state', {})
  assert.equal(state.ok, true, JSON.stringify(state).slice(0, 300))
  const viewBot = state.value.bots.find(entry => entry.id === 'b1')
  assert.equal('archivePath' in viewBot, false)
  assert.equal('archivePaths' in viewBot, false)
  assert.equal('archiving' in viewBot, false)
})

test('a private Bot archive row in the shared change log names neither the Bot nor its archive folder', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Hidden fact' })).ok, true)
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  assert.ok(rt.state.bots.b1.archivePath?.startsWith(join(home, 'memory', 'archive')))
  const archiveRows = journalRows(home).filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(archiveRows.length, 1, 'the shared log keeps the archive cutoff for this memory history')
  assert.equal('botName' in archiveRows[0], false, 'the shared log must not name a private Bot')
  assert.equal('to' in archiveRows[0], false, 'the shared log must not name the private archive folder')
  assert.equal(JSON.stringify(archiveRows[0]).includes('Chief'), false)
  assert.equal(JSON.stringify(archiveRows[0]).includes('archive/b1-'), false)
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_MEM_OWN_B1')), false, 'archived changes still leave the history')
})

test('archived memory stays gone after a restart', async (t) => {
  const h = openMemoryHost(t, { keep: true })
  const { rt, home } = h
  await rt.load()
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Prefers tea' })).ok, true)
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'team', text: 'CANARY_MEM_TEAM_B1 Ship on Friday' })).ok, true)
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  const freshId = reply.value.sessionId
  await h.dispose()

  const second = openHost(t, { home, agents: h.agents })
  const rt2 = second.rt
  await rt2.load()
  const view = await rt2.channelCall('memory-view', { botId: 'b1' })
  assert.equal(view.ok, true, JSON.stringify(view).slice(0, 300))
  assert.equal(view.value.entries.some(entry => entry.text.includes('CANARY_MEM_OWN_B1')), false)
  assert.ok(view.value.entries.some(entry => entry.text.includes('CANARY_MEM_TEAM_B1')))
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_MEM_OWN_B1')), false)
  const row = journalRows(home).find(entry => entry.op === 'add' && entry.scope === 'bot:b1')
  const restore = await rt2.channelCall('memory-restore', { botId: 'b1', id: row.id })
  assert.equal(restore.ok, false)
  assert.match(restore.error.message, /An archived memory cannot be restored/)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  assert.equal(rt2.chatOf('b1'), freshId)
  assert.deepEqual(await rt2.searchOwnChat('b1', CANARY).then(result => result.lines), [])
})

test('a private Bot whose archive guard cannot be saved leaves its memory in place and reports it is not cleared', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Keep me' })).ok, true)
  const origSave = rt.save
  let required = 0
  rt.save = (opts) => {
    if (opts?.required === true) {
      required += 1
      if (required === 2) return Promise.reject(new Error('lock lost'))
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(rt.state.bots.b1.archiving, undefined)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true, 'the memory stays in place')
  assert.equal(existsSync(join(home, 'memory', 'archive')), false)
  assert.ok(warnings.some(line => line.includes('archive guard for') && line.includes('not saved; the memory stays in place: lock lost')))
  rt.save = origSave
})

test('a private Bot whose cleared memory registration cannot be saved reports memoryCleared false and keeps the archive closed', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Keep me' })).ok, true)
  const origSave = rt.save
  let required = 0
  rt.save = (opts) => {
    if (opts?.required === true) {
      required += 1
      if (required === 3) return Promise.reject(new Error('lock lost'))
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'the registration was not saved')
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'registration')
  assert.equal(rt.state.bots.b1.archiving, true, 'the archive stays closed in memory')
  assert.ok(rt.state.bots.b1.archivePath?.startsWith(join(home, 'memory', 'archive')))
  assert.ok(warnings.some(line => line.includes('cleared memory registration of') && line.includes('not saved: lock lost')))
  const state = await rt.channelCall('state', {})
  assert.equal(state.ok, true, JSON.stringify(state).slice(0, 300))
  const viewBot = state.value.bots.find(entry => entry.id === 'b1')
  assert.equal('archivePath' in viewBot, false)
  assert.equal('archivePaths' in viewBot, false)
  assert.equal('archiving' in viewBot, false, 'the transient archive guard stays host-only')
  rt.save = origSave
})

test('a hashed memory folder counts as memory when the Bot id is not a plain folder name', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  const bat = { ...rt.state.bots.b1, id: 'b.1' }
  rt.state.bots['b.1'] = bat
  assert.equal((await rt.channelCall('memory-add', { botId: 'b.1', scope: 'own', text: 'CANARY_MEM_ODD_B1 Keep me' })).ok, true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b.1')), false, 'the folder is hashed, not named after the raw id')
  rt.botMemoryEntryCount = async () => 0
  rt.archiveBotMemory = async () => undefined
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b.1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'the skipped archive of a hashed memory folder is not reported as cleared')
})

test('a delete of a Bot whose memory clear is running is refused as busy, and succeeds afterwards', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.mainBotIds = ['b2']
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Private notes' })).ok, true)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async (...args) => {
    entered()
    await gate
    return origArchive(...args)
  }
  const clearing = rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  await started
  const deleted = await rt.deleteBot('b1').then(() => null, error => error)
  assert.notEqual(deleted, null, 'the delete is refused while the clear runs')
  assert.equal(deleted.code, 'bot/busy')
  assert.match(deleted.message, /being cleared/)
  assert.ok(rt.state.bots.b1, 'the Bot stays in the team while the clear runs')
  release()
  const reply = await clearing
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  rt.archiveBotMemory = origArchive
  const archivePath = rt.state.bots.b1.archivePath
  assert.ok(archivePath?.startsWith(join(home, 'memory', 'archive')))
  await rt.deleteBot('b1')
  assert.equal(rt.state.bots.b1, undefined)
  const archived = rt.state.privateArchives.find(entry => entry.id === 'b1')
  assert.ok(archived, 'the deleted private Bot keeps its archive record')
  assert.equal(archived.archivePath, archivePath, 'the latest cleared archive stays the record archivePath')
  assert.ok(archived.archivePaths.includes(archivePath), 'the archive path registered by the clear rides onto the deleted Bot record')
  assert.equal(archived.archiving, undefined, 'the archive root stays open only through the registered path')
})

test('a clear of a Bot that is being deleted is refused as busy', async (t) => {
  const h = openMemoryHost(t)
  const { rt } = h
  await rt.load()
  rt.deletingBots.add('b1')
  try {
    const refused = await rt.channelCall('clear-bot-history', { botId: 'b1' })
    assert.equal(refused.ok, false, JSON.stringify(refused))
    assert.equal(refused.error.code, 'bot/busy')
    assert.match(refused.error.message, /being deleted/)
  } finally {
    rt.deletingBots.delete('b1')
  }
})

test('a memory archive whose Bot left state.bots registers its path on the private archive record', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.mainBotIds = ['b2']
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_MEM_OWN_B1 Private notes' })).ok, true)
  const movedPath = join(home, 'memory', 'archive', 'b1-detached')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => {
    delete rt.state.bots.b1
    rt.state.privateArchives = [{ id: 'b1', name: 'Chief', sessionIds: ['dm-2'], archiving: true }]
    return movedPath
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  const archived = rt.state.privateArchives.find(entry => entry.id === 'b1')
  assert.equal(archived.archivePath, movedPath, 'the moved memory path registers on the private archive record')
  assert.deepEqual(archived.archivePaths, [movedPath])
  assert.equal(archived.archiving, undefined, 'the archive root reopens now that the path is registered')
  assert.equal(rt.state.bots.b1, undefined, 'no detached Bot record is written back')
})

test('history drops pre-archive rows that surface after the archive row in a second log', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_HIST_LEGACY private period note' })).ok, true)
  rt.state.bots.b1.private = false
  assert.equal((await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_HIST_SHARED public note' })).ok, true)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'journal.jsonl')), true, 'the earlier private period left its own log')

  // An archive row for this memory, then enough newer rows of another scope to
  // push the archive row past the first reverse chunk of the shared log, so the
  // second log is read while the cutoff is not known yet.
  const at = Date.now()
  const rows = [{ id: 'hist-arc-1', time: new Date(at + 1000).toISOString(), op: 'archive', scope: 'bot:b1', actor: 'user', actorName: 'user' }]
  for (let index = 0; index < 600; index += 1) {
    rows.push({ id: `hist-filler-${index}`, time: new Date(at + 2000 + index).toISOString(), op: 'add', scope: 'bot:b2', actor: 'user', actorName: 'user', after: `- filler note ${index} with enough text to weigh the log down` })
  }
  appendFileSync(join(home, 'memory', 'journal.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')

  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_HIST_LEGACY')), false, 'the archived memory own-log rows leave the page')
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_HIST_SHARED')), false, 'the archived memory shared-log rows leave the page')
})

test('a non-private Bot can remember again a fact removed before its memory was cleared', async (t) => {
  const h = openMemoryHost(t)
  const { rt } = h
  await rt.load()
  const tool = (name, args, sessionId) => rt.teamTools.find(entry => entry.name === name).execute(args, { agent: { id: sessionId } })
  await tool('bot_remember', { text: 'CANARY_READD_FACT Prefers window seats' }, 'dm-2')
  await tool('bot_forget', { entry: 'CANARY_READD_FACT' }, 'dm-2')
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  const freshId = reply.value.sessionId
  const saved = await tool('bot_remember', { text: 'CANARY_READD_FACT Prefers window seats' }, freshId)
  assert.match(saved, /Saved to/, 'the cleared memory accepts the fact again instead of citing a pre-clear removal')
  const view = await rt.channelCall('memory-view', { botId: 'b1' })
  assert.ok(view.value.entries.some(entry => entry.text.includes('CANARY_READD_FACT')))
})

test('an updateBot racing the start of a clear is refused before mutating the Bot', async (t) => {
  const h = openMemoryHost(t)
  const { rt } = h
  await rt.load()
  let parked
  const parkedPromise = new Promise(resolve => { parked = resolve })
  let releaseUpdate
  const updateGate = new Promise(resolve => { releaseUpdate = resolve })
  let clearReached
  const clearStarted = new Promise(resolve => { clearReached = resolve })
  let releaseClear
  const clearGate = new Promise(resolve => { releaseClear = resolve })
  // updateBot parks at its in-loop privacy check; the clear parks at its own
  // resolveAgent so the bot-level marker is set while the session markers are not.
  const origPrivacy = rt.checkPrivacyChange
  let updateParked = false
  rt.checkPrivacyChange = async () => {
    if (!updateParked) {
      updateParked = true
      parked()
      await updateGate
    }
    // The privacy verdict is not this test's subject: the racing clear is.
    return () => undefined
  }
  t.after(() => { rt.checkPrivacyChange = origPrivacy })
  let clearInitiated = false
  const origLoad = rt.load
  rt.load = async (...args) => {
    if (clearInitiated) {
      clearReached()
      await clearGate
    }
    return origLoad.apply(rt, args)
  }
  t.after(() => { rt.load = origLoad })
  const updating = rt.updateBot('b2', { private: true, name: 'Renamed' }).then(() => undefined, error => error)
  await parkedPromise
  clearInitiated = true
  const clearing = rt.clearBotHistory('b2').then(() => undefined, error => error)
  await clearStarted
  // The Bot-level marker is set while the session markers are not: the refused
  // update must not leave its half-applied fields behind for the clear to save.
  releaseUpdate()
  const updateError = await updating
  assert.equal(updateError?.code, 'bot/busy', 'updateError=' + String(updateError))
  assert.notEqual(rt.state.bots.b2.name, 'Renamed', 'the refused update leaves no half-applied name')
  assert.equal(rt.state.bots.b2.private, undefined)
  assert.equal(rt.state.bots.b2.mentionNames, undefined)
  releaseClear()
  const clearError = await clearing
  if (clearError instanceof Error) throw clearError
})
