// Regression tests for the chat index purge of cleared chats: a read-only window
// must still persist the pending ids (and say so), the caller must hear about ids
// that could not be purged, and a host that crashed between its clear's commit
// and the purge rebuilds the pending set from the retired sessions at load.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CANARY, baseTeam, dmEvents, openHost, readJson } from './clear-bot-history-helpers.js'

function openClearingHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    ...options,
  })
}

const indexRows = (home, sessionId) => {
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session = ?').get(sessionId).n
  } finally {
    db.close()
  }
}

test('a pending rebuild with no session ids still warns when the rebuild fails', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  writeFileSync(join(home, 'chat-index-purge.json'), JSON.stringify({ ids: [], rebuild: true }))
  await rt.searchOwnChat('b1', CANARY)
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  let sabotageError
  try {
    // The index is already open, so openIndex will not recreate the dropped
    // table: the rebuild step then fails while the (empty) deletes stay unaffected.
    db.exec('DROP TABLE tool_lines')
  } catch (error) {
    sabotageError = String(error)
  }
  db.close()
  await rt.purgeChatIndexSessions([])
  assert.ok(warnings.some(line => line.includes('rebuild stays pending')), 'warnings=' + warnings.join(' | ') + ' sabotage=' + (sabotageError ?? 'none') + ' file=' + (existsSync(join(home, 'chat-index-purge.json')) ? readFileSync(join(home, 'chat-index-purge.json'), 'utf8') : 'gone'))
  assert.deepEqual(readJson(join(home, 'chat-index-purge.json')), { ids: [], rebuild: true }, 'the rebuild request stays persisted for the next retry')
})

test('a read-only window persists the pending purge ids and warns instead of dropping them', async (t) => {
  const h = openClearingHost(t)
  const { rt, home, warnings } = h
  await rt.load()
  await rt.searchOwnChat('b1', CANARY)
  assert.ok(indexRows(home, 'dm-1') > 0, 'the index holds the old messages')
  const realReadOnly = rt.readOnly
  rt.readOnly = () => 'another window holds the team'
  t.after(() => { rt.readOnly = realReadOnly })
  const failed = await rt.purgeChatIndexSessions(['dm-1'])
  assert.deepEqual(failed, ['dm-1'])
  assert.ok(warnings.some(line => line.includes('read-only') && line.includes('dm-1')), warnings.join('\n'))
  const pending = readJson(join(home, 'chat-index-purge.json'))
  assert.ok(pending.includes('dm-1'), 'the pending ids must survive the read-only window')
  assert.ok(indexRows(home, 'dm-1') > 0, 'a read-only window deletes nothing')

  rt.readOnly = realReadOnly
  const retried = await rt.purgeChatIndexSessions([])
  assert.deepEqual(retried, [])
  assert.equal(indexRows(home, 'dm-1'), 0, 'the persisted ids are purged once writing returns')
  assert.equal(existsSync(join(home, 'chat-index-purge.json')), false, 'the pending file is cleared with the queue')
})

test('the clear reports purge ids that stay pending instead of swallowing them', async (t) => {
  const h = openClearingHost(t)
  const { rt, warnings } = h
  await rt.load()
  await rt.searchOwnChat('b1', CANARY)
  const origPurge = rt.purgeChatIndexSessions
  rt.purgeChatIndexSessions = async sessionIds => origPurge.call(rt, sessionIds).then(() => ['dm-1'])
  const reply = await rt.clearBotHistory('b1')
  assert.equal(reply.sessionId !== undefined, true)
  assert.ok(warnings.some(line => line.includes('cleared chat index rows of Chief') && line.includes('dm-1')), warnings.join('\n'))
})

test('a host that crashed between its clear commit and the purge rebuilds from the retired sessions at load', async (t) => {
  const first = openClearingHost(t, { keep: true })
  const home = first.home
  await first.rt.load()
  await first.rt.searchOwnChat('b1', CANARY)
  // Simulate the crash window: the clear's transaction is durable (the pointer
  // moved, the old sessions are retired) but the index purge never ran.
  const origPurge = first.rt.purgeChatIndexSessions
  first.rt.purgeChatIndexSessions = async () => []
  await first.rt.clearBotHistory('b1')
  first.rt.purgeChatIndexSessions = origPurge
  assert.ok(indexRows(home, 'dm-1') > 0, 'the crash left the index rows behind')
  assert.deepEqual(first.rt.state.bots.b1.retiredChatSessions, ['dm-2', 'dm-1'])
  await first.dispose()

  const second = openHost(t, { home, keep: true, events: {} })
  await second.rt.load()
  // The retired-session retry is fire-and-forget on the load hook: wait for it.
  const deadline = Date.now() + 15_000
  while ((indexRows(home, 'dm-1') + indexRows(home, 'dm-2')) > 0) {
    if (Date.now() >= deadline) throw new Error('the load did not retry the retired sessions')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const lines = await second.rt.searchOwnChat('b1', CANARY)
  assert.deepEqual(lines.lines, [])
  // The load hooks purge fire-and-forget: the final pending-file rewrite is queued
  // behind the FTS rebuild, so wait for the queue to drain instead of racing it.
  const fileDeadline = Date.now() + 15_000
  while (existsSync(join(home, 'chat-index-purge.json'))) {
    if (Date.now() >= fileDeadline) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(existsSync(join(home, 'chat-index-purge.json')), false)
})

test('a pending file full of stale ids is consumed by the load retry without leaving warnings', async (t) => {
  const h = openClearingHost(t, {
    beforeApply: home => {
      writeFileSync(join(home, 'chat-index-purge.json'), JSON.stringify(['ghost-1', 'ghost-2']))
    },
  })
  const { rt, home, warnings } = h
  await rt.load()
  const deadline = Date.now() + 15_000
  while (existsSync(join(home, 'chat-index-purge.json'))) {
    if (Date.now() >= deadline) throw new Error('the stale pending file was not consumed')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(!warnings.some(line => line.includes('not archived') || line.includes('rebuilding the chat index failed')), warnings.join('\n'))
})

async function waitFor(check, label) {
  const deadline = Date.now() + 15_000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(label)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('a host that takes over as writer retries the retired-session chat index purge', async (t) => {
  const events = { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) }
  const a = openClearingHost(t, { keep: true, events })
  await a.rt.load()
  await a.rt.searchOwnChat('b1', CANARY)
  assert.ok(indexRows(a.home, 'dm-1') > 0 && indexRows(a.home, 'dm-2') > 0, 'the old parts are indexed before the clear')
  const origPurge = a.rt.purgeChatIndexSessions
  a.rt.purgeChatIndexSessions = async () => []
  await a.rt.clearBotHistory('b1')
  a.rt.purgeChatIndexSessions = origPurge
  assert.ok(indexRows(a.home, 'dm-1') > 0, 'the crash window left the index rows behind')
  await a.dispose()

  writeFileSync(join(a.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host' }))
  const b = openClearingHost(t, { home: a.home, keep: true, events: {} })
  await b.rt.load()
  assert.notEqual(b.rt.readOnly(), undefined, 'the second host starts read-only while the lock is held')
  unlinkSync(join(a.home, 'state.lock'))
  await b.rt.refresh()
  assert.equal(b.rt.readOnly(), undefined, 'the second host took over as writer')
  await waitFor(() => indexRows(a.home, 'dm-1') === 0 && indexRows(a.home, 'dm-2') === 0, 'the takeover did not retry the retired-session purge')
  await waitFor(() => !existsSync(join(a.home, 'chat-index-purge.json')), 'the pending purge file was not cleared after takeover')
  const lines = await b.rt.searchOwnChat('b1', CANARY)
  assert.deepEqual(lines.lines, [], 'the cleared lines stay out of the index after takeover')
})

test('a host that takes over as writer consumes a persisted pending chat index purge file', async (t) => {
  const a = openClearingHost(t, { keep: true })
  await a.rt.load()
  await a.rt.searchOwnChat('b1', CANARY)
  assert.ok(indexRows(a.home, 'dm-1') > 0 && indexRows(a.home, 'dm-2') > 0)
  writeFileSync(join(a.home, 'chat-index-purge.json'), JSON.stringify(['dm-1', 'dm-2']))
  await a.dispose()

  writeFileSync(join(a.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host' }))
  const b = openClearingHost(t, { home: a.home, keep: true, events: {} })
  await b.rt.load()
  assert.notEqual(b.rt.readOnly(), undefined, 'the second host starts read-only while the lock is held')
  unlinkSync(join(a.home, 'state.lock'))
  await b.rt.refresh()
  assert.equal(b.rt.readOnly(), undefined, 'the second host took over as writer')
  await waitFor(() => indexRows(a.home, 'dm-1') === 0 && indexRows(a.home, 'dm-2') === 0, 'the takeover did not consume the pending purge ids')
  await waitFor(() => !existsSync(join(a.home, 'chat-index-purge.json')), 'the pending purge file was not cleared after takeover')
})
