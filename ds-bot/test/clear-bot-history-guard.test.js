// Regression tests for the private-bot archive guard of a memory clear: the guard
// is only armed when there is a memory to move, the privacy state is fixed at
// entry so a concurrent flip to public cannot strand the guard or the archive
// path, and a cutoff row that fails to append is queued and flushed by the next
// recovery instead of being lost.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { baseTeam, dmEvents, openHost, seedArtifacts } from './clear-bot-history-helpers.js'

function openMemoryHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    beforeApply: seedArtifacts,
    ...options,
  })
}

const addOwnMemory = async (rt, text) => {
  const reply = await rt.channelCall('memory-add', { botId: 'b1', scope: 'own', text })
  assert.equal(reply.ok, true, JSON.stringify(reply))
}

test('a private Bot without a memory never arms the archive guard', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory to move')
  const saves = []
  const origSave = rt.save
  rt.save = (...args) => {
    saves.push(rt.state?.bots?.b1?.archiving === true)
    return origSave.apply(rt, args)
  }
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  rt.save = origSave
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, true, 'nothing to clear counts as cleared')
  assert.ok(!saves.includes(true), `no save may persist the guard without a memory: ${JSON.stringify(saves)}`)
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archiving, undefined, 'the stale guard never reaches disk')
})

test('a guard whose second save fails is retried instead of diverging from the disk', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  await addOwnMemory(rt, 'CANARY_GUARD_MEM Keep my tea preferences')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => { throw new Error('rename failed') }
  // Fail exactly one save after the guard save: the finally-block save that should
  // converge the disk back to the guard-free memory.
  const origSave = rt.save
  let sawGuardSave = false
  let failedOnce = false
  rt.save = (...args) => {
    const guardOn = rt.state?.bots?.b1?.archiving === true
    if (guardOn) sawGuardSave = true
    else if (sawGuardSave && !failedOnce) {
      failedOnce = true
      return Promise.reject(new Error('lock lost'))
    }
    return origSave.apply(rt, args)
  }
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  rt.save = origSave
  rt.archiveBotMemory = origArchive
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, false, 'the memory did not move')
  assert.ok(failedOnce, 'the test exercised the failed second save')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archiving, undefined, 'the retry converges the disk to memory')
})

test('a private Bot flipped public mid-archive still registers the archive and drops the guard', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  await addOwnMemory(rt, 'CANARY_FLIP_MEM Prefers tea over coffee')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async (...args) => {
    rt.state.bots.b1.private = false
    return origArchive.apply(rt, args)
  }
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  rt.archiveBotMemory = origArchive
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, true, JSON.stringify(reply))
  const registered = rt.state.bots.b1?.archivePath ?? (rt.state.privateArchives ?? []).find(entry => entry.id === 'b1')?.archivePath
  assert.ok(registered?.startsWith(join(home, 'memory', 'archive')), 'the moved archive is registered somewhere reachable')
  assert.equal(rt.state.bots.b1?.archiving, undefined, 'the guard is dropped after the move')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archiving, undefined, 'the guard does not survive on disk')
})

test('a cutoff row that fails to append is queued and flushed by the next recovery', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_ROW_MEM Ships on Fridays')
  // The shared journal cannot be appended to: a directory sits where the file goes.
  const journalPath = join(home, 'memory', 'journal.jsonl')
  rmSync(journalPath, { force: true })
  mkdirSync(journalPath, { recursive: true })
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, true, 'the memory itself did move')
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  assert.equal(existsSync(pendingPath), true, 'the cutoff row is queued for retry')
  assert.deepEqual(readdirSync(join(home, 'memory')).filter(name => name.endsWith('.tmp')), [], 'the atomic queue write leaves no temp file')
  const queued = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.equal(queued.length, 1)
  assert.equal(queued[0].op, 'archive')
  assert.equal(queued[0].scope, 'bot:b1')
  rmSync(journalPath, { recursive: true, force: true })
  // The next archive run recovers first: the queued row lands even though the
  // memory directory is long gone.
  const again = await rt.archiveBotMemory('b1')
  assert.equal(again, undefined, 'the second archive finds nothing to move')
  const rows = readFileSync(join(home, 'memory', 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const landed = rows.filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landed.length, 1, 'the queued cutoff row is written by the recovery')
  assert.equal(existsSync(pendingPath), false, 'the queue is empty once the row landed')
})

test('a queued cutoff row survives a restart: the new host flushes it once on startup', async (t) => {
  const h = openMemoryHost(t, { keep: true })
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_ROW_MEM Ships on Fridays')
  const journalPath = join(home, 'memory', 'journal.jsonl')
  rmSync(journalPath, { force: true })
  mkdirSync(journalPath, { recursive: true })
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, true, 'the memory itself did move')
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  assert.equal(existsSync(pendingPath), true, 'the cutoff row is queued for retry')
  rmSync(journalPath, { recursive: true, force: true })
  await h.dispose()
  openMemoryHost(t, { home, beforeApply: undefined })
  const deadline = Date.now() + 5_000
  while (existsSync(pendingPath) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(existsSync(pendingPath), false, 'the restart flushed the queued row')
  const rows = readFileSync(join(home, 'memory', 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const landed = rows.filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landed.length, 1, 'the restart writes the queued cutoff row exactly once')
})

test('a damaged pending archive-rows file is preserved and reported instead of cached as empty', async (t) => {
  const h = openMemoryHost(t, {
    beforeApply: home => {
      seedArtifacts(home)
      mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
      writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n', 'utf8')
      writeFileSync(join(home, 'memory', 'archive-rows-pending.json'), '[{"id":"broken","op":"arch')
    },
  })
  const { rt, home, warnings } = h
  await rt.load()
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  const damaged = readFileSync(pendingPath, 'utf8')
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, false, 'the unreadable queue blocks the archive instead of dropping the cutoff rows')
  assert.equal(readFileSync(pendingPath, 'utf8'), damaged, 'the damaged file is left untouched for the user to repair')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), true, 'the memory stays in place until the queue can be read')
  const deadline = Date.now() + 5_000
  while (!warnings.some(line => line.includes('archive-rows-pending.json')) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.ok(warnings.some(line => line.includes('unreadable memory file') && line.includes('archive-rows-pending.json')), warnings.join('\n'))

  writeFileSync(pendingPath, JSON.stringify([{ id: 'row-1', time: '2026-01-01T00:00:00.000Z', op: 'archive', scope: 'bot:b1', actor: 'user', actorName: 'user' }]))
  await rt.archiveBotMemory('b1')
  const landed = readFileSync(join(home, 'memory', 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.id === 'row-1')
  assert.equal(landed.length, 1, 'once the file is repaired the queued row lands on the next recovery')
  assert.equal(existsSync(pendingPath), false, 'the repaired queue file is removed after the row lands')
})
