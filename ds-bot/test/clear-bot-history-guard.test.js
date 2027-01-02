// Regression tests for the private-bot archive guard of a memory clear: the guard
// is only armed when there is a memory to move, the privacy state is fixed at
// entry so a concurrent flip to public cannot strand the guard or the archive
// path, and a cutoff row that fails to append is queued and flushed by the next
// recovery instead of being lost.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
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

test('a private Bot without a memory still arms the archive guard and drops it after the empty archive', async (t) => {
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
  assert.ok(saves.includes(true), `the guard is persisted before archiveBotMemory can race a new memory: ${JSON.stringify(saves)}`)
  assert.equal(saves[saves.length - 1], false, 'the final save drops the guard again')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archiving, undefined, 'the guard does not survive on disk')
})

test('a private Bot with no memory yet persists the guard before archiveBotMemory and registers a raced move', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory directory at the probe')
  const movedPath = join(home, 'memory', 'archive', 'b1-raced')
  let diskGuardAtArchive
  rt.archiveBotMemory = async () => {
    // A concurrent writer creates the memory directory after the hadMemory probe.
    mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n')
    diskGuardAtArchive = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.b1.archiving
    mkdirSync(movedPath, { recursive: true })
    return movedPath
  }
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(diskGuardAtArchive, true, 'bot.archiving is on disk before the archive runs')
  assert.equal(reply.memoryCleared, true)
  assert.equal(rt.state.bots.b1.archivePath, movedPath, 'the raced move is registered on the Bot')
  assert.ok(rt.state.bots.b1.archivePaths.includes(movedPath))
  assert.equal(rt.state.bots.b1.archiving, undefined, 'the guard is dropped once the path is registered')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archiving, undefined, 'the guard does not survive on disk')
  assert.equal(disk.bots.b1.archivePath, movedPath)
})

test('a memory archive still returns and registers the moved path when snapshot pruning fails after the rename', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  await addOwnMemory(rt, 'CANARY_PRUNE_MEM Keep my notes')
  const origPrune = rt.pruneLocalAgentSessions
  rt.pruneLocalAgentSessions = () => { throw new Error('prune boom') }
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  rt.pruneLocalAgentSessions = origPrune
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, true, 'the move stands even when the post-rename prune throws')
  const archivePath = rt.state.bots.b1.archivePath
  assert.ok(archivePath?.startsWith(join(home, 'memory', 'archive')), 'the moved archive path is registered')
  assert.equal(existsSync(join(archivePath, 'MEMORY.md')), true)
  assert.equal(rt.state.bots.b1.archiving, undefined, 'the guard is dropped after the registered move')
  assert.ok(warnings.some(line => line.includes('prune boom')), warnings.join('\n'))
})

test('a cutoff row whose pending queue write fails rolls the archive back and reports memoryCleared false', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  await addOwnMemory(rt, 'CANARY_QUEUE_MEM Ships on Fridays')
  // Read the history once so the empty pending queue is cached before the file is blocked.
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  const journalPath = join(home, 'memory', 'journal.jsonl')
  rmSync(journalPath, { force: true })
  mkdirSync(journalPath, { recursive: true })
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  const reply = await rt.clearBotHistory('b1', { clearMemory: true })
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.equal(reply.memoryCleared, false, 'a cutoff that cannot outlive the process is not a cleared memory')
  assert.equal(reply.memoryArchived, false)
  assert.equal(reply.memoryClearFailure, 'in-place')
  assert.equal(rt.state.bots.b1.archivePath, undefined, 'the rolled-back archive is not registered')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true, 'the memory is moved back in place')
  assert.match(readFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), 'utf8'), /CANARY_QUEUE_MEM/)
  assert.equal(readFileSync(join(pendingPath, 'keep.txt'), 'utf8'), 'blocked', 'existing pending content is left untouched')
  assert.deepEqual(readdirSync(join(home, 'memory')).filter(name => name.endsWith('.tmp')), [], 'the failed atomic queue write leaves no temp file')
  assert.ok(warnings.some(line => line.includes('pending memory archive rows not saved')), warnings.join('\n'))
  assert.ok(warnings.some(line => line.includes('the memory stays in place')), warnings.join('\n'))
  assert.equal(warnings.some(line => line.includes('cutoff row is queued for retry')), false, warnings.join('\n'))
  // Once the filesystem recovers, the active memory keeps its history and the retried
  // clear archives and journals its cutoff.
  rmSync(journalPath, { recursive: true, force: true })
  rmSync(pendingPath, { recursive: true, force: true })
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.ok(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_QUEUE_MEM')), 'the active memory keeps its history')
  const beforeRetry = existsSync(journalPath)
    ? readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(row => row.op === 'archive' && row.scope === 'bot:b1')
    : []
  assert.equal(beforeRetry.length, 0, 'the rolled-back archive left no cutoff row behind')
  const retry = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(retry.ok, true, JSON.stringify(retry).slice(0, 300))
  assert.equal(retry.value.memoryCleared, true)
  const rows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const landed = rows.filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landed.length, 1, 'the retried clear journals its cutoff row')
  assert.equal(existsSync(pendingPath), false, 'no pending file remains after the row lands')
  const after = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.value.rows.some(row => String(row.text ?? '').includes('CANARY_QUEUE_MEM')), false)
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
  assert.equal(warnings.some(line => line.includes('cutoff row is queued for retry')), false, `no false queued log when the archive did not run: ${warnings.join('\n')}`)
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

test('a private Bot without a memory reports memoryCleared true even when the guard save fails', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory to move')
  let archiveCalls = 0
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = (...args) => {
    archiveCalls += 1
    return origArchive.apply(rt, args)
  }
  const origSave = rt.save
  let failedGuard = false
  rt.save = (opts) => {
    // The commit save carries a stage; the next required save is the archive guard.
    if (opts?.required === true && opts.stage === undefined && !failedGuard) {
      failedGuard = true
      return Promise.reject(new Error('lock lost'))
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.save = origSave
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(failedGuard, true, 'the test exercised the failed guard save')
  assert.equal(reply.value.memoryCleared, true, 'a Bot with no memory has nothing left uncleared')
  assert.equal(archiveCalls, 0, 'the archive does not run without its privacy guard')
  assert.equal(rt.state.bots.b1.archiving, undefined)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  assert.ok(warnings.some(line => line.includes('archive guard for') && line.includes('there is no memory to move')), warnings.join('\n'))
})

test('a cutoff row survives a pending queue file damaged after it was cached, and history and restore honor it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_CUTOFF_DAMAGED Prefers tea')
  const journalPath = join(home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow, 'the add row is in the shared log')
  // Cache the empty pending queue before the log is blocked and the queue file damaged.
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  const damaged = '[{"id":"broken","op":"arch'
  writeFileSync(pendingPath, damaged, 'utf8')

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true, 'the memory moved and the cutoff row was durably requeued')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
  const backups = readdirSync(join(home, 'memory')).filter(name => name.startsWith('archive-rows-pending.json.corrupt-'))
  assert.equal(backups.length, 1, 'the damaged queue file is kept aside as evidence')
  assert.equal(readFileSync(join(home, 'memory', backups[0]), 'utf8'), damaged)
  const queued = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.equal(queued.length, 1, 'the rebuilt queue holds the cutoff row')
  assert.equal(queued[0].op, 'archive')
  assert.equal(queued[0].scope, 'bot:b1')
  assert.ok(warnings.some(line => line.includes('damaged pending memory archive rows file kept as')), warnings.join('\n'))
  assert.ok(warnings.some(line => line.includes('cutoff row is queued for retry')), warnings.join('\n'))
  assert.equal(warnings.some(line => line.includes('held in memory only')), false, warnings.join('\n'))

  // While the log still refuses the append, the pending cutoff ends the archived memory.
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === addRow.id), false, 'pre-clear records leave the history')
  assert.equal(history.value.rows.some(row => String(row.text ?? '').includes('CANARY_CUTOFF_DAMAGED')), false)
  const restore = await rt.channelCall('memory-restore', { botId: 'b1', id: addRow.id })
  assert.equal(restore.ok, false)
  assert.match(restore.error.message, /An archived memory cannot be restored from the change log\./)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'a refused restore does not recreate the memory')

  chmodSync(journalPath, 0o644)
  const after = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(pendingPath), false, 'the queued cutoff row lands once the log accepts writes')
  assert.equal(after.value.rows.some(row => row.id === addRow.id), false)
  const landed = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landed.length, 1)
})

test('a cutoff row that cannot be saved rolls the archive back and never logs a false queue success', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_CUTOFF_HELD Prefers tea')
  const journalPath = join(home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')

  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'a memory whose cutoff only lives in memory was not safely cleared')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true, 'the memory stays in place')
  assert.equal(readFileSync(join(pendingPath, 'keep.txt'), 'utf8'), 'blocked', 'the blocking content is left untouched')
  assert.ok(warnings.some(line => line.includes('the memory stays in place')), warnings.join('\n'))
  assert.equal(warnings.some(line => line.includes('cutoff row is queued for retry')), false, `no false queued log: ${warnings.join('\n')}`)

  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === addRow.id), true, 'the rolled-back memory keeps its history')
  const landedBefore = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landedBefore.length, 0, 'a rolled-back archive leaves no cutoff row behind')

  rmSync(pendingPath, { recursive: true, force: true })
  chmodSync(journalPath, 0o644)
  const retry = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(retry.ok, true, JSON.stringify(retry).slice(0, 300))
  assert.equal(retry.value.memoryCleared, true)
  const after = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.value.rows.some(row => row.id === addRow.id), false)
  const restore = await rt.channelCall('memory-restore', { botId: 'b1', id: addRow.id })
  assert.equal(restore.ok, false)
  assert.match(restore.error.message, /An archived memory cannot be restored from the change log\./)
  const landed = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.op === 'archive' && row.scope === 'bot:b1')
  assert.equal(landed.length, 1)
})

test('a cutoff that cannot be moved back reports memoryCleared false and keeps the held row for this process', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_CUTOFF_ROLLBACK Prefers tea')
  const journalPath = join(home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  // Occupy the original memory path after the rename so the rollback cannot move it back.
  const origPrune = rt.pruneLocalAgentSessions
  let blocked = false
  rt.pruneLocalAgentSessions = (...args) => {
    if (!blocked) {
      blocked = true
      mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
      writeFileSync(join(home, 'memory', 'bots', 'b1', 'keep.txt'), 'blocker')
    }
    return origPrune?.apply(rt, args)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.pruneLocalAgentSessions = origPrune
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'a lost cutoff is never reported as cleared')
  assert.equal(reply.value.memoryArchived, true, 'the memory moved to the archive even though the clear reports partial')
  assert.equal(reply.value.memoryClearFailure, 'cutoff')
  assert.ok(warnings.some(line => line.includes('held in memory only')), warnings.join('\n'))
  assert.equal(readFileSync(join(pendingPath, 'keep.txt'), 'utf8'), 'blocked')
  assert.equal(readFileSync(join(home, 'memory', 'bots', 'b1', 'keep.txt'), 'utf8'), 'blocker', 'the original path cannot be restored')
  const archives = readdirSync(join(home, 'memory', 'archive')).filter(name => name.startsWith('b1-'))
  assert.equal(archives.length, 1, 'the memory moved instead of rolling back')
  assert.equal(existsSync(join(home, 'memory', 'archive', archives[0], 'MEMORY.md')), true)
  // The held cutoff still hides the cleared memory's history in this process.
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === addRow.id), false, 'the held cutoff hides pre-clear rows')
})

test('a no-memory private Bot whose guard save fails reports not cleared when a concurrent writer creates memory', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory at the probe')
  const origSave = rt.save
  let failedGuard = false
  rt.save = (opts) => {
    if (opts?.required === true && opts.stage === undefined && !failedGuard) {
      failedGuard = true
      mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
      writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n\n- CANARY_RACED_MEM created behind the guard\n', 'utf8')
      return Promise.reject(new Error('lock lost'))
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.save = origSave
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(failedGuard, true, 'the test exercised the failed guard save')
  assert.equal(reply.value.memoryCleared, false, 'the raced memory is still in place and must not be reported cleared')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true)
  assert.ok(warnings.some(line => line.includes('archive guard for')), warnings.join('\n'))
})

test('concurrent memory archives for two Bots queue both cutoff rows when the log refuses appends', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_TWO_BOTS_B1 Prefers tea')
  assert.equal((await rt.channelCall('memory-add', { botId: 'b2', scope: 'own', text: 'CANARY_TWO_BOTS_B2 Writes docs' })).ok, true)
  const journalPath = join(home, 'memory', 'journal.jsonl')
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const [first, second] = await Promise.all([
    rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true }),
    rt.channelCall('clear-bot-history', { botId: 'b2', clearMemory: true }),
  ])
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300))
  assert.equal(second.ok, true, JSON.stringify(second).slice(0, 300))
  assert.equal(first.value.memoryCleared, true)
  assert.equal(second.value.memoryCleared, true)
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  const queued = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.deepEqual(queued.map(row => row.scope).sort(), ['bot:b1', 'bot:b2'], 'both cutoff rows are queued together')
  chmodSync(journalPath, 0o644)
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(existsSync(pendingPath), false, 'both queued rows land on the next recovery')
  const landed = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.op === 'archive')
  assert.deepEqual(landed.map(row => row.scope).sort(), ['bot:b1', 'bot:b2'])
})

test('a cutoff row already appended to the journal keeps the archive and reports not cleared', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_CUTOFF_APPENDED Prefers tea')
  const journalPath = join(home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  // Cache the empty pending queue before blocking it.
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  const pendingPath = join(home, 'memory', 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  // The journal append succeeds, then the lease check right after it fails.
  rt.teamWriteLease = () => 'lease-1'
  rt.assertTeamWriteLease = (lease, context) => {
    if (context !== 'memory/journal' || !existsSync(journalPath)) return
    let hasArchive = false
    try { hasArchive = readFileSync(journalPath, 'utf8').includes('"op":"archive"') } catch {}
    if (hasArchive) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'the failed journal write is reported as not cleared')
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'journal')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'the archive is kept instead of rolling back under the journal row')
  const archives = readdirSync(join(home, 'memory', 'archive')).filter(name => name.startsWith('b1-'))
  assert.equal(archives.length, 1)
  assert.equal(existsSync(join(home, 'memory', 'archive', archives[0], 'MEMORY.md')), true)
  const rows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(rows.filter(row => row.op === 'archive' && row.scope === 'bot:b1').length, 1)
  assert.ok(warnings.some(line => line.includes('already in the change log')), warnings.join('\n'))
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === addRow.id), false)
  const restore = await rt.channelCall('memory-restore', { botId: 'b1', id: addRow.id })
  assert.equal(restore.ok, false)
  assert.match(restore.error.message, /An archived memory cannot be restored from the change log\./)
})

test('a failed memory clear restores memoryClearGeneration and rewakes reviews', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_GEN_RESTORE Keep me')
  rt.state.bots.b1.memoryClearGeneration = 4
  const woke = []
  const origRewake = rt.rewakeMemoryReviews
  rt.rewakeMemoryReviews = (botId) => { woke.push(botId); return origRewake?.call(rt, botId) }
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => { throw new Error('disk gone') }
  const first = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.memoryCleared, false)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, 4, 'the review fence is restored when the memory stays in place')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.b1.memoryClearGeneration, 4, 'the restored fence is saved')
  assert.deepEqual(woke, ['b1'], 'the fenced reviews are woken again')
  delete rt.state.bots.b1.memoryClearGeneration
  const second = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.value.memoryCleared, false)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, undefined, 'an absent generation is restored as absent')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal('memoryClearGeneration' in disk.bots.b1, false)
  rt.archiveBotMemory = origArchive
  rt.rewakeMemoryReviews = origRewake
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true)
})

test('a memory clear with nothing to archive does not fence or lose task reviews', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.memoryClearGeneration = 3
  const woke = []
  const origRewake = rt.rewakeMemoryReviews
  rt.rewakeMemoryReviews = (botId) => { woke.push(botId); return origRewake?.call(rt, botId) }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.rewakeMemoryReviews = origRewake
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true, 'there was no memory to clear')
  assert.equal(reply.value.memoryArchived, false)
  assert.equal(rt.state.bots.b1.memoryClearGeneration, 3, 'a clear with no memory does not keep the review fence')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).bots.b1.memoryClearGeneration, 3)
  assert.deepEqual(woke, ['b1'])
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
})

test('a rollback that lost its write lease leaves the queue untouched and reports not cleared', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_LEASE_ROLLBACK Prefers tea')
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  // Cache the empty queue first, then pre-seed a real pending file and block writes.
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  const pendingBytes = JSON.stringify([{ id: 'keep-pending', op: 'archive', scope: 'bot:b99', time: '2026-12-30T00:00:00.000Z' }])
  writeFileSync(pendingPath, pendingBytes, 'utf8')
  chmodSync(journalPath, 0o444)
  chmodSync(memoryDir, 0o555)
  t.after(() => {
    try { chmodSync(memoryDir, 0o755) } catch {}
    try { chmodSync(journalPath, 0o644) } catch {}
  })
  rt.teamWriteLease = () => 'lease-1'
  rt.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/rollback') throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  chmodSync(memoryDir, 0o755)
  chmodSync(journalPath, 0o644)
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'cutoff')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'the archive is kept when the lease is gone')
  const archives = readdirSync(join(home, 'memory', 'archive')).filter(name => name.startsWith('b1-'))
  assert.equal(archives.length, 1)
  assert.equal(readFileSync(pendingPath, 'utf8'), pendingBytes, 'the pre-seeded queue file is byte-for-byte untouched without the lease')
  assert.deepEqual(readdirSync(memoryDir).filter(name => name.endsWith('.tmp') || name.includes('.corrupt-')), [], 'no queue temp or backup file is made')
  assert.ok(warnings.some(line => line.includes('cannot be rolled back after losing the write lease')), warnings.join('\n'))
})

test('a crash after the rollback rename leaves an intent that recovery finishes without hiding the memory', async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_MEM Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()

  // Crash state 1: the memory directory is already back, the queue still holds the
  // rollback row, and the rollback intent is on disk.
  const pendingPath = join(first.home, 'memory', 'archive-rows-pending.json')
  const intentDir = join(first.home, 'memory', 'archive-rollbacks')
  const future = new Date(Date.now() + 60_000).toISOString()
  const futureNext = new Date(Date.now() + 61_000).toISOString()
  mkdirSync(intentDir, { recursive: true })
  writeFileSync(join(intentDir, 'arc-row-1.json'), JSON.stringify({ id: 'arc-row-1', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  writeFileSync(pendingPath, JSON.stringify([
    { id: 'arc-row-1', op: 'archive', scope: 'bot:b1', time: future },
    { id: 'arc-row-2', op: 'archive', scope: 'bot:b2', time: futureNext },
  ]))
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.ok(history.value.rows.some(row => row.id === addRow.id), 'the active memory keeps its history')
  assert.equal(existsSync(join(intentDir, 'arc-row-1.json')), false, 'the intent is cleared')
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.op === 'archive' && row.scope === 'bot:b1'), false, 'the rolled-back cutoff is not journaled')
  assert.equal(journalRows.some(row => row.op === 'archive' && row.scope === 'bot:b2'), true, 'other queued cutoff rows still land')
  const restore = await rt2.channelCall('memory-restore', { botId: 'b1', id: addRow.id })
  assert.equal(restore.ok, true, JSON.stringify(restore).slice(0, 300))
})

test('a crash after writing the rollback intent moves the archived memory back on recovery', async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_MOVE Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()

  // Crash state 2: intent written, memory still in the archive, queue row pending.
  const botsDir = join(first.home, 'memory', 'bots')
  const archiveDir = join(first.home, 'memory', 'archive', 'b1-rolled')
  mkdirSync(join(first.home, 'memory', 'archive'), { recursive: true })
  renameSync(join(botsDir, 'b1'), archiveDir)
  const intentDir = join(first.home, 'memory', 'archive-rollbacks')
  const future = new Date(Date.now() + 60_000).toISOString()
  mkdirSync(intentDir, { recursive: true })
  writeFileSync(join(intentDir, 'arc-row-3.json'), JSON.stringify({ id: 'arc-row-3', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  writeFileSync(join(first.home, 'memory', 'archive-rows-pending.json'), JSON.stringify([
    { id: 'arc-row-3', op: 'archive', scope: 'bot:b1', time: future },
  ]))
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(existsSync(join(first.home, 'memory', 'bots', 'b1', 'MEMORY.md')), true, 'the memory moved back')
  assert.equal(existsSync(archiveDir), false)
  assert.ok(history.value.rows.some(row => row.id === addRow.id), 'the recovered memory keeps its history')
  assert.equal(existsSync(join(intentDir, 'arc-row-3.json')), false)
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-row-3'), false)
})

test('a concurrently created memory archived without a cutoff is not reported cleared', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory at the probe')
  const racedPath = join(home, 'memory', 'archive', 'b1-raced')
  mkdirSync(racedPath, { recursive: true })
  writeFileSync(join(racedPath, 'MEMORY.md'), '# Memory\n')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async (botId, options) => {
    mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n\n- RACED_CREATED\n')
    options?.onCutoffLost?.({ id: 'raced-row', op: 'archive' }, 'pending')
    return racedPath
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'a raced memory archived without a durable cutoff is not cleared')
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'cutoff')
})

test('a rollback intent whose confirmation fails is withdrawn before giving up', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_INTENT_WITHDRAW Prefers tea')
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  rt.teamWriteLease = () => 'lease-1'
  let rollbackAsserts = 0
  rt.assertTeamWriteLease = (lease, context) => {
    if (context.startsWith('memory/archive/rollback')) {
      rollbackAsserts += 1
      // count 1: rollback pre-check, 2: intent before write, 3: intent after write
      if (rollbackAsserts === 3) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
    }
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'cutoff')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  const intents = existsSync(intentDir) ? readdirSync(intentDir).filter(name => name.endsWith('.json')) : []
  assert.deepEqual(intents, [], 'the written intent is withdrawn when its confirmation fails')
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1')), false, 'the memory stays in the archive')
  const archives = readdirSync(join(memoryDir, 'archive')).filter(name => name.startsWith('b1-'))
  assert.equal(archives.length, 1)
  assert.ok(warnings.some(line => line.includes('archive rollback intent')), warnings.join('\n'))
})

test('a private Bot rollback intent hashes its archive folder name', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  rt.state.bots.b1.private = true
  await addOwnMemory(rt, 'CANARY_PRIVATE_INTENT Private note')
  const memoryDir = join(home, 'memory')
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  mkdirSync(join(memoryDir, 'archive-rollbacks'), { recursive: true })
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  chmodSync(memoryDir, 0o555)
  t.after(() => { try { chmodSync(memoryDir, 0o755) } catch {} })
  rt.teamWriteLease = () => 'lease-1'
  let captured
  let rollbackChecks = 0
  rt.assertTeamWriteLease = (lease, context) => {
    if (context !== 'memory/archive/rollback') return
    rollbackChecks += 1
    if (rollbackChecks === 1) return
    const intentDir = join(memoryDir, 'archive-rollbacks')
    for (const name of readdirSync(intentDir)) {
      if (name.endsWith('.json')) captured = readFileSync(join(intentDir, name), 'utf8')
    }
    mkdirSync(join(memoryDir, 'bots', 'b1'), { recursive: true })
    writeFileSync(join(memoryDir, 'bots', 'b1', 'keep.txt'), 'blocker')
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  chmodSync(memoryDir, 0o755)
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(reply.value.memoryArchived, true)
  assert.ok(captured, 'the intent was observed before the rename')
  assert.equal(captured.includes('archive/b1-'), false, 'the private Bot archive folder name is not written')
  assert.equal(captured.includes('Chief'), false)
  const parsed = JSON.parse(captured)
  assert.equal(typeof parsed.archiveHash, 'string', 'the intent carries a hash of the archive folder')
  assert.equal('archive' in parsed, false)
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'keep.txt')), true, 'the blocker kept the memory in the archive')
  const archives = readdirSync(join(memoryDir, 'archive')).filter(name => name.startsWith('b1-'))
  assert.equal(archives.length, 1)
})

test('recovering a rollback intent forgets the in-memory cutoff row of this process', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_INTENT_HELD Keep me')
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  mkdirSync(pendingPath, { recursive: true })
  writeFileSync(join(pendingPath, 'keep.txt'), 'blocked')
  rt.teamWriteLease = () => 'lease-1'
  let rollbackChecks = 0
  let blocked = false
  rt.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/rollback') {
      rollbackChecks += 1
      if (rollbackChecks === 2) {
        // Right before the rename: block the original path so the rename fails.
        mkdirSync(join(memoryDir, 'bots', 'b1'), { recursive: true })
        writeFileSync(join(memoryDir, 'bots', 'b1', 'blocker.txt'), 'blocker')
        blocked = true
      }
      return
    }
    if (blocked && context === 'memory/archive/rollback-intent') {
      throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
    }
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'rollback', 'the uncancelled rollback intent is reported in the result')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  assert.equal(readdirSync(intentDir).filter(name => name.endsWith('.json')).length, 1, 'the intent stays when it cannot be cancelled')
  assert.ok(warnings.some(line => line.includes('could not be cancelled')), warnings.join('\n'))
  // Unblock the original path and let recovery finish the rollback.
  rmSync(join(memoryDir, 'bots', 'b1'), { recursive: true, force: true })
  rmSync(pendingPath, { recursive: true, force: true })
  chmodSync(journalPath, 0o644)
  const history = await rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')), true, 'the archive moved back')
  assert.ok(history.value.rows.some(row => row.id === addRow.id), 'the recovered memory keeps its history')
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.op === 'archive' && row.scope === 'bot:b1'), false, 'the held cutoff row is forgotten, not journaled')
  assert.equal(readdirSync(intentDir).filter(name => name.endsWith('.json')).length, 0)
})

test('an unrecoverable rollback intent does not suppress the still-active cutoff row', async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_UNRECOVERABLE Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  // The memory is archived, but the intent points at an archive folder that is gone and
  // the original path is absent: the pending cutoff must still take effect.
  mkdirSync(join(first.home, 'memory', 'archive'), { recursive: true })
  renameSync(join(first.home, 'memory', 'bots', 'b1'), join(first.home, 'memory', 'archive', 'b1-real'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(first.home, 'memory', 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  writeFileSync(join(intentDir, 'arc-fail.json'), JSON.stringify({ id: 'arc-fail', dir: 'bots/b1', archive: 'archive/missing', time: future }))
  writeFileSync(join(first.home, 'memory', 'archive-rows-pending.json'), JSON.stringify([
    { id: 'arc-fail', op: 'archive', scope: 'bot:b1', time: future },
  ]))
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(history.value.rows.some(row => row.id === addRow.id), false, 'the archived memory pre-clear rows stay hidden')
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-fail'), true, 'the cutoff row lands in the log')
})

test('a public Bot cannot flip private while its chat is being cleared', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_PUBLIC_FLIP Keep me')
  assert.notEqual(rt.state.bots.b1.private, true)
  let releaseArchive
  const archiveGate = new Promise(resolve => { releaseArchive = resolve })
  let enteredArchive
  const archiveStarted = new Promise(resolve => { enteredArchive = resolve })
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async (...args) => {
    enteredArchive()
    await archiveGate
    return origArchive.apply(rt, args)
  }
  const clearing = rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  await archiveStarted
  const flip = await rt.updateBot('b1', { private: true }).then(() => null, error => error)
  assert.equal(flip?.code, 'bot/busy', 'the privacy flip is refused during the clear')
  assert.notEqual(rt.state.bots.b1.private, true)
  releaseArchive()
  const reply = await clearing
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  assert.equal(rt.state.bots.b1.private, undefined)
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false)
})

test('an archive for a Bot flipped private during the move still registers its archive path', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_DIRECT_FLIP Keep me')
  assert.notEqual(rt.state.bots.b1.private, true)
  const movedPath = join(home, 'memory', 'archive', 'b1-flipped')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => {
    mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n')
    mkdirSync(movedPath, { recursive: true })
    rt.state.bots.b1.private = true
    return movedPath
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, true)
  assert.equal(rt.state.bots.b1.private, true)
  assert.equal(rt.state.bots.b1.archivePath, movedPath, 'the moved path is registered on the now-private Bot')
  assert.ok(rt.state.bots.b1.archivePaths.includes(movedPath))
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.bots.b1.archivePath, movedPath)
})

test('a late private archive registration is saved with a required save and reported when it fails', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_LATE_PRIVATE_SAVE Keep me')
  assert.notEqual(rt.state.bots.b1.private, true)
  const movedPath = join(home, 'memory', 'archive', 'b1-late')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => {
    mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n')
    mkdirSync(movedPath, { recursive: true })
    rt.state.bots.b1.private = true
    return movedPath
  }
  const origSave = rt.save
  let failedRegistrationSave = false
  rt.save = (opts) => {
    if (opts?.required === true && opts.stage === undefined && !failedRegistrationSave) {
      failedRegistrationSave = true
      return Promise.reject(new Error('lock lost'))
    }
    return origSave(opts)
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.save = origSave
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(failedRegistrationSave, true, 'the required registration save ran for the late private archive')
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryCleared, false, 'the unsaved late registration is not reported as cleared')
  assert.equal(reply.value.memoryClearFailure, 'registration')
  assert.equal(rt.state.bots.b1.archiving, true, 'the unregistered archive stays closed')
  assert.ok(warnings.some(line => line.includes('cleared memory registration of') && line.includes('not saved: lock lost')), warnings.join('\n'))
})

test('a failing rollback recovery keeps the intent and blocks writes to the memory directory', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_ROLLBACK_BLOCK Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const botsDir = join(memoryDir, 'bots')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(botsDir, 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  writeFileSync(join(intentDir, 'arc-block.json'), JSON.stringify({ id: 'arc-block', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-block', op: 'archive', scope: 'bot:b1', time: future }]))
  // The destination parent rejects the recovery rename.
  chmodSync(botsDir, 0o555)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-block'), false, 'the cutoff row is not journaled while the rollback intent is unresolved')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-block'), 'the pending row is kept')
  assert.equal(existsSync(join(intentDir, 'arc-block.json')), true, 'the intent stays for the next recovery')
  const write = await rt2.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_BLOCKED_MEM should not land' })
  assert.equal(write.ok, false, 'writes to the waiting memory directory are refused')
  assert.equal(existsSync(join(botsDir, 'b1')), false, 'no fresh directory is created over the archived memory')
  chmodSync(botsDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(botsDir, 'b1', 'MEMORY.md')), true, 'the archived memory moved back once the rename could succeed')
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(join(intentDir, 'arc-block.json')), false)
  assert.equal(existsSync(pendingPath), false)
  const finalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(finalRows.some(row => row.id === 'arc-block'), false)
})

test('a memory written while the archive fails does not report memoryCleared true', async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1')), false, 'no memory at the probe')
  const origArchive = rt.archiveBotMemory
  rt.archiveBotMemory = async () => {
    mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
    writeFileSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md'), '# Memory\n\n- CANARY_CONCURRENT_WRITE\n')
    return undefined
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  rt.archiveBotMemory = origArchive
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'the concurrently written memory is still on disk')
  assert.equal(reply.value.memoryArchived, false)
  assert.equal(reply.value.memoryClearFailure, 'in-place')
  assert.equal(existsSync(join(home, 'memory', 'bots', 'b1', 'MEMORY.md')), true)
})

test('a pending archive queue write after losing the lease does not touch the queue file', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_PENDING_LEASE Prefers tea')
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  const pendingBytes = JSON.stringify([{ id: 'keep-pending', op: 'archive', scope: 'bot:b99', time: '2026-12-30T00:00:00.000Z' }])
  writeFileSync(pendingPath, pendingBytes, 'utf8')
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  rt.teamWriteLease = () => 'lease-1'
  let leaseLost = false
  rt.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/pending') {
      leaseLost = true
      throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
    }
    if (leaseLost && context.startsWith('memory/archive/rollback')) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(reply.value.memoryCleared, false, 'the lost lease does not report the memory cleared')
  assert.equal(reply.value.memoryArchived, true)
  assert.equal(reply.value.memoryClearFailure, 'cutoff')
  assert.equal(readFileSync(pendingPath, 'utf8'), pendingBytes, 'the queue file is not overwritten without the lease')
  assert.ok(warnings.some(line => line.includes('pending memory archive rows not saved') && line.includes('lease lost')), warnings.join('\n'))
})

test('a transiently unreadable rollback intent keeps its suppression and pending cutoff', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_EACCES Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-eacces.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-eacces', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-eacces', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(intentPath, 0o000)
  t.after(() => { try { chmodSync(intentPath, 0o644) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-eacces'), false, 'the cutoff is not journaled while the intent cannot be read')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-eacces'), 'the pending row is kept')
  assert.equal(existsSync(intentPath), true, 'the intent file is kept')
  assert.ok(second.warnings.some(line => line.includes('archive rollback intent') && line.includes('could not be read')), second.warnings.join('\n'))
  chmodSync(intentPath, 0o644)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')), true, 'the memory moved back once the intent was readable')
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(intentPath), false)
})

test('an intent file that cannot be unlinked keeps pending rows from being journaled', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_UNLINK Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const badIntent = join(intentDir, 'broken.json')
  writeFileSync(badIntent, '{not json')
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-broken', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(intentDir, 0o555)
  t.after(() => { try { chmodSync(intentDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-broken'), false, 'no pending cutoff is journaled while the intent cannot be removed')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-broken'))
  assert.equal(existsSync(badIntent), true)
  assert.ok(second.warnings.some(line => line.includes('archive rollback intent') && line.includes('could not be removed')), second.warnings.join('\n'))
})

test('an unreadable archive directory does not treat the rollback target as missing', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_INTENT_READDIR Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const archiveDir = join(memoryDir, 'archive')
  mkdirSync(archiveDir, { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(archiveDir, 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const archiveHash = createHash('sha256').update('archive/b1-rolled').digest('hex')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-readdir.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-readdir', dir: 'bots/b1', archiveHash, time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-readdir', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(archiveDir, 0o000)
  t.after(() => { try { chmodSync(archiveDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-readdir'), false, 'the cutoff is not journaled on a transient archive listing error')
  assert.equal(existsSync(intentPath), true, 'the intent file is kept')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-readdir'))
  chmodSync(archiveDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')), true)
})

test('a pending queue write whose lease is lost at the replace fence does not touch the queue file', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_PENDING_FENCE Prefers tea')
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  const pendingBytes = JSON.stringify([{ id: 'keep-pending', op: 'archive', scope: 'bot:b99', time: '2026-12-30T00:00:00.000Z' }])
  writeFileSync(pendingPath, pendingBytes, 'utf8')
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  rt.teamWriteLease = () => 'lease-1'
  let pendingChecks = 0
  let leaseLost = false
  rt.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/pending') {
      pendingChecks += 1
      if (pendingChecks === 3) {
        leaseLost = true
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    }
    if (leaseLost && context.startsWith('memory/archive/rollback')) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(pendingChecks >= 3, true, 'the replace fence checked the lease')
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(readFileSync(pendingPath, 'utf8'), pendingBytes, 'the queue file is not replaced after the fence lost the lease')
  assert.deepEqual(readdirSync(memoryDir).filter(name => name.endsWith('.tmp')), [], 'no temp file remains')
  assert.ok(warnings.some(line => line.includes('pending memory archive rows not saved') && line.includes('lease lost')), warnings.join('\n'))
})

test('recovery queue rewrite respects the write lease fence', async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_RECOVER_LEASE Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-lease.json')
  // The memory is already back in place; only the queue row and intent remain.
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-lease', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-lease', op: 'archive', scope: 'bot:b1', time: future }]))
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  rt2.teamWriteLease = () => 'lease-1'
  rt2.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/pending') throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-lease'), 'the pending row is kept when the queue lease is lost')
  assert.equal(existsSync(intentPath), true, 'the intent is kept for the next recovery')
  assert.ok(second.warnings.some(line => line.includes('pending memory archive rows could not be rewritten after rollback') && line.includes('lease lost')), second.warnings.join('\n'))
  rt2.assertTeamWriteLease = () => {}
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(pendingPath), false)
  assert.equal(existsSync(intentPath), false)
  assert.ok(after.value.rows.some(row => row.id === addRow.id))
})

test('an unreadable archive folder keeps the rollback intent and its cutoff pending', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_ARCHIVE_STAT Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const archiveDir = join(memoryDir, 'archive')
  mkdirSync(archiveDir, { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(archiveDir, 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-stat.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-stat', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-stat', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(archiveDir, 0o000)
  t.after(() => { try { chmodSync(archiveDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-stat'), false, 'the cutoff is not journaled while the archive cannot be stat-ed')
  assert.equal(existsSync(intentPath), true, 'the intent is kept')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-stat'), 'the pending row is kept')
  chmodSync(archiveDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')), true, 'the archived memory moved back once the archive was readable')
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(intentPath), false)
  assert.equal(existsSync(pendingPath), false)
})

test('an unreadable live memory parent keeps the rollback intent instead of journaling over it', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_LIVE_STAT Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-live-stat.json')
  const future = new Date(Date.now() + 60_000).toISOString()
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-live-stat', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-live-stat', op: 'archive', scope: 'bot:b1', time: future }]))
  const botsDir = join(memoryDir, 'bots')
  chmodSync(botsDir, 0o000)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRows.some(row => row.id === 'arc-live-stat'), false, 'the cutoff is not journaled on a transient stat error of the live directory')
  assert.equal(existsSync(intentPath), true, 'the intent is kept')
  assert.ok(JSON.parse(readFileSync(pendingPath, 'utf8')).some(row => row.id === 'arc-live-stat'))
  chmodSync(botsDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the live memory history is visible again once stat works')
  assert.equal(existsSync(intentPath), false)
  assert.equal(existsSync(pendingPath), false)
})

test('a journaled sibling cutoff does not drop the row held by an unresolved rollback intent', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_SIBLING_HOLD Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-sib-hold.json')
  const future = new Date(Date.now() + 60_000).toISOString()
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-sib-hold', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  // b1's cutoff is held by the unresolved intent; b2's journals this round.
  writeFileSync(pendingPath, JSON.stringify([
    { id: 'arc-sib-hold', op: 'archive', scope: 'bot:b1', time: future },
    { id: 'arc-sibling-ok', op: 'archive', scope: 'bot:b2', time: future },
  ]))
  const botsDir = join(memoryDir, 'bots')
  chmodSync(botsDir, 0o000)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.ok(journalRows.some(row => row.id === 'arc-sibling-ok'), 'the sibling cutoff is journaled')
  assert.equal(journalRows.some(row => row.id === 'arc-sib-hold'), false, 'the held cutoff is not journaled while its rollback intent is unresolved')
  assert.equal(existsSync(intentPath), true, 'the intent is kept')
  assert.equal(existsSync(pendingPath), true, 'the pending queue survives the recovery round')
  const kept = existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf8')) : []
  assert.ok(kept.some(row => row.id === 'arc-sib-hold'), 'the held cutoff stays queued after a sibling row journals')
  chmodSync(botsDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(intentPath), false)
  assert.equal(existsSync(pendingPath), false)
})

test('an unreadable memory directory is not reported as empty', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_UNREADABLE_EMPTY Keep me')
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const botsDir = join(memoryDir, 'bots')
  chmodSync(botsDir, 0o000)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  // An unreadable memory is not an empty one: the error must reach the caller.
  await assert.rejects(rt2.botMemoryEmpty('b1'))
  chmodSync(botsDir, 0o755)
  assert.equal(await rt2.botMemoryEmpty('b1'), false, 'the memory counts again once the folder is readable')
})

test('an intent file another host resolved no longer blocks this process', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_CROSS_HOST Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-cross.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-cross', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-cross', op: 'archive', scope: 'bot:b1', time: future }]))
  const botsDir = join(memoryDir, 'bots')
  chmodSync(botsDir, 0o000)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  // Host A holds the intent registered but unresolved: the live parent is unreadable.
  const blocked = await rt2.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_CROSS_HOST_BLOCKED' })
  assert.equal(blocked.ok, false, 'the unresolved rollback intent blocks writes')
  // Another host completes the rollback: memory moves back, the intent file and
  // its pending row are resolved away.
  chmodSync(botsDir, 0o755)
  renameSync(join(memoryDir, 'archive', 'b1-rolled'), join(botsDir, 'b1'))
  unlinkSync(intentPath)
  writeFileSync(pendingPath, JSON.stringify([]))
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const write = await rt2.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_CROSS_HOST_AFTER' })
  assert.equal(write.ok, true, JSON.stringify(write), 'the resolved-away intent no longer blocks writes')
  const queuedAfterResolve = existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf8')).map(row => row.id) : []
  assert.equal(queuedAfterResolve.includes('arc-cross'), false, 'the resolved row never re-queues from a stale copy')
  assert.match(readFileSync(join(botsDir, 'b1', 'MEMORY.md'), 'utf8'), /CANARY_CROSS_HOST_AFTER/)
})

test('a persist keeps rows another host appended to the queue file', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_MULTIHOST Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentPath = join(intentDir, 'arc-mh.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-mh', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([
    { id: 'arc-mh', op: 'archive', scope: 'bot:b1', time: future },
    { id: 'arc-mh-ok', op: 'archive', scope: 'bot:b2', time: future },
  ]))
  const botsDir = join(memoryDir, 'bots')
  chmodSync(botsDir, 0o000)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  // The load round journals arc-mh-ok and persists [arc-mh]: the in-memory mirror
  // no longer matches the file. Another host appends a row of its own.
  appendForeign()
  function appendForeign() {
    writeFileSync(pendingPath, JSON.stringify([...JSON.parse(readFileSync(pendingPath, 'utf8')), { id: 'arc-mh-fg', op: 'archive', scope: 'bot:b2', time: future }]))
  }
  // Round 2 with an unwritable journal: arc-mh-fg cannot journal, so it must still
  // be queued after the persist — the stale mirror must not overwrite it.
  chmodSync(journalPath, 0o000)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  await rt2.channelCall('memory-history', { botId: 'b1' })
  let queued = JSON.parse(readFileSync(pendingPath, 'utf8')).map(row => row.id)
  assert.ok(queued.includes('arc-mh-fg'), 'the foreign row survives the persist (queued=' + queued.join(',') + ')')
  // Round 3 with the journal writable: the stale mirror must not overwrite the
  // foreign row the cache-backed queue read cannot see.
  chmodSync(journalPath, 0o644)
  await rt2.channelCall('memory-history', { botId: 'b1' })
  queued = JSON.parse(readFileSync(pendingPath, 'utf8')).map(row => row.id)
  assert.ok(queued.includes('arc-mh-fg'), 'the foreign row survives the round-3 persist (queued=' + queued.join(',') + ')')
  // The stale queue copy must not journal a cutoff against the memory the other
  // host just restored.
  const journalRowsAfterResolve = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(journalRowsAfterResolve.filter(row => row.id === 'arc-mh' && row.op === 'archive').length, 0, 'the restored memory never gets a cutoff row from the stale queue copy')
  // A fresh host reads the queue file directly: the foreign cutoff journals at last.
  chmodSync(botsDir, 0o755)
  const third = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  await third.rt.load()
  await third.rt.channelCall('memory-history', { botId: 'b1' })
  const journalRows = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.ok(journalRows.some(row => row.id === 'arc-mh-fg'), 'the foreign cutoff journals once a host reads the queue fresh')
  const history = await third.rt.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.match(readFileSync(join(botsDir, 'b1', 'MEMORY.md'), 'utf8'), /CANARY_MULTIHOST/)
  assert.equal(existsSync(intentPath), false, 'the rollback completes once the parent is readable')
})

test('an out-of-root archive path in an intent does not block writes', async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_OUTROOT Keep me')
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(memoryDir, 'archive', 'b1-out'))
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-out.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-out', dir: 'bots/b1', archive: '../../outside/b1-rolled', time: new Date(Date.now() + 60_000).toISOString() }))
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(existsSync(intentPath), false, 'the invalid intent file is dropped')
  const write = await rt2.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_OUTROOT_AFTER' })
  assert.equal(write.ok, true, JSON.stringify(write), 'the invalid intent no longer blocks writes')
  assert.match(readFileSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md'), 'utf8'), /CANARY_OUTROOT_AFTER/)
})

test('an unreadable rollback intent blocks memory writes and stays recoverable', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_UNREADABLE_WRITE Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(memoryDir, 'bots', 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-unreadable.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-unreadable', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-unreadable', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(intentPath, 0o000)
  t.after(() => { try { chmodSync(intentPath, 0o644) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  const write = await rt2.channelCall('memory-add', { botId: 'b1', scope: 'own', text: 'CANARY_SHOULD_NOT_LAND' })
  assert.equal(write.ok, false, 'writes are refused while the rollback target is unknown')
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1')), false, 'no fresh directory is created over the archived memory')
  assert.equal(existsSync(join(memoryDir, 'archive', 'b1-rolled', 'MEMORY.md')), true, 'the archived memory stays for recovery')
  chmodSync(intentPath, 0o644)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')), true, 'the archived memory moved back once the intent was readable')
  assert.match(readFileSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md'), 'utf8'), /CANARY_UNREADABLE_WRITE/)
  assert.equal(existsSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md')) && readFileSync(join(memoryDir, 'bots', 'b1', 'MEMORY.md'), 'utf8').includes('CANARY_SHOULD_NOT_LAND'), false)
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(intentPath), false)
  assert.equal(existsSync(pendingPath), false)
})

test('a clear with clearMemory while a rollback is pending reports it not cleared and the memory returns', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_PENDING_ROLLBACK_CLEAR Keep me')
  const journalPath = join(first.home, 'memory', 'journal.jsonl')
  const addRow = readFileSync(journalPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .find(row => row.op === 'add' && row.scope === 'bot:b1')
  assert.ok(addRow)
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const botsDir = join(memoryDir, 'bots')
  mkdirSync(join(memoryDir, 'archive'), { recursive: true })
  renameSync(join(botsDir, 'b1'), join(memoryDir, 'archive', 'b1-rolled'))
  const future = new Date(Date.now() + 60_000).toISOString()
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-clear.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-clear', dir: 'bots/b1', archive: 'archive/b1-rolled', time: future }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  writeFileSync(pendingPath, JSON.stringify([{ id: 'arc-clear', op: 'archive', scope: 'bot:b1', time: future }]))
  chmodSync(botsDir, 0o555)
  t.after(() => { try { chmodSync(botsDir, 0o755) } catch {} })
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  await rt2.load()
  const reply = await rt2.clearBotHistory('b1', { clearMemory: true })
  assert.equal(reply.memoryCleared, false, 'a pending rollback is not reported as cleared')
  assert.equal(reply.memoryArchived, false)
  assert.equal(reply.memoryClearFailure, 'rollback')
  assert.equal(existsSync(join(memoryDir, 'archive', 'b1-rolled', 'MEMORY.md')), true, 'the archived memory stays for recovery')
  assert.equal(existsSync(intentPath), true)
  assert.equal(existsSync(pendingPath), true)
  chmodSync(botsDir, 0o755)
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(join(botsDir, 'b1', 'MEMORY.md')), true, 'the archived memory returned once the destination was writable')
  assert.match(readFileSync(join(botsDir, 'b1', 'MEMORY.md'), 'utf8'), /CANARY_PENDING_ROLLBACK_CLEAR/)
  assert.ok(after.value.rows.some(row => row.id === addRow.id), 'the restored memory keeps its history')
  assert.equal(existsSync(intentPath), false)
  assert.equal(existsSync(pendingPath), false)
})

test('a damaged pending queue file is not quarantined after the write lease is lost', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const h = openMemoryHost(t)
  const { rt, home } = h
  await rt.load()
  await addOwnMemory(rt, 'CANARY_QUARANTINE_LEASE Keep me')
  assert.equal((await rt.channelCall('memory-history', { botId: 'b1' })).ok, true)
  const memoryDir = join(home, 'memory')
  const journalPath = join(memoryDir, 'journal.jsonl')
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  chmodSync(journalPath, 0o444)
  t.after(() => { try { chmodSync(journalPath, 0o644) } catch {} })
  const damaged = '{not json'
  writeFileSync(pendingPath, damaged, 'utf8')
  rt.teamWriteLease = () => 'lease-1'
  let leaseLost = false
  rt.assertTeamWriteLease = () => {
    if (leaseLost) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const realReadFile = fsp.readFile
  fsp.readFile = async (path, ...rest) => {
    const bytes = await realReadFile(path, ...rest)
    if (path === pendingPath) leaseLost = true
    return bytes
  }
  syncBuiltinESMExports()
  let reply
  try {
    reply = await rt.channelCall('clear-bot-history', { botId: 'b1', clearMemory: true })
  } finally {
    fsp.readFile = realReadFile
    syncBuiltinESMExports()
    try { chmodSync(journalPath, 0o644) } catch {}
  }
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 300))
  assert.equal(reply.value.memoryCleared, false)
  assert.equal(existsSync(pendingPath), true, 'the damaged queue file stays in place when the lease is lost')
  assert.equal(readFileSync(pendingPath, 'utf8'), damaged)
  assert.deepEqual(readdirSync(memoryDir).filter(name => name.includes('.corrupt-')), [], 'no quarantine backup is made without the lease')
})

test('recovery keeps the intent when its pending queue read loses the write lease', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const first = openMemoryHost(t, { keep: true })
  await first.rt.load()
  await addOwnMemory(first.rt, 'CANARY_RECOVER_UNLINK_FENCE Keep me')
  await first.dispose()
  const memoryDir = join(first.home, 'memory')
  const intentDir = join(memoryDir, 'archive-rollbacks')
  mkdirSync(intentDir, { recursive: true })
  const intentPath = join(intentDir, 'arc-unlink-fence.json')
  writeFileSync(intentPath, JSON.stringify({ id: 'arc-unlink-fence', dir: 'bots/b1', archive: 'archive/b1-rolled', time: new Date(Date.now() + 60_000).toISOString() }))
  const pendingPath = join(memoryDir, 'archive-rows-pending.json')
  const second = openMemoryHost(t, { home: first.home, agents: first.agents, beforeApply: undefined })
  const rt2 = second.rt
  rt2.teamWriteLease = () => 'lease-1'
  rt2.assertTeamWriteLease = () => { throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' }) }
  await rt2.load()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(existsSync(intentPath), true, 'load-time recovery is refused once')
  rt2.assertTeamWriteLease = (lease, context) => {
    if (context === 'memory/archive/pending') throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
  }
  const history = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(history.ok, true, JSON.stringify(history).slice(0, 300))
  assert.equal(existsSync(intentPath), true, 'the intent is kept when the lease is lost before its unlink')
  assert.equal(existsSync(pendingPath), false)
  rt2.assertTeamWriteLease = () => {}
  const after = await rt2.channelCall('memory-history', { botId: 'b1' })
  assert.equal(after.ok, true, JSON.stringify(after).slice(0, 300))
  assert.equal(existsSync(intentPath), false, 'the next recovery clears the intent')
})
