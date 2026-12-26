import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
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
