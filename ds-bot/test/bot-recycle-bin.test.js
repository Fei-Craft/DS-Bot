import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { teamActions } from '../src/client/team-core/actions.js'
import { KeptPrivateSection } from '../src/client/kept-private.js'
import { collectWorkspaceContext } from '../src/client/live/context-collector.js'
import { BROWSER_ALLOWED } from '../src/shared/browser-endpoints.js'
import { historicalMentionSpans } from '../src/shared/mentions.js'

function startHost(initialState, { home: existingHome, ...config } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-recycle-bin-'))
  if (initialState !== undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(initialState))
  }
  const ctx = fakeContext()
  const archived = []
  const unarchived = []
  const archivedIds = new Set()
  const renamed = []
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }
  ctx.workspaceRegistry = {
    get archivedSessionIds() {
      return [...archivedIds]
    },
    archiveSession: async (sessionId, options) => {
      archived.push({ sessionId, options })
      archivedIds.add(sessionId)
    },
    unarchiveSession: async (sessionId) => {
      unarchived.push(sessionId)
      archivedIds.delete(sessionId)
    },
  }
  ctx.sessionTitle = {
    rename: async (session, title) => {
      renamed.push({ id: session.id, title })
    },
  }
  const rt = createRuntime(ctx, { home, ...config })
  rt.resolveAgent = async id => ({ session: { id }, inbox: { nextStep: [], nextTurn: [] } })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async ({ removeHome = true } = {}) => {
    await ctx.dispose()
    if (removeHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, call, stop, archived, unarchived, archivedIds, renamed }
}

test('deleteBot soft-deletes into state.deletedBots, preserves config/memory/sessions, and restoreBot brings everything back', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-work-'))
  const extraDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-extra-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: 'Lead the team', capabilities: [], packs: [] },
      analyst: {
        id: 'analyst',
        name: 'Research Analyst',
        role: 'Research',
        avatar: { shape: 'fox' },
        color: 'blue',
        instructions: 'Deeply tuned research prompt v12',
        model: 'deepseek/deepseek-chat',
        agentPreset: 'research-preset',
        effort: 'high',
        workDir,
        extraDirs: [extraDir],
        capabilities: ['cap-1'],
        packs: ['pack-1'],
        createdAt: 1700000000000,
        createdBy: 'chief',
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['chief', 'analyst'], admin: 'chief', sessions: { chief: 'r1-chief', analyst: 'r1-analyst' }, log: [], seq: 0 },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(workDir, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
  })

  await host.rt.load()
  // Seed a memory file on disk for the Bot before deletion.
  const botMemDir = join(host.home, 'memory', 'bots', 'analyst')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# Memory\n- Keeps weekly KPI notes\n')

  // Main Bot remains protected from deletion.
  const mainDel = await host.call('delete-bot', { id: 'chief' })
  assert.equal(mainDel.ok, false)

  // Soft-delete the non-Main Bot.
  const delRes = await host.call('delete-bot', { id: 'analyst' })
  assert.equal(delRes.ok, true)
  assert.equal(host.rt.state.bots.analyst, undefined)
  assert.equal(host.rt.state.deletedBots.length, 1)

  const snap = host.rt.state.deletedBots[0]
  assert.equal(snap.id, 'analyst')
  assert.equal(snap.name, 'Research Analyst')
  assert.equal(snap.role, 'Research')
  assert.deepEqual(snap.avatar, { shape: 'fox' })
  assert.equal(snap.instructions, 'Deeply tuned research prompt v12')
  assert.equal(snap.model, 'deepseek/deepseek-chat')
  assert.equal(snap.agentPreset, 'research-preset')
  assert.equal(snap.effort, 'high')
  assert.equal(snap.workDir, workDir)
  assert.deepEqual(snap.extraDirs, [extraDir])
  assert.ok(Number.isFinite(snap.deletedAt))
  assert.ok(snap.archivePath && existsSync(snap.archivePath), 'memory directory should be archived on disk')
  assert.equal(existsSync(botMemDir), false, 'active memory directory should be moved to archive')
  assert.ok(snap.sessionIds.includes('analyst'))

  // Existing safety teardown: room stripped, session archived with stopActivity: true.
  assert.deepEqual(host.rt.state.rooms.r1.members, ['chief'])
  assert.ok(host.archived.some(a => a.sessionId === 'analyst' && a.options?.stopActivity === true))

  // View exposes deletedBots without leaking host archivePath.
  assert.equal(delRes.value.deletedBots.length, 1)
  assert.equal(delRes.value.deletedBots[0].id, 'analyst')
  assert.equal(delRes.value.deletedBots[0].archivePath, undefined)

  // Restore via RPC.
  const restoreRes = await host.call('restore-bot', { id: 'analyst' })
  assert.equal(restoreRes.ok, true)
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(restoreRes.value.deletedBots.length, 0)

  const restored = host.rt.state.bots.analyst
  assert.ok(restored, 'Bot should be back in state.bots')
  assert.equal(restored.name, 'Research Analyst')
  assert.equal(restored.instructions, 'Deeply tuned research prompt v12')
  assert.equal(restored.model, 'deepseek/deepseek-chat')
  assert.equal(restored.agentPreset, 'research-preset')
  assert.equal(restored.effort, 'high')
  assert.equal(restored.workDir, workDir)
  assert.deepEqual(restored.extraDirs, [extraDir])
  assert.ok(existsSync(join(botMemDir, 'MEMORY.md')), 'memory folder should be moved back from archivePath')
  assert.equal(readFileSync(join(botMemDir, 'MEMORY.md'), 'utf8'), '# Memory\n- Keeps weekly KPI notes\n')
  assert.ok(host.unarchived.includes('analyst'), 'workspaceRegistry.unarchiveSession should be called')
})

test('restoreBot appends a numeric suffix when a restored Bot name collides with an active Bot', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'SQL Helper', role: 'DB', instructions: 'Write SQL', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('helper')

  // Another Bot takes the same name while the original is in the recycle bin.
  host.rt.state.bots.helperNew = { id: 'helperNew', name: 'SQL Helper', role: 'DB', instructions: 'New one', capabilities: [], packs: [] }
  await host.rt.save()

  const { bot, renamed } = await host.rt.restoreBot('helper')
  assert.equal(renamed, true)
  assert.equal(bot.name, 'SQL Helper 2')
  assert.equal(host.rt.state.bots.helperNew.name, 'SQL Helper', 'existing active Bot must not be overwritten')
  assert.equal(host.rt.state.bots.helper.instructions, 'Write SQL')
})

test('private Bot stays protected in state.privateArchives while deleted and clears stale stub on restore', async (t) => {
  const privateDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      secretBot: {
        id: 'secretBot',
        name: 'Release Notes Bot',
        role: 'Private',
        instructions: 'Keep private notes',
        workDir: privateDir,
        private: true,
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(privateDir, { recursive: true, force: true })
  })

  await host.rt.load()
  await host.rt.deleteBot('secretBot')

  assert.equal(host.rt.state.deletedBots.length, 1)
  assert.equal(host.rt.state.deletedBots[0].private, true)
  assert.ok(host.rt.state.privateArchives.some(entry => entry.id === 'secretBot'), 'private Bot must stay in privateArchives while in recycle bin')

  await host.rt.restoreBot('secretBot')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(host.rt.state.privateArchives.some(entry => entry.id === 'secretBot'), false, 'stale privateArchives stub must be cleared on restore')
  assert.equal(host.rt.state.bots.secretBot.private, true)
  assert.equal(host.rt.state.bots.secretBot.workDir, privateDir)
})

test('purge-deleted-bot and empty-deleted-bots permanently delete snapshots and archived memory directories', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      b1: { id: 'b1', name: 'Bot One', role: '', instructions: 'One', capabilities: [], packs: [] },
      b2: { id: 'b2', name: 'Bot Two', role: '', instructions: 'Two', capabilities: [], packs: [] },
      b3: { id: 'b3', name: 'Bot Three', role: '', instructions: 'Three', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  for (const id of ['b1', 'b2', 'b3']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  const [e1, e2, e3] = host.rt.state.deletedBots
  assert.ok(existsSync(e1.archivePath))
  assert.ok(existsSync(e2.archivePath))
  assert.ok(existsSync(e3.archivePath))

  // Purge one Bot.
  const purgeRes = await host.call('purge-deleted-bot', { id: 'b1' })
  assert.equal(purgeRes.ok, true)
  assert.equal(host.rt.state.deletedBots.length, 2)
  assert.equal(existsSync(e1.archivePath), false, 'purged Bot archive dir should be deleted from disk')
  assert.equal(existsSync(e2.archivePath), true)

  // Empty the rest of the bin.
  const emptyRes = await host.call('empty-deleted-bots', {})
  assert.equal(emptyRes.ok, true)
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(e2.archivePath), false)
  assert.equal(existsSync(e3.archivePath), false)
})

test('expired recycle bin entries purge automatically on startup and retention tick using configured retention window', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-rb-expire-'))
  const archiveDir = join(home, 'memory', 'archive')
  mkdirSync(archiveDir, { recursive: true })
  const oldArchive = join(archiveDir, 'oldBot-2026-01-01T00-00-00-000Z')
  const freshArchive = join(archiveDir, 'freshBot-2026-12-18T00-00-00-000Z')
  mkdirSync(oldArchive, { recursive: true })
  mkdirSync(freshArchive, { recursive: true })
  writeFileSync(join(oldArchive, 'MEMORY.md'), '# old\n')
  writeFileSync(join(freshArchive, 'MEMORY.md'), '# fresh\n')

  const now = Date.now()
  const DAY = 24 * 60 * 60 * 1000
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'oldBot', name: 'Old Bot', role: '', instructions: '', deletedAt: now - 31 * DAY, archivePath: oldArchive, sessionIds: ['oldBot'] },
      { id: 'freshBot', name: 'Fresh Bot', role: '', instructions: '', deletedAt: now - 10 * DAY, archivePath: freshArchive, sessionIds: ['freshBot'] },
    ],
  }, { home })
  t.after(() => host.stop())

  // Wait deterministically for startup cleanup in the memory recovery effect to settle.
  await host.rt.load()
  await host.rt.whenMemoryReady()

  assert.equal(host.rt.state.deletedBots.length, 1, '31-day-old entry should be purged on startup under default 30-day retention')
  assert.equal(host.rt.state.deletedBots[0].id, 'freshBot')
  assert.equal(existsSync(oldArchive), false, 'expired archive directory should be removed on startup')
  assert.equal(existsSync(freshArchive), true)

  // Configure retention to 7 days via set-prefs: requires confirmation when an entry would expire, then sweeps it.
  const previewRes = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(previewRes.ok, true)
  assert.equal(previewRes.value?.recycleBinCleanup?.requiresConfirmation, true)
  const prefRes = await host.call('set-prefs', {
    deletedBotRetentionDays: 7,
    confirmedExpiredEntries: previewRes.value.recycleBinCleanup.expiringEntries,
  })
  assert.equal(prefRes.ok, true)
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 7)
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(freshArchive), false, '10-day-old entry should be purged immediately when retention is lowered to 7 days')

  // Verify explicit retention tick also purges entries once they cross the 7-day cutoff.
  const tickArchive = join(archiveDir, 'tickBot-2026-12-19T00-00-00-000Z')
  mkdirSync(tickArchive, { recursive: true })
  writeFileSync(join(tickArchive, 'MEMORY.md'), '# tick\n')
  host.rt.state.deletedBots.push({
    id: 'tickBot', name: 'Tick Bot', role: '', instructions: '', deletedAt: now - 5 * DAY, archivePath: tickArchive, sessionIds: ['tickBot'],
  })
  const tickRes = await host.rt.purgeExpiredDeletedBots(now + 3 * DAY)
  assert.equal(tickRes.purged, 1)
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(tickArchive), false)
})

test('client deleteBot shows Undo toast that restores the Bot on click', async () => {
  const rpcCalls = []
  let uiState = { toast: null }
  const ui = {
    getSnapshot: () => uiState,
    set: (updater) => { uiState = typeof updater === 'function' ? updater(uiState) : updater },
  }
  const roster = {
    getSnapshot: () => ({
      bots: [{ id: 'analyst', name: 'Research Analyst' }],
      byId: { analyst: { id: 'analyst', name: 'Research Analyst' } },
      rooms: [],
      roomsById: {},
      sections: [],
      prefs: {},
    }),
  }
  const actions = teamActions({
    call: async (endpoint, payload) => {
      rpcCalls.push({ endpoint, payload })
      return { ok: true }
    },
    after: promise => promise,
    partFor: id => id,
    roster,
    ui,
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('analyst')
  assert.deepEqual(rpcCalls[0], { endpoint: 'delete-bot', payload: { id: 'analyst' } })
  assert.ok(uiState.toast, 'toast should be shown after deleting a Bot')
  assert.equal(uiState.toast.tone, 'info')
  assert.match(uiState.toast.text, /Research Analyst/)
  assert.equal(uiState.toast.action?.label, 'Undo')
  assert.equal(typeof uiState.toast.action?.run, 'function')

  // Clicking Undo triggers restore-bot and shows confirmation notice with restored (possibly renamed) name.
  uiState.toast.action.run()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(rpcCalls[1], { endpoint: 'restore-bot', payload: { id: 'analyst' } })
  assert.match(uiState.toast.text, /restored/i)
})

test('client Undo toast displays renamed Bot name when restore-bot resolves a name collision', async () => {
  let uiState = { toast: null }
  const ui = {
    getSnapshot: () => uiState,
    set: (updater) => { uiState = typeof updater === 'function' ? updater(uiState) : updater },
  }
  const roster = {
    getSnapshot: () => ({
      bots: [{ id: 'analyst', name: 'Research Analyst' }],
      byId: { analyst: { id: 'analyst', name: 'Research Analyst' } },
      rooms: [],
      roomsById: {},
      sections: [],
      prefs: {},
    }),
  }
  const actions = teamActions({
    call: async (endpoint) => {
      if (endpoint === 'restore-bot') {
        return { restoredBot: { id: 'analyst', name: 'Research Analyst 2', renamed: true } }
      }
      return { ok: true }
    },
    after: promise => promise,
    partFor: id => id,
    roster,
    ui,
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('analyst')
  uiState.toast.action.run()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.match(uiState.toast.text, /Research Analyst 2/)
})

test('purgeDeletedBot, emptyDeletedBots, and purgeExpiredDeletedBots keep privateArchives workDir protection and only clear archivePath', async (t) => {
  const privDir1 = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv1-'))
  const privDir2 = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv2-'))
  const privDir3 = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv3-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      p1: { id: 'p1', name: 'Priv One', role: '', instructions: '', workDir: privDir1, private: true, capabilities: [], packs: [] },
      p2: { id: 'p2', name: 'Priv Two', role: '', instructions: '', workDir: privDir2, private: true, capabilities: [], packs: [] },
      p3: { id: 'p3', name: 'Priv Three', role: '', instructions: '', workDir: privDir3, private: true, capabilities: [], packs: [] },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(privDir1, { recursive: true, force: true })
    rmSync(privDir2, { recursive: true, force: true })
    rmSync(privDir3, { recursive: true, force: true })
  })

  await host.rt.load()
  for (const id of ['p1', 'p2', 'p3']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  // 1) purgeDeletedBot on p1
  await host.rt.purgeDeletedBot('p1')
  const pa1 = host.rt.state.privateArchives.find(entry => entry.id === 'p1')
  assert.ok(pa1, 'privateArchives entry for p1 must remain after purgeDeletedBot')
  assert.equal(pa1.workDir, privDir1)
  assert.equal(pa1.archivePath, undefined, 'purged memory archivePath should be cleared on privateArchives entry')

  // 2) purgeExpiredDeletedBots on p2 (backdate p2 to 40 days ago)
  const DAY = 24 * 60 * 60 * 1000
  const p2Snap = host.rt.state.deletedBots.find(entry => entry.id === 'p2')
  p2Snap.deletedAt = Date.now() - 40 * DAY
  const expiredRes = await host.rt.purgeExpiredDeletedBots(Date.now())
  assert.equal(expiredRes.purged, 1)
  const pa2 = host.rt.state.privateArchives.find(entry => entry.id === 'p2')
  assert.ok(pa2, 'privateArchives entry for p2 must remain after purgeExpiredDeletedBots')
  assert.equal(pa2.workDir, privDir2)
  assert.equal(pa2.archivePath, undefined)

  // 3) emptyDeletedBots on remaining p3
  const emptyRes = await host.rt.emptyDeletedBots()
  assert.equal(emptyRes.purged, 1)
  const pa3 = host.rt.state.privateArchives.find(entry => entry.id === 'p3')
  assert.ok(pa3, 'privateArchives entry for p3 must remain after emptyDeletedBots')
  assert.equal(pa3.workDir, privDir3)
  assert.equal(pa3.archivePath, undefined)
  assert.equal(host.rt.state.deletedBots.length, 0)
})

test('restoreBotMemory and purgeBotMemory reject path traversal without throwing and do not abort batch cleanup', async (t) => {
  const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-outside-'))
  writeFileSync(join(outsideDir, 'keep.txt'), 'do not delete')
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      validBot: { id: 'validBot', name: 'Valid Bot', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(outsideDir, { recursive: true, force: true })
  })

  await host.rt.load()
  const archiveRoot = join(host.home, 'memory', 'archive')
  const traversalPath = join(archiveRoot, '..', '..', 'outside-target')

  // Direct calls must resolve to false rather than throwing synchronously.
  assert.equal(await host.rt.restoreBotMemory('x', outsideDir), false)
  assert.equal(await host.rt.restoreBotMemory('x', traversalPath), false)
  assert.equal(await host.rt.restoreBotMemory('x', archiveRoot), false)
  assert.equal(await host.rt.purgeBotMemory(outsideDir), false)
  assert.equal(await host.rt.purgeBotMemory(traversalPath), false)
  assert.equal(await host.rt.purgeBotMemory(archiveRoot), false)
  assert.equal(existsSync(join(outsideDir, 'keep.txt')), true, 'outside directory must never be deleted')

  // Batch cleanup with one corrupted archivePath and one valid expired entry must still purge the valid entry.
  const validMemDir = join(host.home, 'memory', 'bots', 'validBot')
  mkdirSync(validMemDir, { recursive: true })
  writeFileSync(join(validMemDir, 'MEMORY.md'), '# valid\n')
  await host.rt.deleteBot('validBot')

  const DAY = 24 * 60 * 60 * 1000
  const oldTime = Date.now() - 40 * DAY
  host.rt.state.deletedBots[0].deletedAt = oldTime
  host.rt.state.deletedBots.push({
    id: 'corruptBot',
    name: 'Corrupt Bot',
    role: '',
    instructions: '',
    deletedAt: oldTime,
    archivePath: outsideDir,
    sessionIds: ['corruptBot'],
  })

  const expiredRes = await host.rt.purgeExpiredDeletedBots(Date.now())
  assert.equal(expiredRes.purged, 1, 'valid expired entry should still be purged')
  assert.equal(host.rt.state.deletedBots.length, 1, 'entry with failed purgeBotMemory must stay for retry')
  assert.equal(host.rt.state.deletedBots[0].id, 'corruptBot')
  assert.equal(existsSync(join(outsideDir, 'keep.txt')), true)
})

test('restoreBot preserves deletedBots entry and archivePath when restoreBotMemory returns false', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      analyst: { id: 'analyst', name: 'Research Analyst', role: '', instructions: 'Prompt', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'analyst')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# archived\n')
  await host.rt.deleteBot('analyst')

  const savedArchivePath = host.rt.state.deletedBots[0].archivePath
  assert.ok(savedArchivePath && existsSync(savedArchivePath))

  // Simulate a pre-existing directory at the restore target so restoreBotMemory returns false.
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'CONFLICT.md'), 'conflict')

  await assert.rejects(() => host.rt.restoreBot('analyst'), /Could not restore archived memory/)
  assert.equal(host.rt.state.bots.analyst, undefined, 'Bot must not be added to state.bots when memory restore fails')
  assert.equal(host.rt.state.deletedBots.length, 1, 'deletedBots entry must be preserved on failure')
  assert.equal(host.rt.state.deletedBots[0].archivePath, savedArchivePath, 'archivePath must not be lost')
})

test('restoreBot rejects while deleteBot is still archiving sessions', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      worker: { id: 'worker', name: 'Worker', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()

  let releaseArchive
  let enteredArchive
  const archiveStarted = new Promise((resolve) => { enteredArchive = resolve })
  const origArchive = host.ctx.workspaceRegistry.archiveSession
  host.ctx.workspaceRegistry.archiveSession = async (sessionId, options) => {
    if (sessionId === 'worker') {
      enteredArchive()
      await new Promise((resolve) => { releaseArchive = resolve })
    }
    return origArchive(sessionId, options)
  }

  const deletePromise = host.rt.deleteBot('worker')
  await archiveStarted

  // At this point state.deletedBots already contains 'worker', while deleteBot is still running.
  assert.ok(host.rt.state.deletedBots.some(entry => entry.id === 'worker'))
  await assert.rejects(() => host.rt.restoreBot('worker'), /currently being deleted/)
  assert.equal(host.unarchived.includes('worker'), false, 'unarchiveSession must not run during deleteBot')

  releaseArchive()
  await deletePromise

  // Once deleteBot finishes, restoreBot succeeds cleanly.
  const { bot } = await host.rt.restoreBot('worker')
  assert.equal(bot.id, 'worker')
  assert.equal(host.unarchived.includes('worker'), true)
})

test('restoreBot rejects when workDir or extraDirs now overlaps a private Bot (P0 privacy invariant)', async (t) => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-shared-'))
  const secretDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-secret-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      pubBot: { id: 'pubBot', name: 'Public Bot', role: '', instructions: '', workDir: sharedDir, capabilities: [], packs: [] },
      privBot: { id: 'privBot', name: 'Private Bot', role: '', instructions: '', workDir: secretDir, private: true, capabilities: [], packs: [] },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(sharedDir, { recursive: true, force: true })
    rmSync(secretDir, { recursive: true, force: true })
  })

  await host.rt.load()
  const pubMemDir = join(host.home, 'memory', 'bots', 'pubBot')
  mkdirSync(pubMemDir, { recursive: true })
  writeFileSync(join(pubMemDir, 'MEMORY.md'), '# pub memory\n')

  // Case 1: Delete public Bot, then create a new private Bot on its former workDir.
  await host.rt.deleteBot('pubBot')
  const pubArchive = host.rt.state.deletedBots.find(e => e.id === 'pubBot')?.archivePath
  assert.ok(pubArchive && existsSync(pubArchive))

  host.rt.state.bots.newPriv = {
    id: 'newPriv', name: 'New Private', role: '', instructions: '', workDir: sharedDir, private: true, capabilities: [], packs: [],
  }
  await host.rt.save()

  await assert.rejects(() => host.rt.restoreBot('pubBot'), /private Bot/)
  assert.equal(host.rt.state.bots.pubBot, undefined, 'conflicting public Bot must not be restored')
  assert.ok(host.rt.state.deletedBots.some(e => e.id === 'pubBot'), 'conflicting public Bot must remain in Recently deleted')
  assert.equal(existsSync(pubArchive), true, 'archived memory must remain untouched on privacy rejection')

  // Case 2: Delete private Bot; private-release is rejected while in Recently deleted, and
  // if another Bot occupies its folder in state, restoreBot still rejects with a privacy clash.
  await host.rt.deleteBot('privBot')
  const rel = await host.call('private-release', { id: 'privBot' })
  assert.equal(rel.ok, false, 'private-release must be rejected while privBot is still in Recently deleted')
  host.rt.state.bots.taker = {
    id: 'taker', name: 'Taker', role: '', instructions: '', workDir: secretDir, capabilities: [], packs: [],
  }
  await host.rt.save()

  await assert.rejects(() => host.rt.restoreBot('privBot'), /cannot be private there/)
  assert.equal(host.rt.state.bots.privBot, undefined, 'conflicting private Bot must not be restored')
  assert.ok(host.rt.state.deletedBots.some(e => e.id === 'privBot'), 'conflicting private Bot must remain in Recently deleted')
})

test('restoring a private Bot writes restore journal to bots/<id>/journal.jsonl and leaves no orphan archive directory', async (t) => {
  const secretDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv-journal-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Security', instructions: 'Secret', workDir: secretDir, private: true, capabilities: [], packs: [] },
    },
  })
  t.after(async () => {
    await host.stop()
    rmSync(secretDir, { recursive: true, force: true })
  })

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# vault secret\n')

  await host.rt.deleteBot('vault')
  const archivePath = host.rt.state.deletedBots.find(e => e.id === 'vault')?.archivePath
  assert.ok(archivePath && existsSync(archivePath))

  await host.rt.restoreBot('vault')

  assert.equal(existsSync(archivePath), false, 'old archive directory must NOT be recreated as an orphan folder')
  assert.equal(existsSync(join(botMemDir, 'MEMORY.md')), true, 'restored memory must exist in bots/vault')
  const ownJournal = join(botMemDir, 'journal.jsonl')
  assert.equal(existsSync(ownJournal), true, 'restore journal row should be written to private Bot own journal.jsonl')
  const rows = readFileSync(ownJournal, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(rows.some(row => row.op === 'restore' && row.scope === 'bot:vault'))
})

test('restoreBot rolls back state and archived memory directory when rt.save fails so a retry succeeds', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Stay intact', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'helper')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# rollback memory\n')

  await host.rt.deleteBot('helper')
  const archivePath = host.rt.state.deletedBots[0].archivePath
  assert.ok(archivePath && existsSync(archivePath))

  const origSave = host.rt.save
  host.rt.save = async () => { throw new Error('ENOSPC: no space left on device') }

  await assert.rejects(() => host.rt.restoreBot('helper'), /ENOSPC/)
  assert.equal(host.rt.state.bots.helper, undefined, 'state.bots must be rolled back on save failure')
  assert.equal(host.rt.state.deletedBots.length, 1, 'state.deletedBots must be rolled back on save failure')
  assert.equal(existsSync(archivePath), true, 'archived memory must be rolled back to archivePath on save failure')
  assert.equal(existsSync(botMemDir), false, 'bots/helper must not remain on disk after rollback')

  // Retry succeeds once rt.save works again.
  host.rt.save = origSave
  const { bot } = await host.rt.restoreBot('helper')
  assert.equal(bot.id, 'helper')
  assert.equal(existsSync(join(botMemDir, 'MEMORY.md')), true)
  assert.equal(existsSync(archivePath), false)
})

test('deleteBot and restoreBot preserve all Bot config fields, unarchive all segment sessionIds, and offload large avatar.image', async (t) => {
  const largeAvatarImage = `data:image/png;base64,${'A'.repeat(6000)}`
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      veteran: {
        id: 'veteran',
        name: 'Veteran',
        role: 'Ops',
        instructions: 'Keep everything',
        avatar: { shape: 'fox', image: largeAvatarImage },
        agentPresetDefault: true,
        agentPresetDefaultPending: ['preset-a'],
        pinned: true,
        pinOrder: 3,
        hidden: true,
        sessionId: 'vet-part-3',
        segments: [
          { sessionId: 'vet-part-1', closedAt: 1700000001000 },
          { sessionId: 'vet-part-2', closedAt: 1700000002000 },
        ],
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('veteran')

  // Verify large avatar image was offloaded out of state.json into deleted-avatars/.
  const deletedEntry = host.rt.state.deletedBots.find(e => e.id === 'veteran')
  assert.ok(deletedEntry)
  assert.equal(deletedEntry.avatar?.image, undefined, 'large base64 avatar.image must not be inlined in state.deletedBots')
  assert.ok(deletedEntry.avatarImageFile, 'offloaded avatarImageFile reference should be stored')
  const diskState = readFileSync(join(host.home, 'state.json'), 'utf8')
  assert.equal(diskState.includes(largeAvatarImage), false, 'state.json must not contain the large base64 avatar string')
  const avatarFilePath = join(host.home, 'deleted-avatars', deletedEntry.avatarImageFile)
  assert.equal(existsSync(avatarFilePath), true, 'offloaded avatar sidecar file should exist on disk')

  // Restore and verify all fields, avatar image, and all segment sessions are restored.
  const { bot } = await host.rt.restoreBot('veteran')
  assert.equal(bot.agentPresetDefault, true)
  assert.deepEqual(bot.agentPresetDefaultPending, ['preset-a'])
  assert.equal(bot.pinned, true)
  assert.equal(bot.pinOrder, 3)
  assert.equal(bot.hidden, true)
  assert.equal(bot.avatar?.image, largeAvatarImage, 'offloaded avatar.image must be restored onto the Bot')
  assert.equal(bot.avatar?.shape, 'fox')
  assert.equal(host.unarchived.includes('vet-part-3'), true, 'current session vet-part-3 should be unarchived on restore')
  assert.equal(host.unarchived.includes('vet-part-1'), false, 'earlier segment vet-part-1 must stay archived')
  assert.equal(host.unarchived.includes('vet-part-2'), false, 'earlier segment vet-part-2 must stay archived')
})

test('purgeBotMemory returns false on EACCES instead of treating unreadable archive as absent', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      locked: { id: 'locked', name: 'Locked', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  const archiveRoot = join(host.home, 'memory', 'archive')
  t.after(async () => {
    try { chmodSync(archiveRoot, 0o700) } catch { /* ignore */ }
    await host.stop()
  })

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'locked')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# locked\n')
  await host.rt.deleteBot('locked')

  const archivePath = host.rt.state.deletedBots[0].archivePath
  assert.ok(archivePath && existsSync(archivePath))

  // Remove traverse/read permissions on archive root so stat(archivePath) fails with EACCES.
  chmodSync(archiveRoot, 0o000)
  const purged = await host.rt.purgeBotMemory(archivePath, 'locked')
  assert.equal(purged, false, 'EACCES must return false, not true')
  await assert.rejects(() => host.rt.purgeDeletedBot('locked'), /Could not permanently delete archived memory/)
  assert.equal(host.rt.state.deletedBots.length, 1, 'entry must remain in deletedBots when purge fails with EACCES')

  // Restore permissions and verify purge now succeeds.
  chmodSync(archiveRoot, 0o700)
  await host.rt.purgeDeletedBot('locked')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(archivePath), false)
})

test('restoreBot with name collision does not wake cold sessions via resolveAgent', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      scout: { id: 'scout', name: 'Scout', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('scout')
  host.rt.state.bots.scoutNew = { id: 'scoutNew', name: 'Scout', role: '', instructions: '', capabilities: [], packs: [] }
  await host.rt.save()

  let resolveAgentCalls = 0
  host.rt.resolveAgent = async (id) => {
    resolveAgentCalls += 1
    return { session: { id } }
  }

  const { bot, renamed } = await host.rt.restoreBot('scout')
  assert.equal(renamed, true)
  assert.equal(bot.name, 'Scout 2')
  assert.equal(resolveAgentCalls, 0, 'restoreBot must not call resolveAgent to wake cold/CLI sessions')
})

test('KeptPrivateSection excludes private Bots still in Recently deleted and shows them once purged', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createElement: h } = await import('react')
  const Section = ({ title, children }) => h('section', { 'data-title': title }, children)
  const Row = ({ label, hint, children }) => h('div', { 'data-row': label, 'data-hint': hint }, children)
  const actions = { releasePrivate: async () => {} }
  const run = promise => promise

  // While 'vault' is still in deletedBots, it must NOT appear in KeptPrivateSection.
  const htmlWhileInBin = renderToStaticMarkup(h(KeptPrivateSection, {
    roster: {
      deletedBots: [{ id: 'vault', name: 'Vault', private: true }],
      privateArchives: [
        { id: 'vault', name: 'Vault', workDir: '/work/vault' },
        { id: 'purged-priv', name: 'Legacy Vault', workDir: '/work/legacy' },
      ],
    },
    actions,
    run,
    Section,
    Row,
  }))
  assert.equal(htmlWhileInBin.includes('Legacy Vault'), true, 'purged private Bot should appear in KeptPrivateSection')
  assert.equal(htmlWhileInBin.includes('data-row="Vault"'), false, 'private Bot still in Recently deleted must be excluded from KeptPrivateSection')

  // When the only privateArchive is in deletedBots, KeptPrivateSection renders nothing at all.
  const htmlOnlyInBin = renderToStaticMarkup(h(KeptPrivateSection, {
    roster: {
      deletedBots: [{ id: 'vault', name: 'Vault', private: true }],
      privateArchives: [{ id: 'vault', name: 'Vault', workDir: '/work/vault' }],
    },
    actions,
    run,
    Section,
    Row,
  }))
  assert.equal(htmlOnlyInBin, '', 'KeptPrivateSection should return null when all privateArchives are still in Recently deleted')

  // Once purged from deletedBots, 'vault' appears in KeptPrivateSection.
  const htmlAfterPurge = renderToStaticMarkup(h(KeptPrivateSection, {
    roster: {
      deletedBots: [],
      privateArchives: [{ id: 'vault', name: 'Vault', workDir: '/work/vault' }],
    },
    actions,
    run,
    Section,
    Row,
  }))
  assert.equal(htmlAfterPurge.includes('data-row="Vault"'), true, 'purged private Bot must appear in KeptPrivateSection')
})

test('private-release is rejected while a private Bot is in Recently deleted and state.json stays protected', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-priv-rel-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: {
        id: 'vault',
        name: 'Vault',
        role: 'Secrets',
        instructions: 'Top secret prompt',
        private: true,
        workDir,
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('vault')

  // Attempting to release protection while Vault is still in Recently deleted must fail.
  await assert.rejects(() => host.rt.releaseArchive('vault'), /Recently deleted/)
  const rpcRes = await host.call('private-release', { id: 'vault' })
  assert.equal(rpcRes.ok, false)

  // Even if state.privateArchives were missing the entry, deletedBots keeps state.json protected.
  const savedArchives = host.rt.state.privateArchives
  host.rt.state.privateArchives = []
  assert.equal(await host.rt.isPrivatePathBlocked(join(host.home, 'state.json'), 'chief'), true, 'state.json must stay blocked while a private Bot is in deletedBots')
  host.rt.state.privateArchives = savedArchives

  // Once permanently deleted from the recycle bin, private-release succeeds.
  await host.rt.purgeDeletedBot('vault')
  await host.rt.releaseArchive('vault')
  assert.equal((host.rt.state.privateArchives ?? []).some(e => e.id === 'vault'), false)
})

test('recycle bin auto-expiry, archive restore, and archive purge still work when config.memory === false', async (t) => {
  const host1 = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      keep: { id: 'keep', name: 'Keep', role: '', instructions: 'Keep me', capabilities: [], packs: [] },
      old: { id: 'old', name: 'Old', role: '', instructions: 'Expire me', capabilities: [], packs: [] },
      manual: { id: 'manual', name: 'Manual', role: '', instructions: 'Purge me', capabilities: [], packs: [] },
    },
  })

  await host1.rt.load()
  for (const id of ['keep', 'old', 'manual']) {
    const dir = join(host1.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id} memory\n`)
    await host1.rt.deleteBot(id)
  }
  const oldEntry = host1.rt.state.deletedBots.find(e => e.id === 'old')
  const oldArchive = oldEntry.archivePath
  const keepArchive = host1.rt.state.deletedBots.find(e => e.id === 'keep').archivePath
  const manualArchive = host1.rt.state.deletedBots.find(e => e.id === 'manual').archivePath
  oldEntry.deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  await host1.rt.save()
  await host1.stop({ removeHome: false })

  // Restart with memory disabled: startup sweep expires 'old', restore works for 'keep', purge works for 'manual'.
  const host2 = startHost(undefined, { home: host1.home, memory: false })
  t.after(() => host2.stop())

  await host2.rt.whenMemoryReady()
  assert.equal(host2.rt.state.deletedBots.some(e => e.id === 'old'), false, 'expired Bot must be purged on startup even when memory is off')
  assert.equal(existsSync(oldArchive), false, 'expired Bot archive directory must be deleted even when memory is off')

  const { bot } = await host2.rt.restoreBot('keep')
  assert.equal(bot.name, 'Keep')
  assert.equal(existsSync(keepArchive), false)
  assert.equal(existsSync(join(host1.home, 'memory', 'bots', 'keep', 'MEMORY.md')), true, 'archived memory must be moved back even when memory is off')

  await host2.rt.purgeDeletedBot('manual')
  assert.equal(host2.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(manualArchive), false, 'archived memory must be purged even when memory is off')
})

test('restoreBot and purgeDeletedBot use required save and roll back without deleting avatar sidecar on failure', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      artist: {
        id: 'artist',
        name: 'Artist',
        role: '',
        avatar: { shape: 'fox', image: `data:image/png;base64,${'B'.repeat(5000)}` },
        instructions: 'Paint',
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('artist')
  const entry = host.rt.state.deletedBots.find(e => e.id === 'artist')
  assert.ok(entry?.avatarImageFile)
  const avatarFile = join(host.home, 'deleted-avatars', entry.avatarImageFile)
  assert.equal(existsSync(avatarFile), true)

  const origSave = host.rt.save
  const seenOptions = []
  host.rt.save = async (opts) => {
    seenOptions.push(opts)
    throw new Error('This host cannot save the Bot team: lock lost')
  }

  await assert.rejects(() => host.rt.restoreBot('artist'), /lock lost/)
  assert.equal(seenOptions.at(-1)?.required, true, 'restoreBot must call rt.save({ required: true })')
  assert.equal(host.rt.state.bots.artist, undefined, 'restoreBot must roll back state.bots on save failure')
  assert.equal(host.rt.state.deletedBots.length, 1, 'restoreBot must keep entry in deletedBots on save failure')
  assert.equal(existsSync(avatarFile), true, 'avatar sidecar must not be deleted when restore save fails')

  await assert.rejects(() => host.rt.purgeDeletedBot('artist'), /lock lost/)
  assert.equal(seenOptions.at(-1)?.required, true, 'purgeDeletedBot must call rt.save({ required: true })')
  assert.equal(host.rt.state.deletedBots.length, 1, 'purgeDeletedBot must roll back deletedBots on save failure')
  assert.equal(existsSync(avatarFile), true, 'avatar sidecar must not be deleted when purge save fails')

  host.rt.save = origSave
  await host.rt.purgeDeletedBot('artist')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(avatarFile), false)
})

test('archivedPathInside rejects cross-bot archive paths and nested subdirectories', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      alpha: { id: 'alpha', name: 'Alpha', role: '', instructions: '', capabilities: [], packs: [] },
      beta: { id: 'beta', name: 'Beta', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  for (const id of ['alpha', 'beta']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  const alphaEntry = host.rt.state.deletedBots.find(e => e.id === 'alpha')
  const betaEntry = host.rt.state.deletedBots.find(e => e.id === 'beta')
  const betaArchive = betaEntry.archivePath
  assert.ok(betaArchive && existsSync(betaArchive))

  // Tamper alpha's archivePath to point to beta's archive directory.
  alphaEntry.archivePath = betaArchive
  await assert.rejects(() => host.rt.restoreBot('alpha'), /Could not restore archived memory/)
  await assert.rejects(() => host.rt.purgeDeletedBot('alpha'), /Could not permanently delete archived memory/)
  assert.equal(existsSync(betaArchive), true, 'beta archive must remain untouched when alpha points to it')

  // Nested subdirectory under archive/ must also be rejected.
  const nested = join(betaArchive, 'nested')
  mkdirSync(nested, { recursive: true })
  assert.equal(await host.rt.purgeBotMemory(nested, 'beta'), false, 'nested path inside archive must be rejected')
  assert.equal(existsSync(nested), true)
})

test('restoreBot rejects concurrent purge in flight and clears stale room-scoped blocked state', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      worker: {
        id: 'worker',
        name: 'Worker',
        role: '',
        instructions: 'Work',
        blocked: { code: 'model', roomId: 'room-1', sessionId: 'room-1-worker', at: 1700000000000 },
        kickoff: true,
        sessionMissing: true,
        failures: 3,
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const memDir = join(host.home, 'memory', 'bots', 'worker')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# worker\n')
  await host.rt.deleteBot('worker')

  // Hold purgeBotMemory in flight to verify concurrent restoreBot is rejected cleanly.
  let releasePurge
  let markPurgeStarted
  const purgeStarted = new Promise((resolve) => { markPurgeStarted = resolve })
  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = () => new Promise((resolve) => {
    releasePurge = () => resolve(false)
    markPurgeStarted()
  })
  const purgePromise = host.rt.purgeDeletedBot('worker').catch(err => err)
  await purgeStarted
  await assert.rejects(() => host.rt.restoreBot('worker'), /permanently deleted/)
  releasePurge()
  const purgeErr = await purgePromise
  assert.ok(purgeErr instanceof Error)
  host.rt.purgeBotMemory = origPurge

  // Now restore and verify stale runtime fields were cleared.
  const { bot } = await host.rt.restoreBot('worker')
  assert.equal(bot.blocked, undefined, 'orphaned room-scoped blocked state must be cleared on restore')
  assert.equal(bot.kickoff, undefined)
  assert.equal(bot.sessionMissing, undefined)
  assert.equal(bot.failures, undefined)
})

test('BROWSER_ALLOWED allows restore-bot but denies permanent purge endpoints, and lowering deletedBotRetentionDays sweeps expired Bots immediately', async (t) => {
  assert.equal(BROWSER_ALLOWED.has('restore-bot'), true)
  assert.equal(BROWSER_ALLOWED.has('purge-deleted-bot'), false)
  assert.equal(BROWSER_ALLOWED.has('empty-deleted-bots'), false)

  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      stale: { id: 'stale', name: 'Stale', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('stale')
  // Age to 10 days (within default 30d retention, but expired under 7d retention).
  host.rt.state.deletedBots[0].deletedAt = Date.now() - 10 * 24 * 60 * 60 * 1000
  await host.rt.save()

  const unconfirmedRes = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(unconfirmedRes.ok, true)
  assert.equal(unconfirmedRes.value?.recycleBinCleanup?.requiresConfirmation, true, 'omitting confirmedExpiredEntries must require confirmation')
  assert.equal(host.rt.state.deletedBots.length, 1, 'unconfirmed retention shortening must not purge expired Bots')

  const prefsRes = await host.call('set-prefs', {
    deletedBotRetentionDays: 7,
    confirmedExpiredEntries: unconfirmedRes.value.recycleBinCleanup.expiringEntries,
  })
  assert.equal(prefsRes.ok, true)
  assert.equal(host.rt.state.deletedBots.length, 0, 'confirmed lowering of deletedBotRetentionDays should immediately purge newly expired Bots')
})

test('config.memory === false archives active Bot memory on delete and removes it on purge', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      legacy: { id: 'legacy', name: 'Legacy', role: '', instructions: 'Old notes', capabilities: [], packs: [] },
    },
  }, { memory: false })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', 'legacy')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Legacy memory\n')

  await host.rt.deleteBot('legacy')
  const entry = host.rt.state.deletedBots.find(e => e.id === 'legacy')
  assert.ok(entry?.archivePath, 'deleteBot with memory: false must archive pre-existing active memory dir')
  assert.equal(existsSync(activeDir), false, 'active memory dir should be moved into archive')
  assert.equal(existsSync(entry.archivePath), true, 'archived memory dir should exist on disk')

  await host.rt.purgeDeletedBot('legacy')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(entry.archivePath), false, 'purging must remove the archived memory dir')
  assert.equal(existsSync(activeDir), false, 'no orphan active memory dir should remain')
})

test('rollbackBotMemoryRestore moves memory back to archive even if host becomes read-only before save', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      locked: { id: 'locked', name: 'Locked', role: '', instructions: 'Keep', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', 'locked')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Locked memory\n')
  await host.rt.deleteBot('locked')

  const entry = host.rt.state.deletedBots.find(e => e.id === 'locked')
  const archivePath = entry.archivePath
  assert.ok(archivePath && existsSync(archivePath))

  // Simulate losing the write lock right as rt.save({ required: true }) runs.
  const origSave = host.rt.save
  const origReadOnly = host.rt.readOnly
  host.rt.save = async () => {
    host.rt.readOnly = () => 'another window owns this team'
    throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
  }

  await assert.rejects(() => host.rt.restoreBot('locked'), /lock lost/)
  assert.equal(existsSync(archivePath), false, 'read-only host that lost write lock must not touch disk during rollback')
  assert.equal(existsSync(activeDir), true, 'active memory dir stays in place for lock-holding reconciliation')

  // Restore writability and confirm retry reconciles and succeeds.
  host.rt.save = origSave
  host.rt.readOnly = origReadOnly
  const { bot } = await host.rt.restoreBot('locked')
  assert.equal(bot.id, 'locked')
  assert.equal(existsSync(join(activeDir, 'MEMORY.md')), true)
})

test('releaseArchive rejects while private Bot deletion is still in flight', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', private: true, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const origArchive = host.rt.archiveBotMemory
  let releaseArchiveWait
  let sawInFlight
  const inFlightReady = new Promise((resolve) => { sawInFlight = resolve })
  host.rt.archiveBotMemory = async (id) => {
    sawInFlight()
    await new Promise((resolve) => { releaseArchiveWait = resolve })
    return origArchive(id)
  }

  const deletePromise = host.rt.deleteBot('vault')
  await inFlightReady
  await assert.rejects(
    () => host.rt.releaseArchive('vault'),
    /Recently deleted/,
    'private-release must be rejected while deleteBot is in flight',
  )
  releaseArchiveWait()
  await deletePromise
  host.rt.archiveBotMemory = origArchive
})

test('emptyDeletedBots skips re-deleted Bots replaced mid-batch and targeted rollback preserves concurrent edits', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      first: { id: 'first', name: 'First', role: '', instructions: '', capabilities: [], packs: [] },
      second: { id: 'second', name: 'Second', role: '', instructions: '', capabilities: [], packs: [] },
      third: { id: 'third', name: 'Third', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  for (const id of ['first', 'second']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  // While 'first' is being purged, simulate 'second' being restored and re-deleted (new entry object).
  const origPurge = host.rt.purgeBotMemory
  let replacedSecond
  host.rt.purgeBotMemory = async (archivePath, botId) => {
    const result = await origPurge(archivePath, botId)
    if (botId === 'first') {
      await host.rt.restoreBot('second')
      const dir = join(host.home, 'memory', 'bots', 'second')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'MEMORY.md'), '# second v2\n')
      await host.rt.deleteBot('second')
      replacedSecond = host.rt.state.deletedBots.find(e => e.id === 'second')
    }
    return result
  }

  const res = await host.rt.emptyDeletedBots()
  host.rt.purgeBotMemory = origPurge
  assert.equal(res.purged, 1, 'only first should be purged; re-deleted second must be skipped')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'second'), true, 'new deleted entry for second must stay in recycle bin')
  assert.equal(existsSync(replacedSecond.archivePath), true, 'new archive for re-deleted second must remain intact')

  // Verify targeted rollback on save failure preserves concurrent deletedBots additions.
  const origSave = host.rt.save
  host.rt.save = async () => {
    host.rt.state.deletedBots = [...host.rt.state.deletedBots, { id: 'third', name: 'Third', deletedAt: Date.now() }]
    throw new Error('disk full')
  }
  await assert.rejects(() => host.rt.purgeDeletedBot('second'), /disk full/)
  host.rt.save = origSave
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'second'), true, 'failed purge entry must be rolled back')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'third'), true, 'concurrent deletedBots addition must not be clobbered by rollback')
})

test('same-process restore clears in-process delete tombstones via onBotRestore', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Assist', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const restoredIds = []
  const off = host.rt.onBotRestore((id) => { restoredIds.push(id) })
  t.after(off)

  await host.rt.deleteBot('helper')
  await host.rt.restoreBot('helper')
  assert.deepEqual(restoredIds, ['helper'], 'onBotRestore hook must fire after same-process restore')

  // Side chat tombstone must be cleared so sideNew works and persists on a Bot restored in the same process.
  const sideCreated = await host.rt.sideNew({ sessionId: 'helper' })
  assert.ok(sideCreated?.chatId, 'sideNew must succeed on a Bot restored in the same process')
  assert.equal(existsSync(join(host.home, 'side', 'helper.json')), true, 'restored Bot side chat must persist to disk')
})

test('purgeBotMemory reconciles interrupted restore for deleted-only Bot and refuses when Bot is active', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Assist', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', 'helper')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# in-flight restore\n')

  await host.rt.deleteBot('helper')
  const deletedEntry = host.rt.state.deletedBots.find(e => e.id === 'helper')
  assert.ok(deletedEntry?.archivePath, 'deleteBot must archive memory')

  // Simulate interrupted restore: archive was moved to bots/helper before save committed.
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# restored on disk\n')
  rmSync(deletedEntry.archivePath, { recursive: true, force: true })

  // If an active Bot exists in state.bots with the same id, purgeBotMemory must fail closed
  // and never touch the active Bot's memory folder.
  host.rt.state.bots.helper = { id: 'helper', name: 'Helper', role: '', instructions: 'Active', capabilities: [], packs: [] }
  assert.equal(await host.rt.purgeBotMemory(deletedEntry.archivePath, 'helper'), false, 'must refuse purge when Bot is active in state.bots')
  assert.equal(existsSync(activeDir), true, 'active Bot memory must not be touched')
  delete host.rt.state.bots.helper

  // When helper is only in state.deletedBots, purge reconciles bots/helper -> archivePath and deletes it,
  // leaving neither activeDir nor archivePath on disk (so a late rollback from another host is a no-op).
  await host.rt.purgeDeletedBot('helper')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'helper'), false, 'recycle bin entry should purge cleanly')
  assert.equal(existsSync(activeDir), false, 'reconciled active dir must be removed')
  assert.equal(existsSync(deletedEntry.archivePath), false, 'reconciled archive dir must be removed')
  assert.equal(await host.rt.rollbackBotMemoryRestore('helper', deletedEntry.archivePath), false, 'late rollback after purge must be a no-op')
  assert.equal(existsSync(deletedEntry.archivePath), false, 'no orphan archive should appear after late rollback')
})

test('releaseArchive is blocked while purgeDeletedBot is saving and rollback keeps privateArchives intact', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-purge-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))

  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      secret: { id: 'secret', name: 'Secret', role: '', instructions: 'Vault', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('secret')
  assert.equal(host.rt.state.privateArchives.some(e => e.id === 'secret'), true)

  let releaseAttempted = false
  let releaseRejected = false
  const origSave = host.rt.save
  host.rt.save = async (opts) => {
    if (!releaseAttempted) {
      releaseAttempted = true
      try {
        await host.rt.releaseArchive('secret')
      } catch (error) {
        releaseRejected = /finishing permanent deletion in the background/i.test(error?.message ?? '')
      }
      throw new Error('simulated save failure during purge')
    }
    return origSave(opts)
  }

  await assert.rejects(() => host.rt.purgeDeletedBot('secret'), /simulated save failure/)
  host.rt.save = origSave

  assert.equal(releaseRejected, true, 'releaseArchive must reject while purgeDeletedBot is saving')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'secret'), true, 'deletedBots entry must be restored after purge save failure')
  assert.equal(host.rt.state.privateArchives.some(e => e.id === 'secret'), true, 'privateArchives entry must stay intact after purge save failure')
})

test('deleteBot keeps private Bot protected in deletedBots if forgetBotSecrets throws mid-delete', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-fail-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))

  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# vault memory\n')

  const origForget = host.rt.forgetBotSecrets
  host.rt.forgetBotSecrets = async () => {
    throw new Error('simulated secrets.json write failure')
  }

  let afterHookCalled = false
  const offAfter = host.rt.onBotDelete((id) => { if (id === 'vault') afterHookCalled = true }, { after: true })
  const delResult = await host.rt.deleteBot('vault')
  offAfter()
  host.rt.forgetBotSecrets = origForget

  assert.ok(Array.isArray(delResult?.warnings) && delResult.warnings.some(w => /simulated secrets\.json write failure/.test(w)), 'cleanup error must be returned as a warning after saveForDelete commits')
  assert.equal(afterHookCalled, true, 'botAfterDeleteHooks must still run when cleanup emits a warning')

  const deletedEntry = host.rt.state.deletedBots.find(e => e.id === 'vault')
  assert.ok(deletedEntry, 'deletedRecord must remain in state.deletedBots after forgetBotSecrets failure')
  assert.ok(deletedEntry.archivePath, 'archived memory path must still be recorded on deletedRecord')
  const pa = host.rt.state.privateArchives.find(e => e.id === 'vault')
  assert.ok(pa && pa.archiving !== true, 'privateArchives must stay recorded with archiving cleared')
  await assert.rejects(
    () => host.rt.releaseArchive('vault'),
    /Recently deleted/i,
    'releaseArchive must remain blocked while Bot is in deletedBots after mid-delete failure',
  )
})

test('set-prefs returns recycleBinCleanup summary including skipped count when expired entry fails purge', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      old1: { id: 'old1', name: 'Old1', role: '', instructions: '', capabilities: [], packs: [] },
      old2: { id: 'old2', name: 'Old2', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  for (const id of ['old1', 'old2']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000
  for (const entry of host.rt.state.deletedBots) entry.deletedAt = tenDaysAgo
  await host.rt.save()

  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async (archivePath, botId) => {
    if (botId === 'old2') return false
    return origPurge(archivePath, botId)
  }

  const preview = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(preview.ok, true)
  assert.equal(preview.value?.recycleBinCleanup?.requiresConfirmation, true)

  const res = await host.call('set-prefs', {
    deletedBotRetentionDays: 7,
    confirmedExpiredEntries: preview.value.recycleBinCleanup.expiringEntries,
  })
  host.rt.purgeBotMemory = origPurge

  assert.equal(res.ok, true)
  assert.deepEqual(res.value.recycleBinCleanup, { purged: 1, skipped: 1, staged: 0, failed: false })
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'old1'), false, 'old1 must be purged')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'old2'), true, 'old2 must remain in Recently deleted when skipped')
})

test('interrupted restore before save can still be restored, purged, or reconciled on startup (online and offline)', async (t) => {
  for (const memoryEnabled of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), `ds-bot-reconcile-${memoryEnabled ? 'on' : 'off'}-`))
    t.after(() => rmSync(home, { recursive: true, force: true }))

    const host1 = startHost({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Assist', capabilities: [], packs: [] },
        expired: { id: 'expired', name: 'Expired', role: '', instructions: 'Old', capabilities: [], packs: [] },
      },
    }, { home, ...(memoryEnabled ? {} : { memory: false }) })
    t.after(() => host1.stop({ removeHome: false }))

    await host1.rt.load()
    for (const id of ['helper', 'expired']) {
      const dir = join(home, 'memory', 'bots', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'MEMORY.md'), `# ${id} memory\n`)
      await host1.rt.deleteBot(id)
    }

    const helperEntry = host1.rt.state.deletedBots.find(e => e.id === 'helper')
    const expiredEntry = host1.rt.state.deletedBots.find(e => e.id === 'expired')
    assert.ok(helperEntry?.archivePath && existsSync(helperEntry.archivePath))
    assert.ok(expiredEntry?.archivePath && existsSync(expiredEntry.archivePath))

    // Mark `expired` past retention window and save state before simulating crash-after-rename.
    expiredEntry.deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
    await host1.rt.save({ required: true })

    // Simulate interrupted restore before save for `helper` in-process (e.g. save + rollback both failed):
    // archivePath is gone, memory/bots/helper exists, and helper is still only in state.deletedBots.
    const helperActiveDir = join(home, 'memory', 'bots', 'helper')
    mkdirSync(helperActiveDir, { recursive: true })
    writeFileSync(join(helperActiveDir, 'MEMORY.md'), '# helper interrupted restore\n')
    rmSync(helperEntry.archivePath, { recursive: true, force: true })

    // In-process restoreBot must reconcile and succeed instead of wedging.
    const { bot } = await host1.rt.restoreBot('helper')
    assert.equal(bot.id, 'helper')
    assert.equal(existsSync(join(helperActiveDir, 'MEMORY.md')), true)
    assert.equal(readFileSync(join(helperActiveDir, 'MEMORY.md'), 'utf8'), '# helper interrupted restore\n')

    // Re-delete helper so we can test startup reconciliation across host restart for both
    // a non-expired entry (reconciled back to archivePath) and an expired entry (reconciled & purged).
    await host1.rt.deleteBot('helper')
    const helperEntry2 = host1.rt.state.deletedBots.find(e => e.id === 'helper')
    assert.ok(helperEntry2?.archivePath && existsSync(helperEntry2.archivePath))
    await host1.rt.save({ required: true })
    await host1.stop({ removeHome: false })

    // Simulate process crash after rename and before save for BOTH helper and expired.
    mkdirSync(helperActiveDir, { recursive: true })
    writeFileSync(join(helperActiveDir, 'MEMORY.md'), '# helper crash before save\n')
    rmSync(helperEntry2.archivePath, { recursive: true, force: true })

    const expiredActiveDir = join(home, 'memory', 'bots', 'expired')
    mkdirSync(expiredActiveDir, { recursive: true })
    writeFileSync(join(expiredActiveDir, 'MEMORY.md'), '# expired crash before save\n')
    rmSync(expiredEntry.archivePath, { recursive: true, force: true })

    // Restart host on the same home directory.
    const host2 = startHost(undefined, { home, ...(memoryEnabled ? {} : { memory: false }) })
    t.after(() => host2.stop({ removeHome: false }))
    await host2.rt.whenMemoryReady()

    // Non-expired `helper` must be reconciled back to its archivePath and restorable.
    assert.equal(existsSync(helperActiveDir), false, `startup must move stranded active dir back to archive (memory=${memoryEnabled})`)
    assert.equal(existsSync(join(helperEntry2.archivePath, 'MEMORY.md')), true, `startup must restore archivePath on disk (memory=${memoryEnabled})`)
    const restoredAfterRestart = await host2.rt.restoreBot('helper')
    assert.equal(restoredAfterRestart.bot.id, 'helper')
    assert.equal(readFileSync(join(helperActiveDir, 'MEMORY.md'), 'utf8'), '# helper crash before save\n')

    // Expired `expired` must be reconciled and purged on startup without wedging.
    assert.equal(host2.rt.state.deletedBots.some(e => e.id === 'expired'), false, `expired interrupted restore must purge on startup (memory=${memoryEnabled})`)
    assert.equal(existsSync(expiredActiveDir), false, `expired active dir must be removed on startup (memory=${memoryEnabled})`)
    assert.equal(existsSync(expiredEntry.archivePath), false, `expired archive dir must be removed on startup (memory=${memoryEnabled})`)
    await host2.stop({ removeHome: false })
  }
})

test('deleteBot awaits archivePath before inserting deletedRecord and completes save+session teardown when forgetBotSecrets fails', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      worker: { id: 'worker', name: 'Worker', role: '', instructions: 'Work', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const botMemDir = join(host.home, 'memory', 'bots', 'worker')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# worker memory\n')

  // Simulate an intermediate rt.save() triggered during dropOrphanCapabilities:
  // deletedRecord must ALREADY have archivePath set before dropOrphanCapabilities runs.
  let seenArchivePathDuringOrphanCleanup
  const origDropOrphans = host.rt.dropOrphanCapabilities
  host.rt.dropOrphanCapabilities = async (bot) => {
    const rec = host.rt.state.deletedBots.find(e => e.id === bot.id)
    seenArchivePathDuringOrphanCleanup = rec?.archivePath
    await host.rt.save({ required: true })
    return origDropOrphans?.(bot)
  }

  const origForget = host.rt.forgetBotSecrets
  host.rt.forgetBotSecrets = async () => {
    throw new Error('simulated secrets write failure')
  }

  const delResult = await host.rt.deleteBot('worker')
  host.rt.dropOrphanCapabilities = origDropOrphans
  host.rt.forgetBotSecrets = origForget

  assert.ok(Array.isArray(delResult?.warnings) && delResult.warnings.some(w => /simulated secrets write failure/.test(w)), 'deleteBot should succeed with cleanup warning instead of throwing after saveForDelete')

  assert.ok(seenArchivePathDuringOrphanCleanup, 'deletedRecord.archivePath must be populated before orphan cleanup save')
  assert.equal(host.archived.some(call => call.sessionId === 'worker' && call.options?.stopActivity === true), true, 'session must still be archived with stopActivity: true when forgetBotSecrets fails')

  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  assert.equal(disk.bots?.worker, undefined, 'disk state.json must persist bot removal even when forgetBotSecrets fails')
  const diskDeleted = (disk.deletedBots ?? []).find(e => e.id === 'worker')
  assert.ok(diskDeleted?.archivePath, 'disk state.json deletedBots entry must retain archivePath')
})

test('offloadDeletedAvatar preserves inline avatar.image on write failure and restoreBot keeps sidecar if unreadable', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      painter: {
        id: 'painter',
        name: 'Painter',
        role: '',
        instructions: 'Paint',
        avatar: { image: `data:image/png;base64,${'A'.repeat(5000)}`, shape: 'circle' },
        capabilities: [],
        packs: [],
      },
      sculptor: {
        id: 'sculptor',
        name: 'Sculptor',
        role: '',
        instructions: 'Sculpt',
        avatar: { image: `data:image/png;base64,${'B'.repeat(5000)}`, shape: 'square' },
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()

  // Block `deleted-avatars` creation by placing a regular file at that path.
  const avatarsPath = join(host.home, 'deleted-avatars')
  writeFileSync(avatarsPath, 'not-a-directory')

  await host.rt.deleteBot('painter')
  const painterDeleted = host.rt.state.deletedBots.find(e => e.id === 'painter')
  assert.equal(painterDeleted.avatarImageFile, undefined)
  assert.equal(painterDeleted.avatar?.image?.length, `data:image/png;base64,${'A'.repeat(5000)}`.length, 'inline avatar.image must be preserved when sidecar write fails')

  const { bot: restoredPainter } = await host.rt.restoreBot('painter')
  assert.equal(restoredPainter.avatar?.image, `data:image/png;base64,${'A'.repeat(5000)}`)

  // Remove the blocker file so sculptor offloads normally, then make sidecar unreadable before restore.
  rmSync(avatarsPath, { force: true })
  await host.rt.deleteBot('sculptor')
  const sculptorDeleted = host.rt.state.deletedBots.find(e => e.id === 'sculptor')
  assert.ok(sculptorDeleted.avatarImageFile, 'sculptor avatar should offload to sidecar')
  const sidecarPath = join(avatarsPath, sculptorDeleted.avatarImageFile)
  assert.equal(existsSync(sidecarPath), true)

  // Replace sidecar file with a directory so readFile fails (EISDIR) while path still exists.
  rmSync(sidecarPath, { force: true })
  mkdirSync(sidecarPath, { recursive: true })
  await host.rt.restoreBot('sculptor')
  assert.equal(existsSync(sidecarPath), true, 'restoreBot must not delete sidecar when loadDeletedAvatarImage failed')
})

test('restoreBot filters missing capabilities/packs, preserves long non-colliding names, and surfaces droppedCapabilities', async (t) => {
  const longName = 'VeryLongLegalBotNameWithThirtyEightChr'
  assert.equal(longName.length, 38)
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    capabilities: {
      items: {
        'kept-skill': { name: 'kept-skill', kind: 'skill', description: 'Kept', content: 'body' },
      },
    },
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      specialist: {
        id: 'specialist',
        name: longName,
        role: '',
        instructions: 'Help',
        capabilities: ['kept-skill', 'removed-mcp', 'prove-it-works'],
        packs: ['verified-work', 'removed-pack'],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('specialist')

  const res = await host.call('restore-bot', { id: 'specialist' })
  assert.equal(res.ok, true)
  assert.equal(res.value.restoredBot.name, longName, 'non-colliding 38-char name must not be truncated')
  assert.equal(res.value.restoredBot.renamed, false)
  assert.deepEqual(res.value.restoredBot.droppedCapabilities, ['removed-mcp', 'removed-pack'])
  assert.deepEqual(host.rt.state.bots.specialist.capabilities, ['kept-skill', 'prove-it-works'])
  assert.deepEqual(host.rt.state.bots.specialist.packs, ['verified-work'])
})

test('rollbackBotMemoryRestore refuses to move active Bot memory if another host already restored it on disk (online and offline)', async (t) => {
  for (const memoryEnabled of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), `ds-bot-rb-guard-${memoryEnabled ? 'on' : 'off'}-`))
    t.after(() => rmSync(home, { recursive: true, force: true }))

    const host = startHost({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        shared: { id: 'shared', name: 'Shared', role: '', instructions: 'Shared', capabilities: [], packs: [] },
      },
    }, { home, ...(memoryEnabled ? {} : { memory: false }) })
    t.after(() => host.stop({ removeHome: false }))

    await host.rt.load()
    const activeDir = join(home, 'memory', 'bots', 'shared')
    mkdirSync(activeDir, { recursive: true })
    writeFileSync(join(activeDir, 'MEMORY.md'), '# active memory\n')
    await host.rt.deleteBot('shared')

    const entry = host.rt.state.deletedBots.find(e => e.id === 'shared')
    const archivePath = entry.archivePath
    assert.ok(archivePath && existsSync(archivePath))

    // Simulate Host B taking over the lock and committing `shared` as an active Bot in state.json
    // right before Host A's rt.save({ required: true }) fails with ELOCKLOST.
    const origSave = host.rt.save
    host.rt.save = async () => {
      const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
      disk.bots.shared = { id: 'shared', name: 'Shared', role: '', instructions: 'Shared', capabilities: [], packs: [] }
      disk.deletedBots = (disk.deletedBots ?? []).filter(e => e.id !== 'shared')
      writeFileSync(join(home, 'state.json'), JSON.stringify(disk, null, 2))
      throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
    }

    await assert.rejects(() => host.rt.restoreBot('shared'), /lock lost/)
    host.rt.save = origSave

    // Active memory directory owned by Host B must NOT have been moved back to archivePath.
    assert.equal(existsSync(join(activeDir, 'MEMORY.md')), true, `active memory must stay in place (memory=${memoryEnabled})`)
    assert.equal(existsSync(archivePath), false, `archivePath must not reclaim Host B's active memory (memory=${memoryEnabled})`)
  }
})

test('soft-delete preserves segment notes across restore and deletes them on permanent purge', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      writer: {
        id: 'writer',
        name: 'Writer',
        role: '',
        instructions: 'Write',
        segments: [{ sessionId: 'writer-seg-1', note: '' }],
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.writeSegmentNote('writer-seg-1', 'important handover note')
  assert.equal(await host.rt.readSegmentNoteAsync('writer-seg-1'), 'important handover note')

  await host.rt.deleteBot('writer')
  assert.equal(await host.rt.readSegmentNoteAsync('writer-seg-1'), 'important handover note', 'segment note must survive soft-delete')

  await host.rt.restoreBot('writer')
  assert.equal(await host.rt.readSegmentNoteAsync('writer-seg-1'), 'important handover note', 'segment note must remain readable after restore')

  await host.rt.deleteBot('writer')
  await host.rt.purgeDeletedBot('writer')
  assert.equal(await host.rt.readSegmentNoteAsync('writer-seg-1'), undefined, 'segment note must be deleted on permanent purge')
})

test('emptyDeletedBots removes purged entries even if state.deletedBots objects are replaced mid-loop (adopt)', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      b1: { id: 'b1', name: 'B1', role: '', instructions: '', capabilities: [], packs: [] },
      b2: { id: 'b2', name: 'B2', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  for (const id of ['b1', 'b2']) {
    const dir = join(host.home, 'memory', 'bots', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), `# ${id}\n`)
    await host.rt.deleteBot(id)
  }

  const origPurge = host.rt.purgeBotMemory
  let clonedOnce = false
  host.rt.purgeBotMemory = async (archivePath, botId) => {
    const ok = await origPurge(archivePath, botId)
    if (!clonedOnce) {
      clonedOnce = true
      // Simulate store.adopt() replacing state.deletedBots with fresh parsed objects.
      host.rt.state.deletedBots = JSON.parse(JSON.stringify(host.rt.state.deletedBots))
    }
    return ok
  }

  const res = await host.rt.emptyDeletedBots()
  host.rt.purgeBotMemory = origPurge
  assert.equal(res.purged, 2)
  assert.equal(host.rt.state.deletedBots.length, 0, 'all purged entries must be removed despite mid-loop object replacement')
})

test('client Undo callback does not overwrite a newer toast from deleting another Bot', async () => {
  let uiState = { toast: null }
  let rosterState = {
    byId: {
      a: { id: 'a', name: 'Alpha' },
      b: { id: 'b', name: 'Beta' },
    },
  }
  const restoreDeferred = Promise.withResolvers()
  const actions = teamActions({
    call: async (endpoint, payload) => {
      if (endpoint === 'restore-bot' && payload.id === 'a') return restoreDeferred.promise
      return { ok: true, value: {} }
    },
    after: promise => promise,
    partFor: id => id,
    roster: { getSnapshot: () => rosterState },
    ui: {
      getSnapshot: () => uiState,
      set: (updater) => { uiState = typeof updater === 'function' ? updater(uiState) : updater },
    },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('a')
  const undoAlpha = uiState.toast.action.run
  // User clicks Undo on Alpha, then immediately deletes Beta while restore-bot('a') is still in flight.
  undoAlpha()
  await actions.deleteBot('b')
  const betaToastToken = uiState.toast.token
  assert.match(uiState.toast.text, /Beta moved to Recently deleted/)

  // Now restore-bot('a') finishes; it must NOT clobber Beta's active Undo toast.
  restoreDeferred.resolve({ restoredBot: { id: 'a', name: 'Alpha', renamed: false } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(uiState.toast.token, betaToastToken, 'stale Alpha restore callback must not overwrite Beta Undo toast')
  assert.match(uiState.toast.text, /Beta moved to Recently deleted/)
})

test('soft-delete snapshots and restores per-session cards, views, and exchangeTurns with save-failure rollback', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      analyst: {
        id: 'analyst',
        name: 'Analyst',
        role: 'Research',
        instructions: 'Analyze',
        sessionId: 'analyst-part-2',
        segments: [{ sessionId: 'analyst-part-1', note: '' }],
        capabilities: [],
        packs: [],
      },
    },
    questions: { 'analyst-part-2': { callId: 'q1', prompt: 'Pick one' } },
    views: { 'analyst-part-2': { callId: 'v1', viewId: 'form-1' } },
    resolvedViews: { 'analyst-part-1': { 'form-0': { rev: 2 } } },
    closedCards: {
      'analyst-part-1': { q0: { answer: 'Yes' } },
      'analyst-part-2': { v0: { submitted: true } },
    },
    closedCardSeqs: { 'analyst-part-2': { 'v0@3': { submitted: true } } },
    exchangeTurns: {
      'analyst-part-1': [2, 4],
      'analyst-part-2': [1, 3, 5],
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('analyst')

  // Top-level tables must be cleared while the Bot sits in Recently deleted.
  assert.equal(host.rt.state.questions['analyst-part-2'], undefined)
  assert.equal(host.rt.state.views['analyst-part-2'], undefined)
  assert.equal(host.rt.state.resolvedViews['analyst-part-1'], undefined)
  assert.equal(host.rt.state.closedCards['analyst-part-1'], undefined)
  assert.equal(host.rt.state.closedCards['analyst-part-2'], undefined)
  assert.equal(host.rt.state.closedCardSeqs['analyst-part-2'], undefined)
  assert.equal(host.rt.state.exchangeTurns['analyst-part-1'], undefined)
  assert.equal(host.rt.state.exchangeTurns['analyst-part-2'], undefined)

  // deletedBotsView must not leak internal sessionState.
  const viewEntry = host.rt.deletedBotsView().find(item => item.id === 'analyst')
  assert.equal(viewEntry.sessionState, undefined)

  // If restoreBot fails to save, restored session tables must be rolled back.
  const origSave = host.rt.save
  host.rt.save = async () => { throw new Error('simulated save failure') }
  await assert.rejects(() => host.rt.restoreBot('analyst'), /simulated save failure/)
  host.rt.save = origSave
  assert.equal(host.rt.state.closedCards['analyst-part-1'], undefined)
  assert.equal(host.rt.state.exchangeTurns['analyst-part-2'], undefined)

  // Successful restore writes all persisted session tables back, preserves migrated resolvedViews,
  // and strips sessionState from the active Bot record.
  await host.rt.restoreBot('analyst')
  assert.equal(host.rt.state.bots.analyst.sessionState, undefined)
  assert.deepEqual(host.rt.state.questions['analyst-part-2'], { callId: 'q1', prompt: 'Pick one' })
  assert.deepEqual(host.rt.state.views['analyst-part-2'], { callId: 'v1', viewId: 'form-1' })
  assert.deepEqual(await host.rt.loadResolvedViews('analyst-part-1'), { 'form-0': { rev: 2 } })
  assert.deepEqual(host.rt.state.closedCards['analyst-part-1'], { q0: { answer: 'Yes' } })
  assert.deepEqual(host.rt.state.closedCards['analyst-part-2'], { v0: { submitted: true } })
  assert.deepEqual(host.rt.state.closedCardSeqs['analyst-part-2'], { 'v0@3': { submitted: true } })
  assert.deepEqual(host.rt.state.exchangeTurns['analyst-part-1'], [2, 4])
  assert.deepEqual(host.rt.state.exchangeTurns['analyst-part-2'], [1, 3, 5])

  // Permanent purge removes the Bot's external resolved-views files on disk.
  await host.rt.deleteBot('analyst')
  await host.rt.purgeDeletedBot('analyst')
  assert.equal(await host.rt.loadResolvedViews('analyst-part-1'), undefined)
})

test('client emptyDeletedBots refreshes roster even when host rejects after partial purge', async () => {
  let pulls = 0
  const actions = teamActions({
    call: async (endpoint) => {
      if (endpoint === 'empty-deleted-bots') {
        throw new Error('Could not permanently delete archived memory for Beta. Kept in Recently deleted to retry.')
      }
      return { ok: true, value: {} }
    },
    after: promise => promise.then(async (value) => { pulls += 1; return value }),
    partFor: id => id,
    roster: { getSnapshot: () => ({ byId: {} }) },
    ui: { getSnapshot: () => ({}), set: () => {} },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await assert.rejects(() => actions.emptyDeletedBots(), /Could not permanently delete archived memory/)
  assert.equal(pulls, 1, 'emptyDeletedBots must still pull roster on partial-failure rejection')
})

test('restoreBot normalizes non-terminal bot.tasks to stopped and preserves terminal tasks', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      runner: {
        id: 'runner',
        name: 'Runner',
        role: '',
        instructions: '',
        capabilities: [],
        packs: [],
        tasks: [
          { id: 't-run', sessionId: 'task-run', status: 'running', title: 'Live task' },
          { id: 't-wait', sessionId: 'task-wait', status: 'waiting_work', title: 'Waiting task' },
          { id: 't-done', sessionId: 'task-done', status: 'done', title: 'Done task', endedAt: 12345 },
        ],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('runner')
  await host.rt.restoreBot('runner')

  const restored = host.rt.state.bots.runner
  assert.equal(restored.tasks.find(item => item.id === 't-run').status, 'stopped')
  assert.equal(restored.tasks.find(item => item.id === 't-wait').status, 'stopped')
  assert.equal(restored.tasks.find(item => item.id === 't-done').status, 'done')
  assert.equal(restored.tasks.find(item => item.id === 't-done').endedAt, 12345)
})

test('restoreBot re-checks privacy after restoreBotMemory and rolls back memory on concurrent overlap', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-race-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))

  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      pubBot: { id: 'pubBot', name: 'PubBot', role: '', instructions: '', workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const botMemDir = join(host.home, 'memory', 'bots', 'pubBot')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# pub memory\n')
  await host.rt.deleteBot('pubBot')
  const archivePath = host.rt.state.deletedBots[0].archivePath
  assert.ok(archivePath && existsSync(archivePath))

  // Inject a conflicting private Bot on the same workDir DURING restoreBotMemory.
  const origRestoreMem = host.rt.restoreBotMemory
  host.rt.restoreBotMemory = async (botId, path) => {
    const ok = await origRestoreMem(botId, path)
    host.rt.state.bots.concurrentPriv = {
      id: 'concurrentPriv',
      name: 'ConcurrentPriv',
      role: '',
      instructions: '',
      private: true,
      workDir,
      capabilities: [],
      packs: [],
    }
    return ok
  }

  await assert.rejects(() => host.rt.restoreBot('pubBot'), /private Bot/i)
  host.rt.restoreBotMemory = origRestoreMem

  assert.equal(host.rt.state.bots.pubBot, undefined, 'conflicting Bot must not enter state.bots')
  assert.equal(existsSync(botMemDir), false, 'restored memory must be rolled back when deferred privacy recheck fails')
  assert.equal(existsSync(archivePath), true, 'archived memory must be restored to archivePath after rollback')
})

test('restoreBot marks sessionMissing and returns sessionWarning when unarchiveSession fails', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('helper')
  host.ctx.workspaceRegistry.unarchiveSession = async () => {
    throw new Error('simulated unarchive failure')
  }

  const res = await host.rt.restoreBot('helper')
  assert.equal(res.sessionWarning, true)
  assert.equal(host.rt.state.bots.helper.sessionMissing, 'helper')
})

test('archivedPathInside rejects missing botId and sibling prefix collision, and purge cleans coexisting and archivePath-less dirs', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      bot: { id: 'bot', name: 'Bot', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const archiveRoot = join(host.home, 'memory', 'archive')
  const siblingArchive = join(archiveRoot, 'bot-2-2026-01-01T00-00-00-000Z')
  mkdirSync(siblingArchive, { recursive: true })
  writeFileSync(join(siblingArchive, 'MEMORY.md'), '# sibling\n')

  // Missing botId or sibling prefix collision (`bot-2-...` for `bot`) must be rejected.
  assert.equal(await host.rt.purgeBotMemory(siblingArchive), false)
  assert.equal(await host.rt.purgeBotMemory(siblingArchive, 'bot'), false)
  assert.equal(await host.rt.restoreBotMemory('bot', siblingArchive), false)
  assert.equal(existsSync(siblingArchive), true, 'sibling Bot archive must never be deleted')

  // Coexisting active memory + archivePath: purgeDeletedBot removes both.
  const botMemDir = join(host.home, 'memory', 'bots', 'bot')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# bot\n')
  await host.rt.deleteBot('bot')
  const botArchive = host.rt.state.deletedBots[0].archivePath
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'STALE.md'), '# stale\n')
  await host.rt.purgeDeletedBot('bot')
  assert.equal(existsSync(botArchive), false)
  assert.equal(existsSync(botMemDir), false, 'purgeDeletedBot must also remove coexisting active memory dir')

  // Entry lacking archivePath still cleans up leftover memory/bots/<id> on purge.
  const orphanDir = join(host.home, 'memory', 'bots', 'orphan')
  mkdirSync(orphanDir, { recursive: true })
  writeFileSync(join(orphanDir, 'MEMORY.md'), '# orphan\n')
  host.rt.state.deletedBots.push({
    id: 'orphan',
    name: 'Orphan',
    role: '',
    instructions: '',
    deletedAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
    sessionIds: ['orphan'],
  })
  await host.rt.purgeDeletedBot('orphan')
  assert.equal(existsSync(orphanDir), false, 'purgeDeletedBot must clean leftover memory/bots/<id> even when archivePath is absent')
})

test('archiveBotMemory propagates failure and deleteBot aborts cleanly without mutating state', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      keeper: { id: 'keeper', name: 'Keeper', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const origArchive = host.rt.archiveBotMemory
  host.rt.archiveBotMemory = async () => {
    throw new Error('simulated archive EACCES')
  }
  await assert.rejects(() => host.rt.deleteBot('keeper'), /simulated archive EACCES/)
  host.rt.archiveBotMemory = origArchive

  assert.ok(host.rt.state.bots.keeper, 'Bot must remain active when archiveBotMemory fails')
  assert.equal(host.rt.state.deletedBots.length, 0, 'deletedBots must not be mutated when archiveBotMemory fails')
})

test('client Undo restore failure still shows error toast even if another toast replaced Undo', async () => {
  let uiState = { toast: null }
  let rejectRestore
  const actions = teamActions({
    call: (endpoint) => {
      if (endpoint === 'delete-bot') return Promise.resolve({ ok: true, value: {} })
      if (endpoint === 'restore-bot') {
        return new Promise((_resolve, reject) => { rejectRestore = reject })
      }
      return Promise.resolve({ ok: true, value: {} })
    },
    after: p => p,
    partFor: id => id,
    roster: { getSnapshot: () => ({ byId: { beta: { id: 'beta', name: 'Beta' } } }) },
    ui: {
      getSnapshot: () => uiState,
      set: (fn) => { uiState = typeof fn === 'function' ? fn(uiState) : fn },
    },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('beta')
  const undoRun = uiState.toast.action.run
  undoRun()
  // Simulate another unrelated toast taking over while restore-bot is in flight.
  uiState = { toast: { text: 'Other notice', token: Symbol('other') } }
  rejectRestore(new Error('Could not restore archived memory for Beta. The Bot remains in Recently deleted.'))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(uiState.toast.text, /Could not restore archived memory/)
})

test('i18n translates new recycle bin host errors in zh', async () => {
  const { installLocale, hostText, registerLocalePack } = await import('../src/client/i18n.js')
  const { ZH, HOST_ERRORS } = await import('../src/client/locales/zh.js')
  registerLocalePack('zh', { dict: ZH, hostErrors: HOST_ERRORS })
  const off = installLocale({
    getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }] }),
    register: () => () => {},
    bind: () => key => ZH[key] ?? key,
    subscribe: () => () => {},
  })
  try {
    assert.equal(
      hostText('Retention period must be between 1 and 365 days'),
      '保留天数必须在 1 到 365 天之间',
    )
    assert.equal(
      hostText('Could not restore archived memory for Beta: an active memory folder already exists. The Bot remains in Recently deleted.'),
      '无法恢复 Beta 的归档记忆：已存在非空活动记忆文件夹。该 Bot 仍保留在「最近删除」中。',
    )
    assert.equal(
      hostText('Could not restore archived memory for Beta. The Bot remains in Recently deleted.'),
      '无法恢复 Beta 的归档记忆，该 Bot 仍保留在「最近删除」中。',
    )
    assert.equal(
      hostText('Could not permanently delete archived memory for Beta. Try again.'),
      '无法永久删除 Beta 的归档记忆，请重试。',
    )
    assert.equal(
      hostText('Deleted Bot not found'),
      '未找到该已删除的 Bot',
    )
  } finally {
    off()
  }
})

test('RecentlyDeletedSection keeps retention SelectMenu when empty and renders non-finite deletedAt as unknown without expiring soon', async () => {
  const { build } = await import('esbuild')
  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { outputFiles } = await build({
    stdin: {
      contents: `export { settingsPage } from './src/client/settings-part.js'`,
      resolveDir: join(import.meta.dirname, '..'),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: x => x }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`Unexpected require: ${id}`)
  }
  new Function('require', 'module', 'exports', outputFiles[0].text)(req, mod, mod.exports)
  const { settingsPage } = mod.exports
  const h = React.createElement
  const baseActions = { openSettings: () => {}, setPrefs: async () => ({}), restoreBot: async () => ({}), purgeDeletedBot: async () => ({}), emptyDeletedBots: async () => ({}) }

  const emptyHtml = renderToStaticMarkup(h('div', null, settingsPage('bots', null, {
    roster: { bots: [], rooms: [], deletedBots: [], prefs: { deletedBotRetentionDays: 14 }, readOnly: false },
    actions: baseActions,
    run: p => p,
    dsh: {},
  })))
  assert.match(emptyHtml, /Recently deleted/)
  assert.match(emptyHtml, /Keep 14 days/, 'retention SelectMenu must stay visible even when recycle bin is empty')
  assert.doesNotMatch(emptyHtml, /Empty bin/, 'Empty bin button should be hidden when recycle bin is empty')

  const badDateHtml = renderToStaticMarkup(h('div', null, settingsPage('bots', null, {
    roster: {
      bots: [],
      rooms: [],
      deletedBots: [{ id: 'bad', name: 'BadDate', deletedAt: Number.NaN }],
      prefs: { deletedBotRetentionDays: 30 },
      readOnly: false,
    },
    actions: baseActions,
    run: p => p,
    dsh: {},
  })))
  assert.match(badDateHtml, /Deletion date unknown/)
  assert.doesNotMatch(badDateHtml, /Expiring soon/)
  assert.doesNotMatch(badDateHtml, /30 days left/)
})

test('store load filters null, non-object, invalid-id, and duplicate entries from corrupted deletedBots', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      null,
      undefined,
      'corrupt',
      42,
      ['nested'],
      {},
      { id: '   ', name: 'Blank' },
      { id: 'valid', name: 'Valid Bot', deletedAt: Date.now() },
      { id: 'valid', name: 'Duplicate Valid Bot', deletedAt: Date.now() },
    ],
  })
  t.after(() => host.stop())

  await host.rt.load()
  assert.deepEqual(
    host.rt.state.deletedBots.map(entry => entry.id),
    ['valid'],
    'corrupted and duplicate deletedBots entries must be stripped on load',
  )
  assert.equal(host.rt.state.deletedBots[0].name, 'Valid Bot')
})

test('coexisting non-empty active memory folder reports explicit conflict error (online and offline) and preserves both dirs', async (t) => {
  for (const memoryEnabled of [true, false]) {
    const host = startHost({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        analyst: { id: 'analyst', name: 'Research Analyst', role: '', instructions: 'Prompt', capabilities: [], packs: [] },
      },
    }, { memory: memoryEnabled })
    t.after(() => host.stop())

    await host.rt.load()
    const botMemDir = join(host.home, 'memory', 'bots', 'analyst')
    mkdirSync(botMemDir, { recursive: true })
    writeFileSync(join(botMemDir, 'MEMORY.md'), '# archived\n')
    await host.rt.deleteBot('analyst')

    const savedArchivePath = host.rt.state.deletedBots[0].archivePath
    assert.ok(savedArchivePath && existsSync(savedArchivePath))

    mkdirSync(botMemDir, { recursive: true })
    writeFileSync(join(botMemDir, 'CONFLICT.md'), 'keep me')

    await assert.rejects(
      () => host.rt.restoreBot('analyst'),
      /Could not restore archived memory for Research Analyst: an active memory folder already exists\. The Bot remains in Recently deleted\./,
    )
    assert.equal(existsSync(join(botMemDir, 'CONFLICT.md')), true, 'non-empty active memory folder must not be overwritten')
    assert.equal(existsSync(savedArchivePath), true, 'archived memory folder must be preserved')
    assert.equal(host.rt.state.bots.analyst, undefined)
    assert.equal(host.rt.state.deletedBots.length, 1)
  }
})

test('client Undo restore toast includes sessionWarning when unarchiveSession failed', async () => {
  let uiState = { toast: null }
  const actions = teamActions({
    call: (endpoint) => {
      if (endpoint === 'delete-bot') return Promise.resolve({ ok: true, value: {} })
      if (endpoint === 'restore-bot') {
        return Promise.resolve({ restoredBot: { id: 'beta', name: 'Beta', renamed: false, sessionWarning: true } })
      }
      return Promise.resolve({ ok: true, value: {} })
    },
    after: p => p,
    partFor: id => id,
    roster: { getSnapshot: () => ({ byId: { beta: { id: 'beta', name: 'Beta' } } }) },
    ui: {
      getSnapshot: () => uiState,
      set: (fn) => { uiState = typeof fn === 'function' ? fn(uiState) : fn },
    },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('beta')
  uiState.toast.action.run()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(uiState.toast.text, /Beta restored\./)
  assert.match(uiState.toast.text, /Chat history could not be unarchived; open the Bot to retry or start a fresh chat\./)
})

test('deleteBot aborts before irreversible teardown hooks when archiveBotMemory fails', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: 'Support', instructions: 'Assist', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const called = []
  const offDeleteHook = host.rt.onBotDelete((id) => { called.push(`hook:${id}`) })
  t.after(offDeleteHook)

  const origForgetTasks = host.rt.forgetBotTasks
  const origForgetPerms = host.rt.forgetBotPermissions
  const origRelease = host.rt.releaseBot
  const origArchive = host.rt.archiveBotMemory
  host.rt.forgetBotTasks = (bot) => { called.push(`tasks:${bot?.id}`); return origForgetTasks?.(bot) }
  host.rt.forgetBotPermissions = (id) => { called.push(`perms:${id}`); return origForgetPerms?.(id) }
  host.rt.releaseBot = async (id, sids) => { called.push(`release:${id}`); return origRelease?.(id, sids) }
  host.rt.archiveBotMemory = async () => { throw new Error('archive I/O failed') }

  await assert.rejects(() => host.rt.deleteBot('helper'), /archive I\/O failed/)

  host.rt.forgetBotTasks = origForgetTasks
  host.rt.forgetBotPermissions = origForgetPerms
  host.rt.releaseBot = origRelease
  host.rt.archiveBotMemory = origArchive

  assert.deepEqual(called, [], 'no irreversible teardown may run when archiveBotMemory fails')
  assert.equal(host.rt.state.bots.helper?.name, 'Helper', 'Bot must remain intact in state.bots')
  assert.equal(host.rt.state.deletedBots.length, 0, 'deletedBots must remain empty')
  assert.equal(host.rt.deletingBots.has('helper'), false, 'deletingBots must be cleaned up')
})

test('purgeDeletedBot, emptyDeletedBots, and purgeExpiredDeletedBots persist state before deleting archived memory on disk', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Keep me', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const memDir = join(host.home, 'memory', 'bots', 'helper')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# preserved across save failure\n')

  await host.rt.deleteBot('helper')
  const entry = host.rt.state.deletedBots.find(item => item.id === 'helper')
  assert.ok(entry?.archivePath && existsSync(entry.archivePath))
  // Backdate deletedAt so purgeExpiredDeletedBots also targets this entry.
  entry.deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  await host.rt.save({ required: true })

  const origSave = host.rt.save
  host.rt.save = async () => { throw new Error('disk full') }

  await assert.rejects(() => host.rt.purgeDeletedBot('helper'), /disk full/)
  assert.equal(existsSync(entry.archivePath), true, 'purgeDeletedBot must not delete archived memory before save succeeds')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'helper'), true)

  await assert.rejects(() => host.rt.emptyDeletedBots(), /disk full/)
  assert.equal(existsSync(entry.archivePath), true, 'emptyDeletedBots must not delete archived memory before save succeeds')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'helper'), true)

  await assert.rejects(() => host.rt.purgeExpiredDeletedBots(Date.now()), /disk full/)
  assert.equal(existsSync(entry.archivePath), true, 'purgeExpiredDeletedBots must not delete archived memory before save succeeds')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'helper'), true)

  host.rt.save = origSave

  // Because archived memory remained intact on disk, restoreBot still succeeds cleanly.
  await host.rt.restoreBot('helper')
  assert.equal(existsSync(join(memDir, 'MEMORY.md')), true, 'restored Bot memory must still exist after earlier purge save failures')
})

test('restoringBots protects newly restored active memory before state.bots is written', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Prompt', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const memDir = join(host.home, 'memory', 'bots', 'helper')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# in-flight restore memory\n')
  await host.rt.deleteBot('helper')

  const archivePath = host.rt.state.deletedBots[0].archivePath
  assert.ok(archivePath && existsSync(archivePath))

  let sawRestoringDuringDefer = false
  let purgeBlockedDuringRestore = false
  const origCheckPrivacy = host.rt.checkPrivacyChange
  host.rt.checkPrivacyChange = async (bot, spec) => {
    const res = await origCheckPrivacy?.(bot, spec)
    if (spec?.defer === true && bot?.id === 'helper') {
      sawRestoringDuringDefer = host.rt.restoringBots.has('helper') && host.rt.state.bots.helper === undefined
      // While restoreBot is yielded after renaming archivePath -> memory/bots/helper
      // and before writing state.bots.helper, memory guards must treat the Bot as restoring.
      const purged = await host.rt.purgeBotMemory(archivePath, 'helper')
      purgeBlockedDuringRestore = purged === false && existsSync(join(memDir, 'MEMORY.md'))
    }
    return res
  }

  await host.rt.restoreBot('helper')
  host.rt.checkPrivacyChange = origCheckPrivacy

  assert.equal(sawRestoringDuringDefer, true, 'restoringBots must contain the Bot during deferred privacy verification')
  assert.equal(purgeBlockedDuringRestore, true, 'memory guard must refuse touching active memory while Bot is in restoringBots')
  assert.equal(host.rt.restoringBots.has('helper'), false, 'restoringBots must be cleared after restoreBot completes')
  assert.equal(existsSync(join(memDir, 'MEMORY.md')), true, 'restored active memory must remain intact')
})

test('restoreBot drops section-local pinOrder when sectionId was deleted, while preserving ungrouped pinOrder', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    sections: [{ id: 'sec-ops', name: 'Ops' }],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      grouped: { id: 'grouped', name: 'Grouped', role: '', instructions: '', capabilities: [], packs: [], sectionId: 'sec-ops', pinned: true, pinOrder: 3 },
      ungrouped: { id: 'ungrouped', name: 'Ungrouped', role: '', instructions: '', capabilities: [], packs: [], pinned: true, pinOrder: 2 },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('grouped')
  await host.rt.deleteBot('ungrouped')

  // Remove the section while `grouped` is in the recycle bin.
  host.rt.state.sections = []
  await host.rt.save({ required: true })

  await host.rt.restoreBot('grouped')
  await host.rt.restoreBot('ungrouped')

  assert.equal(host.rt.state.bots.grouped.sectionId, undefined, 'deleted sectionId must be removed')
  assert.equal(host.rt.state.bots.grouped.pinOrder, undefined, 'section-local pinOrder must be cleared when sectionId was deleted')
  assert.equal(host.rt.state.bots.grouped.pinned, true)
  assert.equal(host.rt.state.bots.ungrouped.sectionId, undefined)
  assert.equal(host.rt.state.bots.ungrouped.pinOrder, 2, 'ungrouped pinOrder must be preserved on restore')
})

test('store load migrates inline segment.note entries inside state.deletedBots out of state.json', async (t) => {
  const inlineNote = 'Handover note for a deleted Bot segment that should migrate out of state.json'
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'writer',
        name: 'Writer',
        role: '',
        instructions: '',
        deletedAt: Date.now(),
        sessionId: 'writer-part-2',
        sessionIds: ['writer-part-1', 'writer-part-2'],
        segments: [{ sessionId: 'writer-part-1', note: inlineNote }],
      },
    ],
  })
  t.after(() => host.stop())

  await host.rt.load()

  const seg = host.rt.state.deletedBots[0]?.segments?.[0]
  assert.equal(seg?.note, undefined, 'inline segment.note on deletedBots should be migrated out of state')
  assert.equal(seg?.hasNote, true, 'migrated deletedBots segment should be marked hasNote: true')
  assert.equal(host.rt.readSegmentNote?.(seg), inlineNote, 'migrated segment note should be readable from segment-notes store')
})

test('recoverMissingSession retries unarchiveSession for archived sessions instead of orphaning chat history', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Help', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.deleteBot('helper')

  // Simulate transient unarchiveSession failure during restoreBot.
  let failUnarchive = true
  const unarchivedIds = []
  host.ctx.workspaceRegistry.unarchiveSession = async (sid) => {
    if (failUnarchive) throw new Error('transient registry error')
    unarchivedIds.push(sid)
  }
  const restored = await host.rt.restoreBot('helper')
  assert.equal(restored.sessionWarning, true)
  assert.equal(host.rt.state.bots.helper.sessionMissing, 'helper')

  // Now recoverMissingSession encounters archived: true, retries unarchiveSession, and recovers in place.
  failUnarchive = false
  let resolveCalls = 0
  host.rt.resolveAgent = async (sid) => {
    resolveCalls += 1
    if (resolveCalls === 1) {
      throw Object.assign(new Error('archived'), { code: 'session/not-found', archived: true })
    }
    return { session: { id: sid } }
  }
  const result = await host.rt.recoverMissingSession('helper')
  assert.equal(result.sessionId, 'helper', 'should recover original archived session instead of creating blank one')
  assert.equal(unarchivedIds.includes('helper'), true)
  assert.equal(host.rt.state.bots.helper.sessionMissing, undefined)
})

test('deleteBot rolls back archived memory if a pre-commit hook fails', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      flaky: { id: 'flaky', name: 'Flaky', role: '', instructions: 'Keep', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', 'flaky')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Flaky memory\n')

  const off = host.rt.onBotDelete(async () => {
    throw new Error('pre-commit hook failure')
  })
  t.after(off)

  await assert.rejects(() => host.rt.deleteBot('flaky'), /pre-commit hook failure/)
  assert.ok(host.rt.state.bots.flaky, 'Bot must remain in state.bots')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(join(activeDir, 'MEMORY.md')), true, 'archived memory must be rolled back to active dir')
})

test('commitPurgedEntry keeps privateArchives.archivePath on disk until after purgeBotMemory finishes', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      'team.lead': { id: 'team.lead', name: 'Team Lead', role: '', instructions: 'Secret', private: true, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', createHash('sha256').update('team.lead').digest('hex').slice(0, 32))
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Secret hashed archive\n')

  await host.rt.deleteBot('team.lead')
  const archivePath = host.rt.state.deletedBots.find(e => e.id === 'team.lead')?.archivePath
  assert.ok(archivePath && existsSync(archivePath))

  let archivePathDuringPurge
  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async (path, botId) => {
    const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
    archivePathDuringPurge = disk.privateArchives?.find(p => p.id === 'team.lead')?.archivePath
    return origPurge(path, botId)
  }

  await host.rt.purgeDeletedBot('team.lead')
  assert.equal(archivePathDuringPurge, archivePath, 'privateArchives.archivePath must remain persisted on disk while archive folder is still being deleted')
  const afterDisk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  assert.equal(afterDisk.privateArchives?.find(p => p.id === 'team.lead')?.archivePath, undefined, 'privateArchives.archivePath must be cleared after purgeBotMemory succeeds')
})

test('purgeBotMemory removes activeDir before targetArchive so activeDir failure preserves archivePath for rollback', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())

  await host.rt.load()
  const activeDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Original archive memory\n')
  await host.rt.deleteBot('vault')

  const archivePath = host.rt.state.deletedBots.find(e => e.id === 'vault')?.archivePath
  assert.ok(archivePath && existsSync(archivePath))

  // Recreate a non-deletable activeDir.
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'stray.md'), 'stray')
  chmodSync(activeDir, 0o555)
  try {
    await assert.rejects(() => host.rt.purgeDeletedBot('vault'), /Could not permanently delete archived memory/)
    assert.equal(existsSync(join(archivePath, 'MEMORY.md')), true, 'targetArchive must remain intact when activeDir removal fails')
    assert.ok(host.rt.state.deletedBots.some(e => e.id === 'vault' && e.archivePath === archivePath))
  } finally {
    chmodSync(activeDir, 0o755)
  }
})

test('non-finite deletedAt is normalized on load and never immediately purged as expired', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'w2', name: 'Writer', role: '', instructions: 'Keep me', deletedAt: null },
    ],
  })
  t.after(() => host.stop())

  await host.rt.load()
  await host.rt.whenMemoryReady()

  const entry = host.rt.state.deletedBots.find(e => e.id === 'w2')
  assert.ok(entry, 'entry with null deletedAt must not be immediately purged on startup')
  assert.equal(Number.isFinite(entry.deletedAt), true, 'null deletedAt must be normalized to a finite timestamp')

  // Even if mutated in memory to NaN, purgeExpiredDeletedBots must not purge it.
  entry.deletedAt = Number.NaN
  const sweep = await host.rt.purgeExpiredDeletedBots()
  assert.equal(sweep.purged, 0)
  assert.ok(host.rt.state.deletedBots.some(e => e.id === 'w2'))
})

test('shared sessionId across deletedBots does not clobber migrated notes or delete still-referenced note files on purge', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'b1',
        name: 'Bot 1',
        role: '',
        instructions: '',
        deletedAt: Date.now(),
        sessionIds: ['shared-seg-1'],
        segments: [{ sessionId: 'shared-seg-1', note: 'Alpha handover' }],
      },
      {
        id: 'b2',
        name: 'Bot 2',
        role: '',
        instructions: '',
        deletedAt: Date.now(),
        sessionIds: ['shared-seg-1'],
        segments: [{ sessionId: 'shared-seg-1', note: 'Beta handover' }],
      },
    ],
  })
  t.after(() => host.stop())

  await host.rt.load()
  const b1Seg = host.rt.state.deletedBots.find(e => e.id === 'b1')?.segments?.[0]
  const b2Seg = host.rt.state.deletedBots.find(e => e.id === 'b2')?.segments?.[0]
  assert.equal(host.rt.readSegmentNote?.(b1Seg), 'Alpha handover', 'first segment note must not be overwritten')
  assert.equal(b2Seg?.note, 'Beta handover', 'conflicting second segment must keep its inline note intact')

  // Purging b2 must NOT delete the external note file still referenced by b1.
  await host.rt.purgeDeletedBot('b2')
  assert.equal(host.rt.readSegmentNote?.(b1Seg), 'Alpha handover', 'purging b2 must not delete segment note still referenced by b1')
})

test('store load rejects __proto__/constructor/prototype IDs and sanitizes malformed deletedBots fields', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: '__proto__', name: 'Proto', deletedAt: Date.now() },
      { id: 'constructor', name: 'Ctor', deletedAt: Date.now() },
      {
        id: 'malformed',
        name: { bad: true },
        role: 123,
        instructions: null,
        segments: 'not-an-array',
        tasks: { bad: true },
        sessionIds: 'abc',
        workDir: 42,
        archivePath: {},
        deletedAt: Date.now(),
      },
    ],
  })
  t.after(() => host.stop())

  await host.rt.load()
  assert.deepEqual(host.rt.state.deletedBots.map(e => e.id), ['malformed'])
  const entry = host.rt.state.deletedBots[0]
  assert.equal(entry.name, 'Bot')
  assert.equal(entry.segments, undefined)
  assert.equal(entry.tasks, undefined)
  assert.equal(entry.sessionIds, undefined)
  assert.equal(entry.workDir, undefined)
  assert.equal(entry.archivePath, undefined)

  const { bot } = await host.rt.restoreBot('malformed')
  assert.equal(bot.id, 'malformed')
  assert.equal(bot.name, 'Bot')
  assert.equal(Object.hasOwn(host.rt.state.bots, 'malformed'), true)
})

test('restoreBotMemory and purgeBotMemory reject symlinked archive paths outside memory/archive', async (t) => {
  if (process.platform === 'win32') return
  const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-symlink-outside-'))
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
  writeFileSync(join(outsideDir, 'SENTINEL.txt'), 'must not touch')

  for (const memoryEnabled of [true, false]) {
    const host = startHost({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      },
      deletedBots: [
        { id: 'symbot', name: 'SymBot', role: '', instructions: '', deletedAt: Date.now() },
      ],
    }, { memory: memoryEnabled })
    t.after(() => host.stop())
    await host.rt.load()

    const archiveRoot = join(host.home, 'memory', 'archive')
    mkdirSync(archiveRoot, { recursive: true })
    const symlinkArchive = join(archiveRoot, 'symbot-2026-01-01T00-00-00-000Z')
    symlinkSync(outsideDir, symlinkArchive)

    assert.equal(await host.rt.restoreBotMemory('symbot', symlinkArchive), false, 'restoreBotMemory must reject symlink archive')
    assert.equal(await host.rt.purgeBotMemory(symlinkArchive, 'symbot'), false, 'purgeBotMemory must reject symlink archive')
    assert.equal(existsSync(join(outsideDir, 'SENTINEL.txt')), true, 'outside symlink target must remain untouched')
  }
})

test('rollbackBotMemoryArchive refuses when disk state.json marks bot deleted, and startup reconcile recovers orphaned archive for live bot', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      reconcileMe: { id: 'reconcileMe', name: 'ReconcileMe', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeDir = join(host.home, 'memory', 'bots', 'reconcileMe')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# live memory\n')
  const archivePath = await host.rt.archiveBotMemory('reconcileMe')
  assert.ok(archivePath && existsSync(archivePath))
  assert.equal(existsSync(activeDir), false)

  // Simulate another process having committed deletion of reconcileMe to disk state.json.
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  delete disk.bots.reconcileMe
  disk.deletedBots = [{ id: 'reconcileMe', name: 'ReconcileMe', deletedAt: Date.now(), archivePath }]
  writeFileSync(join(host.home, 'state.json'), JSON.stringify(disk))

  assert.equal(
    await host.rt.rollbackBotMemoryArchive('reconcileMe', archivePath),
    false,
    'rollbackBotMemoryArchive must refuse when disk state.json marks bot deleted',
  )
  assert.equal(existsSync(activeDir), false)
  assert.equal(existsSync(archivePath), true)

  // Now simulate crash where bot is still active in state.json and archive is unreferenced.
  disk.bots.reconcileMe = { id: 'reconcileMe', name: 'ReconcileMe', role: '', instructions: '', capabilities: [], packs: [] }
  disk.deletedBots = []
  writeFileSync(join(host.home, 'state.json'), JSON.stringify(disk))

  const host2 = startHost(undefined, { home: host.home })
  t.after(() => host2.stop())
  await host2.rt.load()
  await host2.rt.whenMemoryReady()

  assert.equal(existsSync(join(activeDir, 'MEMORY.md')), true, 'startup reconciliation must recover orphaned archive for live Bot')
  assert.equal(existsSync(archivePath), false, 'recovered orphaned archive should be moved back to active dir')
})

test('prototype property name toString as botId is handled safely with Object.hasOwn in memory.js', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'toString', name: 'ToStringBot', role: '', instructions: '', deletedAt: Date.now() },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const archiveRoot = join(host.home, 'memory', 'archive')
  const archivePath = join(archiveRoot, 'toString-2026-01-01T00-00-00-000Z')
  mkdirSync(archivePath, { recursive: true })
  writeFileSync(join(archivePath, 'MEMORY.md'), '# toString memory\n')
  host.rt.state.deletedBots[0].archivePath = archivePath
  await host.rt.save({ required: true })

  // Must not treat Object.prototype.toString as an active bot in state.bots.
  const purged = await host.rt.purgeBotMemory(archivePath, 'toString')
  assert.equal(purged, true, 'purgeBotMemory must not be blocked by Object.prototype.toString')
  assert.equal(existsSync(archivePath), false)
})

test('restoreBot rejects with ELOCKLOST when adopt bumps write lease mid-restore and does not touch adopted bot', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      alpha: { id: 'alpha', name: 'Alpha', role: '', instructions: 'Old', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  const memDir = join(host.home, 'memory', 'bots', 'alpha')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# alpha\n')
  await host.rt.deleteBot('alpha')

  const origRestoreMem = host.rt.restoreBotMemory
  host.rt.restoreBotMemory = async (botId, path) => {
    const res = await origRestoreMem(botId, path)
    // Simulate concurrent adopt() reloading state from another process where alpha was already restored.
    writeFileSync(join(host.home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        alpha: { id: 'alpha', name: 'Alpha Adopted', role: '', instructions: 'Fresh', capabilities: [], packs: [] },
      },
      deletedBots: [],
    }))
    rmSync(join(host.home, 'state.lock'), { force: true })
    await host.rt.refresh()
    return res
  }

  await assert.rejects(() => host.rt.restoreBot('alpha'), err => err?.code === 'ELOCKLOST')
  host.rt.restoreBotMemory = origRestoreMem

  assert.equal(host.rt.state.bots.alpha?.name, 'Alpha Adopted', 'adopted active Bot must not be overwritten or deleted by stale restoreBot')
})

test('commitPurgedEntry does not resurrect stale entry after adopt bumps write lease', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      beta: { id: 'beta', name: 'Beta', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const memDir = join(host.home, 'memory', 'bots', 'beta')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# beta\n')
  await host.rt.deleteBot('beta')

  const origPurgeMem = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async () => {
    // Simulate adopt() replacing state while purgeBotMemory fails.
    writeFileSync(join(host.home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        beta: { id: 'beta', name: 'Beta Restored Elsewhere', role: '', instructions: '', capabilities: [], packs: [] },
      },
      deletedBots: [],
    }))
    rmSync(join(host.home, 'state.lock'), { force: true })
    await host.rt.refresh()
    return false
  }

  await assert.rejects(() => host.rt.purgeDeletedBot('beta'), /Could not permanently delete archived memory/)
  host.rt.purgeBotMemory = origPurgeMem

  assert.equal(host.rt.state.bots.beta?.name, 'Beta Restored Elsewhere')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'beta'), false, 'stale purge rollback must not resurrect entry after adopt')
})

test('deleteBot defers forgetBotTasks/releaseBot until after saveForDelete commits (ELOCKLOST rolls back; non-lock EIO preserves baseline contract and client pulls roster)', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      transient: { id: 'transient', name: 'Transient', role: '', instructions: 'Keep me', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeDir = join(host.home, 'memory', 'bots', 'transient')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Transient memory\n')

  const ranAfterCommit = []
  const origForgetTasks = host.rt.forgetBotTasks
  const origReleaseBot = host.rt.releaseBot
  host.rt.forgetBotTasks = (bot) => { ranAfterCommit.push(`tasks:${bot?.id}`); return origForgetTasks?.(bot) }
  host.rt.releaseBot = async (id, sids, fallback) => { ranAfterCommit.push(`release:${id}`); return origReleaseBot?.(id, sids, fallback) }

  // 1. ELOCKLOST pre-commit abort: rolls back state + memory and does NOT run forgetBotTasks/releaseBot/archiveSession.
  const origSave = host.rt.save
  host.rt.save = async () => {
    throw Object.assign(new Error('lock lost during save'), { code: 'ELOCKLOST' })
  }
  await assert.rejects(() => host.rt.deleteBot('transient'), /lock lost during save/)
  assert.ok(host.rt.state.bots.transient, 'ELOCKLOST must roll back Bot into state.bots')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'transient'), false, 'ELOCKLOST must roll back state.deletedBots')
  assert.equal(existsSync(join(activeDir, 'MEMORY.md')), true, 'ELOCKLOST must roll back archived memory')
  assert.deepEqual(ranAfterCommit, [], 'forgetBotTasks and releaseBot must not run when saveForDelete aborts with ELOCKLOST')
  assert.equal(host.archived.includes('transient'), false, 'sessions must not be archived on ELOCKLOST')

  // 2. Non-lock EIO: preserves baseline contract (roster.test.js:1818) — keeps deleted state in memory for next save and stops sessions.
  let failedOnce = false
  host.rt.save = async (opts) => {
    if (!failedOnce) {
      failedOnce = true
      throw new Error('simulated transient EIO')
    }
    return origSave(opts)
  }

  await assert.rejects(() => host.rt.deleteBot('transient'), /simulated transient EIO/)
  host.rt.save = origSave
  host.rt.forgetBotTasks = origForgetTasks
  host.rt.releaseBot = origReleaseBot

  assert.equal(host.rt.state.bots.transient, undefined)
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'transient'), true)
  assert.deepEqual(ranAfterCommit, ['tasks:transient', 'release:transient'])

  // Verify client actions.deleteBot refreshes roster even when delete-bot rejects.
  let pulls = 0
  const actions = teamActions({
    call: async () => { throw new Error('simulated transient EIO') },
    after: p => p.then(async (v) => { pulls += 1; return v }),
    partFor: id => id,
    roster: { getSnapshot: () => ({ byId: { transient: { id: 'transient', name: 'Transient' } } }) },
    ui: { getSnapshot: () => ({}), set: () => {} },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })
  await assert.rejects(() => actions.deleteBot('transient'), /simulated transient EIO/)
  assert.equal(pulls, 1, 'client deleteBot must pull roster on rejection to stay in sync with host')
})

test('concurrent purgeExpiredDeletedBots overlap awaits in-flight purge without misreporting skipped', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      oldBot: { id: 'oldBot', name: 'OldBot', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.deleteBot('oldBot')
  host.rt.state.deletedBots[0].deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  await host.rt.save({ required: true })

  let releasePurge
  let markPurgeEntered
  const purgeEntered = new Promise((resolve) => { markPurgeEntered = resolve })
  const origPurgeMem = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async (path, botId) => {
    const wait = new Promise((resolve) => { releasePurge = resolve })
    markPurgeEntered()
    await wait
    return origPurgeMem(path, botId)
  }

  const p1 = host.rt.purgeExpiredDeletedBots(Date.now())
  await purgeEntered
  const p2 = host.rt.purgeExpiredDeletedBots(Date.now())
  await new Promise(resolve => setTimeout(resolve, 20))
  releasePurge()

  const [r1, r2] = await Promise.all([p1, p2])
  host.rt.purgeBotMemory = origPurgeMem

  assert.equal(r1.purged + r2.purged, 1)
  assert.equal(r1.skipped, 0)
  assert.equal(r2.skipped, 0, 'overlapping sweep must not count already-purged entry as skipped')
})

test('adopt and restoreBot sanitize corrupted sessionState, agentPresetDefaultPending, model, tasks, and conflicting sessionId', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', sessionId: 'chief-sid', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'corrupt',
        name: 'Corrupt',
        role: '',
        instructions: '',
        deletedAt: Date.now(),
        sessionId: 'chief-sid',
        sessionIds: ['chief-sid', 'corrupt-own'],
        model: { bad: true },
        appliedModel: 123,
        agentPresetDefaultPending: 'not-an-array',
        tasks: [null, 'bad', { id: 't1', status: 'running', title: 'Task' }],
        sessionState: {
          closedCards: {
            'corrupt-own': { c1: { ok: true } },
            'chief-sid': { forged: true },
            '__proto__': { polluted: true },
            'foreign-sid': { bad: true },
          },
          questions: {
            'corrupt-own': null,
          },
          exchangeTurns: {
            'corrupt-own': 'not-an-array',
          },
        },
      },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const res = await host.rt.restoreBot('corrupt')
  const bot = host.rt.state.bots.corrupt
  assert.equal(res.sessionWarning, true, 'conflicting sessionId must trigger sessionWarning')
  assert.equal(bot.sessionId, undefined, 'conflicting sessionId owned by active Bot must be cleared')
  assert.equal(bot.sessionMissing, 'corrupt', 'sessionMissing must match rt.chatOf(bot.id) so recovery can clear it')
  assert.equal(bot.model, undefined)
  assert.equal(bot.appliedModel, undefined)
  assert.equal(bot.agentPresetDefaultPending, undefined)
  assert.equal(bot.tasks.length, 1)
  assert.equal(bot.tasks[0].status, 'stopped')
  assert.deepEqual(host.rt.state.closedCards['corrupt-own'], { c1: { ok: true } })
  assert.equal(host.rt.state.closedCards['chief-sid'], undefined, 'must not overwrite another active Bot sessionState')
  assert.equal(host.rt.state.closedCards['foreign-sid'], undefined, 'must not restore foreign sessionState')
  assert.equal(host.rt.state.questions['corrupt-own'], undefined, 'null card table entry must be dropped')
  assert.equal(host.rt.state.exchangeTurns['corrupt-own'], undefined, 'non-array exchangeTurns must be dropped')
  assert.equal(({}).polluted, undefined, 'prototype pollution must be prevented')
})

test('recoverMissingSession rethrows non-missing unarchiveSession errors and never pushes unarchived lostId into segments', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Help', sessionId: 'helper', sessionMissing: 'helper', capabilities: [], packs: [] },
    },
    questions: { helper: { callId: 'q1', prompt: 'Still pending' } },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Case 1: unarchiveSession fails with transient I/O error -> must rethrow without creating fresh session or clearing questions.
  const origResolveAgent = host.rt.resolveAgent
  let helperArchived = true
  host.rt.resolveAgent = async (sid, ...args) => {
    if (sid === 'helper') {
      throw Object.assign(new Error(helperArchived ? 'archived' : 'missing'), {
        code: 'session/not-found',
        ...(helperArchived ? { archived: true } : {}),
      })
    }
    return origResolveAgent(sid, ...args)
  }
  host.ctx.workspaceRegistry.unarchiveSession = async () => {
    throw new Error('registry disk locked')
  }
  await assert.rejects(() => host.rt.recoverMissingSession('helper'), /registry disk locked/)
  assert.equal(host.rt.state.bots.helper.sessionId, 'helper', 'must not replace sessionId on transient unarchiveSession error')
  assert.deepEqual(host.rt.state.questions.helper, { callId: 'q1', prompt: 'Still pending' }, 'must not dismiss pending questions on transient error')

  // Case 2: unarchiveSession succeeds, but retry resolveAgent still says missing -> creates fresh session,
  // does NOT push lostId into bot.segments, and best-effort re-archives lostId.
  const rearchived = []
  host.rt.createSession = async () => 'fresh-helper-session'
  host.ctx.workspaceRegistry.unarchiveSession = async () => { helperArchived = false }
  host.ctx.workspaceRegistry.archiveSession = async (sid) => { rearchived.push(sid) }
  const result = await host.rt.recoverMissingSession('helper')
  assert.equal(result.sessionId, 'fresh-helper-session')
  assert.equal(Boolean(host.rt.state.bots.helper.segments?.some(s => s?.sessionId === 'helper')), false, 'lostId must not be pushed into bot.segments')
  assert.equal(rearchived.includes('helper'), true, 'unarchived lostId should be best-effort re-archived after fallback')
})

test('emptyDeletedBots({ ids }) only purges snapshotted IDs and leaves newly deleted Bots intact', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      a: { id: 'a', name: 'A', role: '', instructions: '', capabilities: [], packs: [] },
      b: { id: 'b', name: 'B', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('a')
  const snapshotIds = host.rt.state.deletedBots.map(e => e.id)
  await host.rt.deleteBot('b')

  const result = await host.rt.emptyDeletedBots({ ids: snapshotIds })
  assert.equal(result.purged, 1)
  assert.deepEqual(host.rt.state.deletedBots.map(e => e.id), ['b'], 'newly deleted Bot must remain in recycle bin when emptying snapshot IDs')

  // Verify client action forwards ids payload to host endpoint.
  const sent = []
  const actions = teamActions({
    call: async (endpoint, body) => { sent.push({ endpoint, body }); return { ok: true, value: {} } },
    after: p => p,
    partFor: id => id,
    roster: { getSnapshot: () => ({ byId: {} }) },
    ui: { getSnapshot: () => ({}), set: () => {} },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })
  await actions.emptyDeletedBots(['a', 'c'])
  assert.deepEqual(sent, [{ endpoint: 'empty-deleted-bots', body: { ids: ['a', 'c'] } }])
})

test('deleteBot captures write lease early, passes lease to saveForDelete, and runs restore hooks on pre-commit hook failure', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Assist', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // 1. Pre-commit hook failure after an earlier hook ran must trigger restore hooks to clear tombstones.
  // Note: onBotDelete runs pre-commit hooks in reverse install order (LIFO), so register hook2 first.
  const events = []
  const offHook2 = host.rt.onBotDelete(() => { throw new Error('hook2 boom') })
  const offHook1 = host.rt.onBotDelete((id) => { events.push(`del1:${id}`) })
  const offRestore = host.rt.onBotRestore((id) => { events.push(`restore:${id}`) })
  t.after(() => { offHook1(); offHook2(); offRestore() })

  await assert.rejects(() => host.rt.deleteBot('helper'), /hook2 boom/)
  assert.deepEqual(events, ['del1:helper', 'restore:helper'])
  assert.ok(host.rt.state.bots.helper, 'Bot must stay alive after pre-commit hook failure')
  offHook1()
  offHook2()

  // 2. Write lease captured before archiveBotMemory is checked and passed to saveForDelete.
  const origArchive = host.rt.archiveBotMemory
  const archivedSessions = []
  host.ctx.workspaceRegistry.archiveSession = async (sid) => { archivedSessions.push(sid) }
  host.rt.archiveBotMemory = async (id) => {
    const path = await origArchive(id)
    // Simulate another host adopting state (bumping write lease) during archiveBotMemory.
    writeFileSync(join(host.home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
        helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Assist', capabilities: [], packs: [] },
      },
      deletedBots: [],
    }))
    await host.rt.refresh()
    return path
  }
  await assert.rejects(() => host.rt.deleteBot('helper'), (err) => err?.code === 'ELOCKLOST')
  host.rt.archiveBotMemory = origArchive
  assert.deepEqual(archivedSessions, [], 'lock-lost deleteBot must not archive sessions')
  assert.ok(host.rt.state.bots.helper, 'Bot must stay in adopted state after ELOCKLOST')
})

test('adopt and restoreBot enforce strict sessionState card shapes and sanitize mentionNames and task session conflicts', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', sessionId: 'chief-sid', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'corrupt',
        name: 'Corrupt',
        role: '',
        instructions: '',
        deletedAt: Date.now(),
        sessionId: 'corrupt-own',
        mentionNames: ['bad', null, { name: '' }, { name: 'OldName', until: 1000 }, { name: 'BadUntil', until: 'nope' }],
        tasks: [
          {
            id: 't1',
            status: 'running',
            sessionId: 'chief-sid',
            segments: 'not-an-array',
            inheritedSegments: [null, { sessionId: '' }, { sessionId: 'chief-sid' }, { sessionId: 'corrupt-seg' }],
          },
          {
            id: 't2',
            status: 'done',
            sessionId: 'corrupt-task-own',
            segments: [{ sessionId: 'chief-sid' }, { sessionId: 'corrupt-task-seg' }],
            inheritedSegments: 'bad',
          },
        ],
        sessionState: {
          questions: {
            'corrupt-own': { id: 'q1', options: {} },
            'corrupt-task-own': {},
          },
          views: {
            'corrupt-own': {},
            'corrupt-task-own': { id: 'v1', view: 'not-an-object' },
          },
          resolvedViews: { 'corrupt-own': {} },
          closedCards: { 'corrupt-own': { c1: 'dismissed' } },
        },
      },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const { bot } = await host.rt.restoreBot('corrupt')
  assert.deepEqual(bot.mentionNames, [{ name: 'OldName', until: 1000 }])
  assert.equal(bot.tasks[0].status, 'stopped')
  assert.equal(bot.tasks[0].sessionId, undefined, 'task sessionId conflicting with another active Bot must be stripped')
  assert.equal(bot.tasks[0].segments, undefined, 'non-array task.segments must be stripped')
  assert.deepEqual(bot.tasks[0].inheritedSegments, [{ sessionId: 'corrupt-seg' }], 'corrupted and conflicting inheritedSegments must be stripped')
  assert.equal(bot.tasks[1].sessionId, 'corrupt-task-own')
  assert.deepEqual(bot.tasks[1].segments, [{ sessionId: 'corrupt-task-seg' }])
  assert.equal(bot.tasks[1].inheritedSegments, undefined)
  assert.equal(host.rt.state.questions['corrupt-own'], undefined, 'malformed question options must be dropped')
  assert.equal(host.rt.state.questions['corrupt-task-own'], undefined, 'empty question card must be dropped')
  assert.equal(host.rt.state.views['corrupt-own'], undefined, 'empty view card must be dropped')
  assert.equal(host.rt.state.views['corrupt-task-own'], undefined, 'malformed view card must be dropped')
  assert.equal(host.rt.state.resolvedViews['corrupt-own'], undefined, 'empty resolvedViews bucket must be dropped')
  assert.deepEqual(host.rt.state.closedCards['corrupt-own'], { c1: 'dismissed' }, 'valid closedCards must survive')
})

test('commitPurgedEntry records durable pendingPurges and startup sweep compensates interrupted purge', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-pending-purge-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', private: true, capabilities: [], packs: [] },
    },
  }, { home })
  await host.rt.load()

  const memDir = join(home, 'memory', 'bots', 'vault')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# vault secret\n')
  await host.rt.deleteBot('vault')

  const entry = host.rt.state.deletedBots.find(e => e.id === 'vault')
  assert.ok(entry?.archivePath && existsSync(entry.archivePath))

  // Simulate a crash right after Phase 1 save (entry removed from deletedBots, pendingPurges persisted, disk archive still present),
  // then restart on the same home so startup sweep compensates the interrupted purge.
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  disk.deletedBots = []
  disk.pendingPurges = [{ id: 'vault', archivePath: entry.archivePath, deletedAt: entry.deletedAt }]
  await host.stop({ removeHome: false })
  writeFileSync(join(home, 'state.json'), JSON.stringify(disk))

  const restarted = startHost(undefined, { home })
  t.after(() => restarted.stop())
  await restarted.rt.load()
  await restarted.rt.whenMemoryReady()
  assert.equal(existsSync(entry.archivePath), false, 'pendingPurges compensation must delete orphaned archive on disk')
  assert.equal(restarted.rt.state.pendingPurges, undefined, 'pendingPurges must be cleared after compensation')
  const afterDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(afterDisk.privateArchives?.find(p => p.id === 'vault')?.archivePath, undefined, 'privateArchives.archivePath must be cleared')
})

test('purgeBotMemory rejects symlinked memory/bots parent and stages targetArchive deletion; startup sweeps .purging-* dirs', async (t) => {
  if (process.platform === 'win32') return
  const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-bots-symlink-'))
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
  mkdirSync(join(outsideDir, 'symbot'), { recursive: true })
  writeFileSync(join(outsideDir, 'symbot', 'KEEP.txt'), 'outside')

  for (const memoryEnabled of [true, false]) {
    const host = startHost({
      version: 1,
      mainBotIds: ['chief'],
      bots: { chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] } },
      deletedBots: [{ id: 'symbot', name: 'SymBot', role: '', instructions: '', deletedAt: Date.now() }],
    }, { memory: memoryEnabled })
    t.after(() => host.stop())
    await host.rt.load()

    const memRoot = join(host.home, 'memory')
    mkdirSync(memRoot, { recursive: true })
    const botsDir = join(memRoot, 'bots')
    rmSync(botsDir, { recursive: true, force: true })
    symlinkSync(outsideDir, botsDir)

    const ok = await host.rt.purgeBotMemory(undefined, 'symbot')
    assert.equal(ok, false, `purgeBotMemory(memory=${memoryEnabled}) must reject symlinked memory/bots directory`)
    assert.equal(existsSync(join(outsideDir, 'symbot', 'KEEP.txt')), true, 'outside files must stay untouched')
  }

  // Startup reconciliation cleans leftover `.purging-*` staging directories in archive/.
  const host2 = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] } },
  })
  t.after(() => host2.stop())
  const staleStaged = join(host2.home, 'memory', 'archive', '.purging-old-1234')
  mkdirSync(staleStaged, { recursive: true })
  writeFileSync(join(staleStaged, 'MEMORY.md'), '# leftover\n')
  await host2.rt.load()
  await host2.rt.whenMemoryReady()
  assert.equal(existsSync(staleStaged), false, 'startup reconciliation must sweep leftover .purging-* directories')
})

test('recoverMissingSession skips unarchive on live-session fast path, supports retry/fresh modes, and tracks failed re-archive as archiveOnly', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', sessionMissing: 'helper', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // 1. Live-session fast path skips unarchiveSession and clears sessionMissing.
  let unarchiveCalls = 0
  host.ctx.workspaceRegistry.unarchiveSession = async () => { unarchiveCalls += 1 }
  host.rt.liveAgent = sid => (sid === 'helper' ? { session: { id: 'helper' } } : undefined)
  const fastRes = await host.rt.recoverMissingSession('helper')
  assert.equal(fastRes.sessionId, 'helper')
  assert.equal(fastRes.recovered, false)
  assert.equal(unarchiveCalls, 0, 'live-session fast path must not call unarchiveSession')
  assert.equal(host.rt.state.bots.helper.sessionMissing, undefined)

  // 2. mode='retry' throws without creating a fresh session when original session cannot be opened.
  host.rt.liveAgent = () => undefined
  host.rt.state.bots.helper.sessionMissing = 'helper'
  let createCalls = 0
  host.rt.createSession = async () => { createCalls += 1; return `fresh-${createCalls}` }
  host.rt.resolveAgent = async () => { throw Object.assign(new Error('archived'), { archived: true }) }
  host.ctx.workspaceRegistry.unarchiveSession = async () => { throw Object.assign(new Error('Session not found'), { code: 'ENOENT' }) }
  await assert.rejects(() => host.rt.recoverMissingSession('helper', { mode: 'retry' }), /Session not found/)
  assert.equal(createCalls, 0, 'mode=retry must never create a fresh session')

  // 3. mode='fresh' skips unarchiveSession and creates a fresh session.
  unarchiveCalls = 0
  host.ctx.workspaceRegistry.unarchiveSession = async () => { unarchiveCalls += 1 }
  const freshRes = await host.rt.recoverMissingSession('helper', { mode: 'fresh' })
  assert.equal(freshRes.sessionId, 'fresh-1')
  assert.equal(freshRes.recovered, true)
  assert.equal(unarchiveCalls, 0, 'mode=fresh must skip unarchiveSession')

  // 4. When unarchive succeeds, fallback creates fresh session, and re-archive fails,
  //    state.switching[lostId] is retained with archiveOnly: true instead of being deleted.
  host.rt.state.bots.helper.sessionId = 'helper-2'
  host.rt.state.bots.helper.sessionMissing = 'helper-2'
  let archivedFlag = true
  host.rt.resolveAgent = async () => {
    if (archivedFlag) throw Object.assign(new Error('archived'), { code: 'session/not-found', archived: true })
    throw Object.assign(new Error('Session not found'), { code: 'session/not-found' })
  }
  host.ctx.workspaceRegistry.unarchiveSession = async () => { archivedFlag = false }
  host.ctx.workspaceRegistry.archiveSession = async () => { throw new Error('temporary archive lock') }
  const fallbackRes = await host.rt.recoverMissingSession('helper')
  assert.equal(fallbackRes.sessionId, 'fresh-2')
  assert.equal(host.rt.state.switching['helper-2']?.archiveOnly, true, 'failed re-archive must leave an archiveOnly switching record for background retry')
})

test('restoreBot, purgeDeletedBot, emptyDeletedBots, and Undo toast enforce deletedAt generation binding', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      writer: { id: 'writer', name: 'Writer', role: '', instructions: 'Write', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Generation 1 delete
  await host.rt.deleteBot('writer')
  const gen1 = host.rt.state.deletedBots.find(e => e.id === 'writer').deletedAt
  // Restore and re-delete (generation 2 with distinct deletedAt)
  await host.rt.restoreBot('writer', { deletedAt: gen1 })
  await new Promise(resolve => setTimeout(resolve, 5))
  await host.rt.deleteBot('writer')
  const gen2 = host.rt.state.deletedBots.find(e => e.id === 'writer').deletedAt
  assert.notEqual(gen2, gen1)

  // Stale gen1 restore/purge/empty must be rejected or skipped, leaving gen2 intact.
  await assert.rejects(() => host.rt.restoreBot('writer', { deletedAt: gen1 }), /Deleted Bot changed/)
  await assert.rejects(() => host.rt.purgeDeletedBot('writer', { deletedAt: gen1 }), /Deleted Bot changed/)
  const emptyRes = await host.rt.emptyDeletedBots({ entries: [{ id: 'writer', deletedAt: gen1 }] })
  assert.equal(emptyRes.purged, 0)
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'writer' && e.deletedAt === gen2), true)

  // Matching gen2 empty succeeds.
  const emptyGen2 = await host.rt.emptyDeletedBots({ entries: [{ id: 'writer', deletedAt: gen2 }] })
  assert.equal(emptyGen2.purged, 1)
  assert.equal(host.rt.state.deletedBots.length, 0)

  // Client Undo toast binds deletedAt and auto-dismisses when roster generation changes.
  const sent = []
  let uiState = { toast: null }
  let rosterSnap = { byId: { w: { id: 'w', name: 'Writer' } }, deletedBots: [] }
  const listeners = new Set()
  const actions = teamActions({
    call: async (endpoint, body) => {
      sent.push({ endpoint, body })
      if (endpoint === 'delete-bot') {
        rosterSnap = { byId: {}, deletedBots: [{ id: 'w', name: 'Writer', deletedAt: 1111 }] }
        return { deletedBots: rosterSnap.deletedBots }
      }
      return { restoredBot: { id: 'w', name: 'Writer' } }
    },
    after: p => p,
    partFor: id => id,
    roster: {
      getSnapshot: () => rosterSnap,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
    ui: {
      getSnapshot: () => uiState,
      set: (fn) => { uiState = typeof fn === 'function' ? fn(uiState) : fn },
    },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })

  await actions.deleteBot('w')
  assert.ok(uiState.toast?.action?.run, 'Undo toast should be shown')

  // Simulate another window restoring and re-deleting w with a new deletedAt (2222).
  rosterSnap = { byId: {}, deletedBots: [{ id: 'w', name: 'Writer', deletedAt: 2222 }] }
  for (const fn of listeners) fn()
  assert.equal(uiState.toast, null, 'Undo toast must auto-dismiss when deletedAt generation changes')

  // Direct purgeDeletedBot/emptyDeletedBots forward generation payloads.
  await actions.purgeDeletedBot('w', 2222)
  await actions.emptyDeletedBots([{ id: 'w', deletedAt: 2222 }])
  assert.deepEqual(sent.slice(-2), [
    { endpoint: 'purge-deleted-bot', body: { id: 'w', deletedAt: 2222 } },
    { endpoint: 'empty-deleted-bots', body: { entries: [{ id: 'w', deletedAt: 2222 }] } },
  ])
})

test('finishPurgeCleanup skips avatar and segment-note deletion when write lease is lost', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: {
        id: 'helper',
        name: 'Helper',
        role: '',
        instructions: '',
        avatar: { image: `data:image/png;base64,${'A'.repeat(5000)}` },
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('helper')
  const entry = host.rt.state.deletedBots.find(e => e.id === 'helper')
  assert.ok(entry?.avatarImageFile, 'large avatar should be offloaded to deleted-avatars')
  const avatarPath = join(host.home, 'deleted-avatars', entry.avatarImageFile)
  assert.equal(existsSync(avatarPath), true)

  let currentLease = 1
  host.rt.teamWriteLease = () => currentLease
  host.rt.assertTeamWriteLease = (lease) => {
    if (lease !== currentLease) throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
  }
  const origSave = host.rt.save
  host.rt.save = async (opts) => origSave({ ...opts, lease: undefined })
  const deletedSegmentNotes = []
  host.rt.deleteSegmentNotes = async (sids) => { deletedSegmentNotes.push(...sids) }
  // Simulate losing the write lease during purgeBotMemory before finishPurgeCleanup runs.
  host.rt.purgeBotMemory = async () => {
    currentLease = 2
    return true
  }

  await host.rt.purgeDeletedBot('helper')
  assert.equal(existsSync(avatarPath), true, 'offloaded avatar must not be removed after lease loss')
  assert.deepEqual(deletedSegmentNotes, [], 'segment notes must not be deleted after lease loss')
})

test('drainPendingPurges distinguishes archivePath-less generations by deletedAt and protects shared avatar files', async (t) => {
  const now = Date.now()
  const gen1At = now - 60_000
  const gen2At = now
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'ghost',
        name: 'Ghost',
        role: '',
        instructions: '',
        deletedAt: gen2At,
        sessionId: 'ghost-gen2',
        sessionIds: ['ghost-gen2'],
        avatarImageFile: '0123456789abcdef0123456789abcdef.txt',
      },
    ],
    pendingPurges: [
      {
        id: 'ghost',
        deletedAt: gen1At,
        sessionIds: ['ghost-gen1-old'],
        avatarImageFile: '0123456789abcdef0123456789abcdef.txt',
      },
    ],
  }, { memory: false })
  t.after(() => host.stop())

  const avatarsDir = join(host.home, 'deleted-avatars')
  mkdirSync(avatarsDir, { recursive: true })
  const sharedAvatar = join(avatarsDir, '0123456789abcdef0123456789abcdef.txt')
  writeFileSync(sharedAvatar, 'gen2-avatar-data')

  const deletedSegmentNotes = []
  host.rt.deleteSegmentNotes = async (sids) => { deletedSegmentNotes.push(...sids) }

  await host.rt.load()
  await host.rt.whenMemoryReady()
  await host.rt.purgeExpiredDeletedBots(now)

  assert.deepEqual(deletedSegmentNotes, ['ghost-gen1-old'], 'gen1 pending purge without archivePath must still clean up its unreferenced segment notes despite gen2 in deletedBots')
  assert.equal(existsSync(sharedAvatar), true, 'avatar sidecar still referenced by gen2 in deletedBots must not be deleted')
  assert.equal(host.rt.state.pendingPurges, undefined, 'completed gen1 pending purge should be cleared')
  assert.equal(host.rt.state.deletedBots.some(e => e.id === 'ghost' && e.deletedAt === gen2At), true, 'gen2 deletedBot entry must remain intact')
})

test('recoverMissingSession checks workspaceRegistry archive state even when rt.liveAgent is present', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', sessionMissing: 'helper', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Mark session as live in memory AND still archived in workspaceRegistry.
  host.rt.liveAgent = sid => (sid === 'helper' ? { session: { id: 'helper' } } : undefined)
  host.archivedIds.add('helper')

  // 1. Transient unarchive failure must rethrow without taking the live-session fast path or clearing sessionMissing.
  const origUnarchive = host.ctx.workspaceRegistry.unarchiveSession
  host.ctx.workspaceRegistry.unarchiveSession = async () => { throw new Error('registry busy') }
  await assert.rejects(() => host.rt.recoverMissingSession('helper'), /registry busy/)
  assert.equal(host.rt.state.bots.helper.sessionMissing, 'helper', 'failed unarchive must keep sessionMissing intact')
  assert.equal(host.archivedIds.has('helper'), true, 'session must remain archived after failed unarchive')

  // 2. When unarchive succeeds, recoverMissingSession explicitly unarchives before clearing sessionMissing.
  let unarchiveCalls = 0
  host.ctx.workspaceRegistry.unarchiveSession = async (sid) => {
    unarchiveCalls += 1
    await origUnarchive(sid)
  }
  const recovered = await host.rt.recoverMissingSession('helper')
  assert.equal(recovered.sessionId, 'helper')
  assert.equal(recovered.recovered, false)
  assert.equal(unarchiveCalls, 1, 'live agent that is still archived in workspaceRegistry must be explicitly unarchived')
  assert.equal(host.archivedIds.has('helper'), false, 'session must be unarchived in workspaceRegistry')
  assert.equal(host.rt.state.bots.helper.sessionMissing, undefined, 'sessionMissing should clear once unarchived')

  // 3. mode='fresh' on a live-but-archived session skips unarchive and creates a fresh replacement session.
  host.archivedIds.add('helper')
  host.rt.state.bots.helper.sessionMissing = 'helper'
  unarchiveCalls = 0
  let created = 0
  host.rt.createSession = async () => { created += 1; return `fresh-live-archived-${created}` }
  const fresh = await host.rt.recoverMissingSession('helper', { mode: 'fresh' })
  assert.equal(fresh.sessionId, 'fresh-live-archived-1')
  assert.equal(fresh.recovered, true)
  assert.equal(unarchiveCalls, 0, 'mode=fresh must not unarchive')
})

test('deleteBot defers disk-deleting and state-persisting delete hooks until after saveForDelete commits', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: 'Keep files until commit', capabilities: [], packs: [] },
    },
  }, { memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  // Seed persisted artifacts for side chats, btw cards, and chat tails.
  const sideDir = join(host.home, 'side')
  const btwDir = join(host.home, 'btw', 'helper')
  const tailDir = join(host.home, 'chat-tails')
  mkdirSync(sideDir, { recursive: true })
  mkdirSync(btwDir, { recursive: true })
  mkdirSync(tailDir, { recursive: true })
  const sideFile = join(sideDir, 'helper.json')
  const btwFile = join(btwDir, 'helper.json')
  const tailFile = join(tailDir, 'helper.json')
  writeFileSync(sideFile, JSON.stringify([{ id: 'sc-1', entries: [] }]))
  writeFileSync(btwFile, JSON.stringify([{ id: 'b-1', status: 'done', question: 'q', answer: 'a' }]))
  writeFileSync(tailFile, JSON.stringify({ version: 1, sessionId: 'helper', tail: { lastAt: 1, preview: 'hi' } }))

  // Force saveForDelete to fail with ELOCKLOST (pre-commit abort).
  const origSave = host.rt.save
  host.rt.save = async () => {
    throw Object.assign(new Error('lock lost during delete'), { code: 'ELOCKLOST' })
  }
  await assert.rejects(() => host.rt.deleteBot('helper'), /lock lost during delete/)

  // All disk artifacts must survive a pre-commit abort.
  assert.equal(existsSync(sideFile), true, 'side chat file must not be deleted when deleteBot aborts before commit')
  assert.equal(existsSync(btwFile), true, 'btw cards must not be deleted when deleteBot aborts before commit')
  assert.equal(existsSync(tailFile), true, 'chat tail file must not be deleted when deleteBot aborts before commit')
  assert.ok(host.rt.state.bots.helper, 'Bot must remain active in state.bots after pre-commit abort')

  // Restore save and commit deleteBot: post-commit hooks must now clean up disk artifacts.
  host.rt.save = origSave
  await host.rt.deleteBot('helper')
  assert.equal(existsSync(sideFile), false, 'side chat file must be removed after deleteBot commits')
  assert.equal(existsSync(btwDir), false, 'btw cards directory must be removed after deleteBot commits')
  assert.equal(existsSync(tailFile), false, 'chat tail file must be removed after deleteBot commits')
})

test('archiveBotMemory defers summary/cache side effects on read-only failure and rejects symlinked bots/archive roots', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  const summaryDir = join(host.home, 'memory', 'summaries')
  const botDir = join(host.home, 'memory', 'bots', 'helper')
  mkdirSync(summaryDir, { recursive: true })
  mkdirSync(botDir, { recursive: true })
  const summaryFile = join(summaryDir, 'helper.json')
  writeFileSync(summaryFile, JSON.stringify({ text: 'keep me' }))
  writeFileSync(join(botDir, 'MEMORY.md'), '# Helper\n')

  // 1. Read-only archiveBotMemory must fail without unlinking summaries.
  const origReadOnly = host.rt.readOnly
  host.rt.readOnly = () => 'locked by another process'
  await assert.rejects(() => host.rt.archiveBotMemory('helper'), /Memory cannot change now/)
  host.rt.readOnly = origReadOnly
  assert.equal(existsSync(summaryFile), true, 'summary file must not be unlinked when archiveBotMemory fails read-only')
  assert.equal(existsSync(join(botDir, 'MEMORY.md')), true, 'bot memory must stay untouched')

  // 2. Symlinked memory/archive must be rejected before rename or summary unlink.
  const outsideDir = join(host.home, 'outside-archive')
  mkdirSync(outsideDir, { recursive: true })
  const archiveLink = join(host.home, 'memory', 'archive')
  rmSync(archiveLink, { recursive: true, force: true })
  symlinkSync(outsideDir, archiveLink)
  await assert.rejects(() => host.rt.archiveBotMemory('helper'), (err) => err?.code === 'bot/invalid-archive')
  assert.equal(existsSync(summaryFile), true, 'summary file must not be unlinked when archive root is a symlink')
  assert.equal(existsSync(join(botDir, 'MEMORY.md')), true, 'bot memory must not be moved into symlinked archive')
  rmSync(archiveLink, { force: true })

  // 3. Offline archiveBotMemory must also reject symlinked memory/archive.
  const offlineHost = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [] },
    },
  }, { memory: false })
  t.after(() => offlineHost.stop())
  await offlineHost.rt.load()
  const offBotDir = join(offlineHost.home, 'memory', 'bots', 'helper')
  const offOutside = join(offlineHost.home, 'outside-archive')
  mkdirSync(offBotDir, { recursive: true })
  mkdirSync(offOutside, { recursive: true })
  writeFileSync(join(offBotDir, 'MEMORY.md'), '# Offline Helper\n')
  symlinkSync(offOutside, join(offlineHost.home, 'memory', 'archive'))
  await assert.rejects(() => offlineHost.rt.archiveBotMemory('helper'), (err) => err?.code === 'bot/invalid-archive')
  assert.equal(existsSync(join(offBotDir, 'MEMORY.md')), true, 'offline archiveBotMemory must not move into symlinked archive')
})

test('recoverMissingSession serializes concurrent retry and fresh calls without reusing the wrong mode promise', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [], sessionMissing: 'helper' },
    },
  }, { memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  let releaseRetry
  const retryGate = new Promise((resolve) => { releaseRetry = resolve })
  host.rt.resolveAgent = async (sid) => {
    if (sid === 'helper') {
      await retryGate
      throw Object.assign(new Error('session missing'), { code: 'session/not-found' })
    }
    return { session: { id: sid } }
  }
  host.rt.createSession = async () => 'fresh-after-retry'

  const retryPromise = host.rt.recoverMissingSession('helper', { mode: 'retry' })
  // Yield one tick so retry registers in recoveringMissing before fresh arrives.
  await new Promise(resolve => setImmediate(resolve))
  const freshPromise = host.rt.recoverMissingSession('helper', { mode: 'fresh' })

  releaseRetry()
  await assert.rejects(() => retryPromise, /session missing/)
  const freshResult = await freshPromise
  assert.equal(freshResult.sessionId, 'fresh-after-retry', 'concurrent fresh request must not inherit retry rejection')
  assert.equal(freshResult.recovered, true)
})

test('purgeExpiredDeletedBots awaits in-flight purgingOps even after entry is temporarily removed from state.deletedBots', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      oldBot: { id: 'oldBot', name: 'OldBot', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  const activeDir = join(host.home, 'memory', 'bots', 'oldBot')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# OldBot\n')
  await host.rt.deleteBot('oldBot')
  host.rt.state.deletedBots[0].deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  await host.rt.save({ required: true })

  let releasePurgeMemory
  const purgeMemoryGate = new Promise((resolve) => { releasePurgeMemory = resolve })
  let enteredPurgeMemory
  const enteredPromise = new Promise((resolve) => { enteredPurgeMemory = resolve })
  const origPurgeMemory = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async (archivePath, botId) => {
    enteredPurgeMemory()
    await purgeMemoryGate
    return origPurgeMemory(archivePath, botId)
  }

  const manualPurge = host.rt.purgeDeletedBot('oldBot')
  await enteredPromise
  // By the time purgeBotMemory runs (Phase 2), oldBot is already removed from state.deletedBots.
  assert.equal(host.rt.state.deletedBots.length, 0)

  let sweepSettled = false
  const sweepPromise = host.rt.purgeExpiredDeletedBots(Date.now()).then((res) => {
    sweepSettled = true
    return res
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sweepSettled, false, 'purgeExpiredDeletedBots must wait for in-flight purgingOps before returning')

  releasePurgeMemory()
  await manualPurge
  const sweepResult = await sweepPromise
  assert.equal(sweepSettled, true)
  assert.equal(sweepResult.skipped, 0)
})

test('restore toast copy explicitly mentions event watches across Undo and Settings restore notices', async () => {
  const notices = []
  let currentToast = null
  const actions = teamActions({
    call: async (endpoint) => {
      if (endpoint === 'delete-bot') {
        return { deletedBots: [{ id: 'w', name: 'Watcher', deletedAt: 100 }] }
      }
      return { restoredBot: { id: 'w', name: 'Watcher', renamed: false, droppedCapabilities: [] } }
    },
    after: p => p,
    partFor: id => id,
    roster: {
      getSnapshot: () => ({
        byId: { w: { id: 'w', name: 'Watcher' } },
        deletedBots: [{ id: 'w', name: 'Watcher', deletedAt: 100 }],
      }),
      subscribe: () => () => {},
    },
    ui: {
      getSnapshot: () => ({ toast: currentToast }),
      set: (updater) => {
        const next = updater({ toast: currentToast })
        currentToast = next.toast
        if (currentToast?.text) notices.push(currentToast.text)
      },
    },
    turnClock: { set: () => {}, getSnapshot: () => ({}) },
  })
  await actions.deleteBot('w')
  assert.ok(currentToast?.action?.run, 'Undo action must be present')
  currentToast.action.run()
  await new Promise(resolve => setImmediate(resolve))
  const restoredToast = notices.find(msg => msg.includes('Watcher restored.'))
  assert.ok(restoredToast, 'restore confirmation toast must be emitted')
  assert.match(restoredToast, /event watches/i, 'restore toast must mention event watches')
  assert.match(restoredToast, /re-enable/i, 'restore toast must advise re-enabling if needed')
})

test('restoreBot preserves shared avatarImageFile while referenced by another deletedBot or pendingPurge', async (t) => {
  const sharedFile = '0123456789abcdef0123456789abcdef.txt'
  const avatarDataUrl = `data:image/png;base64,${'A'.repeat(5000)}`
  const host = startHost({
    version: 1,
    mainBotIds: ['main'],
    bots: {
      main: { id: 'main', name: 'Main', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'botA',
        name: 'BotA',
        role: '',
        instructions: '',
        avatar: { color: '#112233' },
        avatarImageFile: sharedFile,
        deletedAt: Date.now() - 2000,
        sessionIds: ['botA'],
      },
      {
        id: 'botB',
        name: 'BotB',
        role: '',
        instructions: '',
        avatar: { color: '#445566' },
        avatarImageFile: sharedFile,
        deletedAt: Date.now() - 1000,
        sessionIds: ['botB'],
      },
    ],
    pendingPurges: [
      {
        id: 'botC',
        avatarImageFile: sharedFile,
        deletedAt: Date.now() - 3000,
      },
    ],
  })
  t.after(() => host.stop())
  const avatarsDir = join(host.home, 'deleted-avatars')
  mkdirSync(avatarsDir, { recursive: true })
  const sharedPath = join(avatarsDir, sharedFile)
  writeFileSync(sharedPath, avatarDataUrl, 'utf8')

  await host.rt.load()
  await host.rt.whenMemoryReady()

  // Simulate an active Phase-1 pendingPurge record (e.g. an in-flight purge that could still roll back).
  host.rt.state.pendingPurges = [{
    id: 'botC',
    avatarImageFile: sharedFile,
    deletedAt: Date.now() - 3000,
  }]

  // Restore botA while botB (deletedBots) and botC (pendingPurges) still reference sharedFile.
  const first = await host.rt.restoreBot('botA')
  assert.equal(first.bot.avatar?.image, avatarDataUrl)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(existsSync(sharedPath), true, 'shared avatar file must stay on disk while another deletedBot references it')

  // Restore botB while botC (pendingPurges) still references sharedFile.
  const second = await host.rt.restoreBot('botB')
  assert.equal(second.bot.avatar?.image, avatarDataUrl, 'second Bot must still receive the shared avatar image')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(existsSync(sharedPath), true, 'shared avatar file must stay on disk while a pendingPurge references it')

  // Once the pendingPurge clears and no references remain, restoring/deleting cleans up the file.
  delete host.rt.state.pendingPurges
  await host.rt.save({ required: true })
  await host.rt.deleteBot('botA')
  const deletedA = host.rt.state.deletedBots.find(item => item.id === 'botA')
  assert.ok(deletedA?.avatarImageFile)
  const soloPath = join(avatarsDir, deletedA.avatarImageFile)
  assert.equal(existsSync(soloPath), true)
  const third = await host.rt.restoreBot('botA')
  assert.equal(third.bot.avatar?.image, avatarDataUrl)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(existsSync(soloPath), false, 'unreferenced avatar file should be deleted after restore')
})

test('deleteBot isolates post-commit hook failures (including watches.json write errors) and rolls back in-memory watch mutations', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['main'],
    bots: {
      main: { id: 'main', name: 'Main', role: '', instructions: '', capabilities: [], packs: [] },
      watched: { id: 'watched', name: 'Watched', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  // Create an enabled watch targeting `bot:watched`.
  const saved = await host.call('events-watch-save', {
    watch: {
      name: 'Watch on Watched',
      kind: 'session',
      enabled: true,
      target: { kind: 'bot', botId: 'watched' },
      config: { botId: 'watched', condition: 'on_idle' },
    },
  })
  assert.equal(saved.ok, true, `watch should be saved: ${JSON.stringify(saved)}`)
  const watchId = saved.value?.watch?.id
  assert.ok(watchId, 'watch id should be returned')
  const watchesPath = join(host.home, 'events', 'watches.json')
  assert.equal(existsSync(watchesPath), true, 'watches.json should exist on disk')

  // Register a subsequent post-delete hook that must still run even when the events hook fails.
  let laterHookRan = false
  const offLater = host.rt.onBotDelete((id) => {
    if (id === 'watched') laterHookRan = true
  }, { after: true })
  t.after(() => offLater())

  // Make watches.json a directory so atomic renameSync(temp, watchesPath) fails reliably across platforms.
  rmSync(watchesPath, { force: true })
  mkdirSync(watchesPath, { recursive: true })
  t.after(() => {
    rmSync(watchesPath, { recursive: true, force: true })
  })

  // deleteBot must succeed (returning warnings) since state.json already committed the deletion.
  const result = await host.rt.deleteBot('watched')
  assert.equal(host.rt.state.bots.watched, undefined, 'Bot must remain deleted in state.bots')
  assert.ok(host.rt.state.deletedBots.some(item => item.id === 'watched'), 'Bot must be in state.deletedBots')
  assert.equal(laterHookRan, true, 'subsequent post-delete hooks must still execute after an earlier hook throws')
  assert.ok(Array.isArray(result?.warnings) && result.warnings.length > 0, 'post-delete hook failure should be surfaced as a warning')

  // Because watches.json failed to persist, in-memory watch state must not be silently mutated.
  const listed = await host.call('events-watches-list', {})
  assert.equal(listed.ok, true)
  const watchAfter = listed.value?.watches?.find(item => item.id === watchId)
  assert.ok(watchAfter, 'watch should still be present in memory')
  assert.equal(watchAfter.enabled, true, 'watch.enabled must not be mutated when watches.json write fails')
  assert.notEqual(watchAfter.pauseReason, 'bot_deleted', 'watch.pauseReason must not be mutated when watches.json write fails')
})

test('deleteBot persists post-commit goal pause, goal task reassignment note, and cancelled room tasks to state.json', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      lead: { id: 'lead', name: 'Lead', role: '', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [] },
    },
    rooms: {
      room1: {
        id: 'room1',
        name: 'Team Room',
        members: ['chief', 'lead', 'helper'],
        admin: 'lead',
        sessions: { lead: 'room1-lead-1' },
        goal: {
          id: 'goal-1',
          title: 'Ship release',
          outcome: 'Release shipped',
          check: 'All checks green',
          status: 'active',
          current: 0,
          revision: 1,
          updatedAt: 1000,
          stages: [
            {
              title: 'Stage 1',
              check: 'Tests pass',
              tasks: [
                { botId: 'lead', summary: 'Run final check', status: 'working' },
                { botId: 'helper', summary: 'Draft notes', status: 'pending' },
              ],
            },
          ],
        },
        tasks: {
          'task-1': {
            id: 'task-1',
            botId: 'lead',
            title: 'Audit release branch',
            status: 'active',
            startedAt: 1000,
            updatedAt: 1000,
          },
          'task-2': {
            id: 'task-2',
            botId: 'helper',
            title: 'Write changelog',
            status: 'active',
            startedAt: 1001,
            updatedAt: 1001,
          },
        },
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('lead')

  // Read state.json directly without any subsequent unrelated rt.save().
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const diskRoom = disk.rooms.room1
  assert.ok(diskRoom, 'room1 must exist on disk')
  assert.equal(diskRoom.members.includes('lead'), false, 'deleted Bot must be removed from room.members on disk')
  assert.equal(diskRoom.admin, null, 'deleted admin must be cleared on disk')
  assert.equal(diskRoom.goal.status, 'paused', 'active goal must be persisted as paused when admin is deleted')
  assert.ok(diskRoom.goal.revision > 1, 'goal.revision increment must be persisted on disk')
  const leadGoalTask = diskRoom.goal.stages[0].tasks.find(task => task.botId === 'lead')
  assert.equal(leadGoalTask.status, 'pending', 'deleted member working goal task must be persisted as pending')
  assert.match(leadGoalTask.note, /reassign/i, 'reassignment note must be persisted on disk')
  assert.equal(diskRoom.tasks['task-1'].status, 'cancelled', 'deleted member open room task must be persisted as cancelled')
  assert.equal(diskRoom.tasks['task-1'].reason, 'Bot was deleted', 'cancelled task reason must be persisted on disk')
  assert.equal(diskRoom.tasks['task-2'].status, 'active', 'other member open room task must remain active')
})

test('deleteBot records knownWorkerParts and late retireWorkers sessionIds on deletedRecord and closedArchive and purges them', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-recycle-worker-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: '', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Simulate both a pre-existing worker session (known before saveForDelete) and a
  // concurrently bound worker session returned only by retireWorkers post-commit.
  host.rt.existingCoordDb = () => ({
    isClosed: () => false,
    readonly: false,
    transaction: fn => fn(),
    listWorks: () => [],
    listCalls: () => [],
    listWaits: () => [],
    workers: {
      list: botId => (botId === 'vault'
        ? [{ id: 'w-1', sessionId: 'worker-known-1', previousSessions: ['worker-prev-0'] }]
        : []),
    },
  })
  host.rt.retireWorkers = async (botId) => (botId === 'vault'
    ? ['worker-known-1', 'worker-prev-0', 'worker-late-2']
    : [])

  await host.rt.deleteBot('vault')

  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const deleted = (disk.deletedBots ?? []).find(entry => entry.id === 'vault')
  const archive = (disk.privateArchives ?? []).find(entry => entry.id === 'vault')
  assert.ok(deleted, 'vault must be in disk.deletedBots')
  assert.ok(archive, 'vault must be in disk.privateArchives')
  for (const sid of ['worker-known-1', 'worker-prev-0', 'worker-late-2']) {
    assert.ok(deleted.sessionIds.includes(sid), `deletedRecord.sessionIds must include ${sid} on disk`)
    assert.ok(archive.sessionIds.includes(sid), `closedArchive.sessionIds must include ${sid} on disk`)
  }

  // Verify permanent purge passes all worker sessionIds to segment-note and resolved-view cleanup.
  const purgedNotes = []
  const purgedViews = []
  const origDeleteNotes = host.rt.deleteSegmentNotes
  const origDeleteViews = host.rt.deleteResolvedViews
  host.rt.deleteSegmentNotes = async (ids) => {
    purgedNotes.push(...ids)
    return origDeleteNotes?.(ids)
  }
  host.rt.deleteResolvedViews = async (ids) => {
    purgedViews.push(...ids)
    return origDeleteViews?.(ids)
  }

  await host.rt.purgeDeletedBot('vault')
  for (const sid of ['worker-known-1', 'worker-prev-0', 'worker-late-2']) {
    assert.ok(purgedNotes.includes(sid), `finishPurgeCleanup must clean segment notes for ${sid}`)
    assert.ok(purgedViews.includes(sid), `finishPurgeCleanup must clean resolved views for ${sid}`)
  }
})

test('channel recycle-bin routes reject malformed entries/ids/deletedAt, roll back failed retention save, and enforce confirmedExpiredEntries', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'old1', name: 'Old1', role: '', instructions: '', deletedAt: Date.now() - 10 * 86_400_000 },
      { id: 'fresh1', name: 'Fresh1', role: '', instructions: '', deletedAt: Date.now() - 1 * 86_400_000 },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const callRoute = (name, body) => host.call(name, body)

  // Non-array entries/ids must be rejected instead of emptying the entire bin.
  const badEntries = await callRoute('empty-deleted-bots', { entries: 'not-an-array' })
  assert.equal(badEntries.ok, false)
  assert.match(String(badEntries.error?.message ?? badEntries.error), /entries must be an array/)
  const badIds = await callRoute('empty-deleted-bots', { ids: 123 })
  assert.equal(badIds.ok, false)
  assert.match(String(badIds.error?.message ?? badIds.error), /ids must be an array/)
  assert.equal(host.rt.state.deletedBots.length, 2, 'malformed empty-deleted-bots must not delete any entries')

  // Non-finite deletedAt must be rejected instead of bypassing generation binding.
  const badRestore = await callRoute('restore-bot', { id: 'old1', deletedAt: '12345' })
  assert.equal(badRestore.ok, false)
  assert.match(String(badRestore.error?.message ?? badRestore.error), /Invalid deletedAt/)
  const badPurge = await callRoute('purge-deleted-bot', { id: 'old1', deletedAt: null })
  assert.equal(badPurge.ok, false)
  assert.match(String(badPurge.error?.message ?? badPurge.error), /Invalid deletedAt/)
  assert.equal(host.rt.state.deletedBots.length, 2)

  // Shortening retention with unconfirmed expired Bots must return requiresConfirmation without mutating prefs or purging.
  const preview = await callRoute('set-prefs', { deletedBotRetentionDays: 7, confirmedExpiredEntries: [] })
  assert.equal(preview.ok, true)
  assert.equal(preview.value?.recycleBinCleanup?.requiresConfirmation, true)
  assert.deepEqual(preview.value?.recycleBinCleanup?.expiringEntries?.map(e => e.id), ['old1'])
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, undefined, 'prefs must not change before confirmation')
  assert.equal(host.rt.state.deletedBots.length, 2, 'unconfirmed expired Bot must not be purged')

  // Failed rt.save() must roll back state.prefs.deletedBotRetentionDays in memory.
  const origSave = host.rt.save
  host.rt.save = async () => { throw new Error('disk full') }
  const failedSave = await callRoute('set-prefs', {
    deletedBotRetentionDays: 7,
    confirmedExpiredEntries: preview.value.recycleBinCleanup.expiringEntries,
  })
  assert.equal(failedSave.ok, false)
  assert.match(String(failedSave.error?.message ?? failedSave.error), /disk full/)
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, undefined, 'failed save must roll back retention days in memory')
  host.rt.save = origSave

  // Confirmed shortening saves prefs and purges only the confirmed expired entry.
  const applied = await callRoute('set-prefs', {
    deletedBotRetentionDays: 7,
    confirmedExpiredEntries: preview.value.recycleBinCleanup.expiringEntries,
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.value?.recycleBinCleanup?.purged, 1)
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 7)
  assert.deepEqual(host.rt.state.deletedBots.map(e => e.id), ['fresh1'])
})

test('recoverPending replays accepted WAL writes into archived Bot memory and offline purge clears pending.json', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-wal-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'state.json')
  const archiveDir = join(dir, 'memory', 'archive', 'helper-2026-01-01T00-00-00-000Z')
  mkdirSync(archiveDir, { recursive: true })
  writeFileSync(join(archiveDir, 'MEMORY.md'), '# Existing\n')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'helper', name: 'Helper', role: '', instructions: 'Help', deletedAt: Date.now(), archivePath: archiveDir },
    ],
  }, null, 2))
  // Seed an interrupted WAL for `bot:helper` (e.g. crash before delete while memory was off).
  writeFileSync(join(dir, 'memory', 'pending.json'), JSON.stringify({
    id: 'wal-1',
    time: Date.now(),
    op: 'add',
    scope: 'bot:helper',
    steps: [
      { action: 'write', path: 'bots/helper/MEMORY.md', text: '# Existing\n- Important accepted memory\n' },
    ],
    row: { id: 'wal-1', time: Date.now(), op: 'add', scope: 'bot:helper', actor: 'helper', actorName: 'Helper', file: 'MEMORY.md', after: '- Important accepted memory' },
  }))

  const host = startHost(undefined, { home: dir, memory: true })
  await host.rt.load()
  // Trigger restoreBot so recoverPending runs before moving archive back to active folder.
  await host.rt.restoreBot('helper')
  const restoredMem = readFileSync(join(dir, 'memory', 'bots', 'helper', 'MEMORY.md'), 'utf8')
  assert.ok(restoredMem.includes('Important accepted memory'), 'accepted pending.json write must be replayed into archived Bot memory')
  assert.equal(existsSync(join(dir, 'memory', 'pending.json')), false)

  // Verify offline purgeBotMemory clears matching pending.json.
  await host.rt.deleteBot('helper')
  await host.ctx.dispose()
  writeFileSync(join(dir, 'memory', 'pending.json'), JSON.stringify({
    id: 'wal-2',
    time: Date.now(),
    op: 'add',
    scope: 'bot:helper',
    steps: [
      { action: 'write', path: 'bots/helper/MEMORY.md', text: '# Stale\n' },
    ],
    row: { id: 'wal-2', time: Date.now(), op: 'add', scope: 'bot:helper', actor: 'helper', actorName: 'Helper', file: 'MEMORY.md', after: '# Stale' },
  }))
  const offlineHost = startHost(undefined, { home: dir, memory: false })
  t.after(() => offlineHost.stop())
  await offlineHost.rt.load()
  await offlineHost.rt.purgeDeletedBot('helper')
  assert.equal(existsSync(join(dir, 'memory', 'pending.json')), false, 'offline purge must clear pending.json for purged Bot')
})

test('restoreBotMemory rejects symlinked memory/bots parent even when target dir is missing and privacy protects .purging-* staging dirs', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', private: true, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Secret\n')
  await host.rt.deleteBot('vault')
  const archivePath = host.rt.state.deletedBots.find(e => e.id === 'vault')?.archivePath
  assert.ok(archivePath)

  // Replace memory/bots with a symlink to an outside directory while memory/bots/vault is absent.
  const outside = mkdtempSync(join(tmpdir(), 'ds-bot-outside-bots-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  rmSync(join(host.home, 'memory', 'bots'), { recursive: true, force: true })
  symlinkSync(outside, join(host.home, 'memory', 'bots'))

  const ok = await host.rt.restoreBotMemory('vault', archivePath)
  assert.equal(ok, false, 'restoreBotMemory must reject symlinked memory/bots parent even when target dir does not exist')
  assert.equal(existsSync(join(outside, 'vault')), false)

  // Restore real memory/bots dir and verify privacy protects a leftover .purging-* staging dir
  // even when privateArchives has archivePath cleared after purge.
  rmSync(join(host.home, 'memory', 'bots'), { recursive: true, force: true })
  mkdirSync(join(host.home, 'memory', 'bots'), { recursive: true })
  await host.rt.purgeDeletedBot('vault')
  const purgingDir = join(host.home, 'memory', 'archive', '.purging-vault-leftover')
  mkdirSync(purgingDir, { recursive: true })
  writeFileSync(join(purgingDir, 'MEMORY.md'), '# Leftover secret\n')
  const directOwner = await host.rt.privateOwnerOf(join(purgingDir, 'MEMORY.md'), { self: 'chief' })
  assert.ok(directOwner, 'direct read of .purging-* staging dir must stay blocked by privacy')
  const searchOwner = await host.rt.privateOwnerOf(join(host.home, 'memory', 'archive'), { self: 'chief', search: true })
  assert.ok(searchOwner, 'searching memory/archive while .purging-* exists must stay blocked by privacy')
})

test('recoverMissingSession always confirms readiness via resolveAgent and preserves archived lostId in segments on fresh mode', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: 'Secret', private: true, sessionId: 'vault-seg-1', sessionMissing: 'vault-seg-1', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Even if rt.liveAgent returns a provisional handle, resolveAgent must still be called.
  let resolveCalled = 0
  host.rt.liveAgent = (sid) => (sid === 'vault-seg-1' ? { session: { id: sid } } : undefined)
  host.rt.resolveAgent = async (sid) => {
    resolveCalled += 1
    return { session: { id: sid } }
  }
  await host.rt.recoverMissingSession('vault', { mode: 'retry' })
  assert.equal(resolveCalled, 1, 'recoverMissingSession must call resolveAgent even when liveAgent is present')

  // In fresh mode against an archived session (lostId !== bot.id), lostId must be preserved in bot.segments.
  host.rt.state.bots.vault.sessionMissing = 'vault-seg-1'
  host.archivedIds.add('vault-seg-1')
  host.rt.createSession = async () => 'vault-fresh-2'
  const freshRes = await host.rt.recoverMissingSession('vault', { mode: 'fresh' })
  assert.notEqual(freshRes.sessionId, 'vault-seg-1')
  assert.ok(
    (host.rt.state.bots.vault.segments ?? []).some(seg => seg.sessionId === 'vault-seg-1'),
    'fresh mode must preserve archived lostId in bot.segments so private ownership is retained',
  )
})

test('restoreBot re-checks section/capabilities before commit, resolves targetId session conflict, and purgeExpiredDeletedBots respects mid-sweep retention extension', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    sections: [{ id: 'sec-1', name: 'Work' }],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', sessionId: 'conflict-bot', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'conflict-bot',
        name: 'Conflict',
        role: '',
        instructions: '',
        sectionId: 'sec-1',
        pinOrder: 2,
        capabilities: ['missing-cap', null, 42, ''],
        deletedAt: Date.now() - 1000,
      },
      { id: 'exp-a', name: 'ExpA', role: '', instructions: '', deletedAt: Date.now() - 10 * 86_400_000 },
      { id: 'exp-b', name: 'ExpB', role: '', instructions: '', deletedAt: Date.now() - 10 * 86_400_000 },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Delete section mid-restore during checkPrivacyChange await.
  const origCheck = host.rt.checkPrivacyChange
  host.rt.checkPrivacyChange = async (bot, spec) => {
    host.rt.state.sections = []
    return origCheck?.(bot, spec)
  }
  const restored = await host.rt.restoreBot('conflict-bot')
  host.rt.checkPrivacyChange = origCheck
  const bot = host.rt.state.bots['conflict-bot']
  assert.equal(bot.sectionId, undefined, 'section deleted during restore awaits must be stripped before commit')
  assert.equal(bot.pinOrder, undefined)
  assert.deepEqual(restored.droppedCapabilities, ['missing-cap'], 'non-string entries must not appear in droppedCapabilities')
  assert.ok(bot.sessionId && bot.sessionId !== 'conflict-bot', 'conflicting targetId must get a unique non-conflicting sessionId')
  assert.equal(bot.sessionMissing, bot.sessionId, 'sessionMissing must match the assigned sessionId')

  // emptyDeletedBots must reject invalid entry elements.
  await assert.rejects(() => host.rt.emptyDeletedBots({ entries: [{ id: 'exp-a', deletedAt: 'bad' }] }), /Invalid recycle bin entry/)
  await assert.rejects(() => host.rt.emptyDeletedBots({ ids: [''] }), /Invalid recycle bin id/)

  // purgeExpiredDeletedBots must stop purging remaining entries when retention is extended mid-sweep.
  host.rt.state.prefs.deletedBotRetentionDays = 7
  const origPurgeMem = host.rt.purgeBotMemory
  let purgedCalls = 0
  host.rt.purgeBotMemory = async (...args) => {
    purgedCalls += 1
    if (purgedCalls === 1) host.rt.state.prefs.deletedBotRetentionDays = 30
    return origPurgeMem?.(...args) ?? true
  }
  const sweep = await host.rt.purgeExpiredDeletedBots(Date.now())
  host.rt.purgeBotMemory = origPurgeMem
  assert.equal(sweep.purged, 1, 'extending retention mid-sweep must prevent purging remaining non-expired Bots')
  assert.equal(host.rt.state.deletedBots.length, 1)
})

test('set-prefs requires confirmation when confirmedExpiredEntries is absent, including reset to default 30d', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    prefs: { deletedBotRetentionDays: 60 },
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'aged-45d', name: 'Aged45d', role: '', instructions: '', deletedAt: Date.now() - 45 * 86_400_000 },
      { id: 'fresh-2d', name: 'Fresh2d', role: '', instructions: '', deletedAt: Date.now() - 2 * 86_400_000 },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Resetting retention from 60d to null (default 30d) without confirmedExpiredEntries must not purge.
  const resetPreview = await host.call('set-prefs', { deletedBotRetentionDays: null })
  assert.equal(resetPreview.ok, true)
  assert.equal(resetPreview.value?.recycleBinCleanup?.requiresConfirmation, true)
  assert.deepEqual(resetPreview.value?.recycleBinCleanup?.expiringEntries?.map(e => e.id), ['aged-45d'])
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 60, 'prefs must remain unchanged until confirmed')
  assert.equal(host.rt.state.deletedBots.length, 2, 'expired Bot must not be purged without confirmation')

  // Shortening retention to 7d without confirmedExpiredEntries must also require confirmation.
  const shortenPreview = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(shortenPreview.ok, true)
  assert.equal(shortenPreview.value?.recycleBinCleanup?.requiresConfirmation, true)
  assert.deepEqual(shortenPreview.value?.recycleBinCleanup?.expiringEntries?.map(e => e.id), ['aged-45d'])
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 60)
  assert.equal(host.rt.state.deletedBots.length, 2)

  // Confirming with the returned expiringEntries applies the reset and purges only the confirmed entry.
  const applied = await host.call('set-prefs', {
    deletedBotRetentionDays: null,
    confirmedExpiredEntries: resetPreview.value.recycleBinCleanup.expiringEntries,
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.value?.recycleBinCleanup?.purged, 1)
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, undefined)
  assert.deepEqual(host.rt.state.deletedBots.map(e => e.id), ['fresh-2d'])
})

test('emptyDeletedBots handles entries lacking a finite deletedAt while preserving generation binding', async (t) => {
  const finiteTs = Date.now() - 3 * 86_400_000
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'normal', name: 'Normal', role: '', instructions: '', deletedAt: finiteTs },
      { id: 'missing-ts', name: 'MissingTs', role: '', instructions: '' },
      { id: 'nan-ts', name: 'NanTs', role: '', instructions: '', deletedAt: Number.NaN },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()
  // Restore missing/NaN deletedAt directly in memory since load() migrates missing deletedAt and JSON serializes NaN as null.
  delete host.rt.state.deletedBots.find(e => e.id === 'missing-ts').deletedAt
  host.rt.state.deletedBots.find(e => e.id === 'nan-ts').deletedAt = Number.NaN

  // Invalid non-finite deletedAt payloads (null, NaN, string) must still be rejected.
  await assert.rejects(() => host.rt.emptyDeletedBots({ entries: [{ id: 'missing-ts', deletedAt: null }] }), /Invalid recycle bin entry/)
  await assert.rejects(() => host.rt.emptyDeletedBots({ entries: [{ id: 'nan-ts', deletedAt: Number.NaN }] }), /Invalid recycle bin entry/)

  // Omitting deletedAt for a finite-deletedAt entry must NOT match it (preserves generation binding).
  const mismatched = await host.rt.emptyDeletedBots({ entries: [{ id: 'normal' }] })
  assert.equal(mismatched.purged, 0)
  assert.equal(host.rt.state.deletedBots.length, 3)

  // Emptying via RPC with deletedAt omitted for non-finite entries removes all three cleanly.
  const emptyRes = await host.call('empty-deleted-bots', {
    entries: [
      { id: 'normal', deletedAt: finiteTs },
      { id: 'missing-ts' },
      { id: 'nan-ts' },
    ],
  })
  assert.equal(emptyRes.ok, true)
  assert.equal(host.rt.state.deletedBots.length, 0)
})

test('restoreBotMemory does not clear caches or bump memoryNews when rejected (read-only or conflict)', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      memo: { id: 'memo', name: 'Memo', role: '', instructions: 'Remember', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeDir = join(host.home, 'memory', 'bots', 'memo')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Original\n')
  await host.rt.deleteBot('memo')
  const deletedEntry = host.rt.state.deletedBots.find(e => e.id === 'memo')
  assert.ok(deletedEntry?.archivePath)

  // Seed a live memoryNews bump tracker and simulate a read-only window.
  let newsBumps = 0
  const origBump = host.rt.bumpLive
  host.rt.bumpLive = (topic) => {
    if (topic === 'memoryNews') newsBumps += 1
    return origBump?.(topic)
  }

  // 1) Read-only rejection must not bump memoryNews or move the archive.
  const origReadOnly = host.rt.readOnly
  host.rt.readOnly = () => 'read-only-test'
  const roResult = await host.rt.restoreBotMemory('memo', deletedEntry.archivePath)
  host.rt.readOnly = origReadOnly
  assert.equal(roResult, false)
  assert.equal(newsBumps, 0, 'rejected read-only restoreBotMemory must not bump memoryNews')
  assert.equal(existsSync(deletedEntry.archivePath), true)

  // 2) Conflict rejection (non-empty activeDir) must not bump memoryNews or clobber activeDir.
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# Conflict\n')
  await assert.rejects(() => host.rt.restoreBotMemory('memo', deletedEntry.archivePath), /Active memory folder already exists/)
  assert.equal(newsBumps, 0, 'conflicting restoreBotMemory must not bump memoryNews')
  assert.equal(existsSync(deletedEntry.archivePath), true)
  host.rt.bumpLive = origBump
})

test('deleted private Bot preserves extraDirs protection across privateArchives, protectedBots, archivesView, deletedBotsView, and context-collector', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-work-'))
  const extraDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-extra-'))
  const otherDir = mkdtempSync(join(tmpdir(), 'ds-bot-pub-work-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  })
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', workDir: otherDir, capabilities: [], packs: [] },
      vault: {
        id: 'vault',
        name: 'Vault',
        role: 'Secret',
        instructions: 'Top secret',
        private: true,
        workDir,
        extraDirs: [extraDir],
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('vault')

  // 1) closedArchive in state.privateArchives, archivesView(), and deletedBotsView() all preserve extraDirs.
  const archive = host.rt.state.privateArchives.find(entry => entry.id === 'vault')
  assert.ok(archive, 'privateArchives entry must exist for deleted private Bot')
  assert.deepEqual(archive.extraDirs, [extraDir], 'closedArchive must retain extraDirs')
  assert.deepEqual(host.rt.archivesView().find(entry => entry.id === 'vault')?.extraDirs, [extraDir])
  assert.deepEqual(host.rt.deletedBotsView().find(entry => entry.id === 'vault')?.extraDirs, [extraDir])

  // 2) Host privacy checks protect extraDir even if state.privateArchives has a legacy record missing extraDirs.
  const extraFile = join(extraDir, 'secret.txt')
  writeFileSync(extraFile, 'classified\n')
  assert.equal(await host.rt.isPrivatePathBlocked(extraFile, 'chief'), true, 'extraDir must be blocked for other Bots')
  await assert.rejects(
    () => host.rt.checkPrivacyChange(host.rt.botOf('chief'), { flag: false, moving: true, workDir: extraDir }),
    /private Bot/,
    'other Bot must not be allowed to claim deleted private Bot extraDir',
  )

  delete archive.extraDirs
  assert.equal(await host.rt.isPrivatePathBlocked(extraFile, 'chief'), true, 'protectedBots must merge deletedPrivateBots extraDirs when privateArchives omits it')
  assert.deepEqual(host.rt.archivesView().find(entry => entry.id === 'vault')?.extraDirs, [extraDir], 'archivesView must merge deletedPrivateBots extraDirs for legacy archives')

  // 3) Client context-collector blocks files in deleted private Bot's extraDir via both privateArchives and deletedBots.
  const publicFile = join(otherDir, 'notes.txt')
  writeFileSync(publicFile, 'public\n')
  const ui = {
    view: 'workspace',
    details: 'chief',
    rightPanel: {
      sessionId: 'chief',
      activeTabId: 'tab-secret',
      tabs: [
        { id: 'tab-secret', kind: 'file', path: extraFile, title: 'secret.txt' },
        { id: 'tab-public', kind: 'file', path: publicFile, title: 'notes.txt' },
      ],
    },
  }
  const rosterFromArchives = {
    bots: [{ id: 'chief', name: 'Chief', workDir: otherDir }],
    privateArchives: host.rt.archivesView(),
    deletedBots: [],
  }
  const ctxViaArchive = collectWorkspaceContext({ ui, roster: rosterFromArchives, sessionId: 'chief', panelVisible: true })
  assert.equal(ctxViaArchive?.activeFile, undefined, 'context-collector must hide file inside privateArchives.extraDirs')
  assert.equal(ctxViaArchive?.openFiles?.includes(extraFile) ?? false, false)

  const rosterFromDeleted = {
    bots: [{ id: 'chief', name: 'Chief', workDir: otherDir }],
    privateArchives: [{ id: 'vault', name: 'Vault', workDir }],
    deletedBots: host.rt.deletedBotsView(),
  }
  const ctxViaDeleted = collectWorkspaceContext({ ui, roster: rosterFromDeleted, sessionId: 'chief', panelVisible: true })
  assert.equal(ctxViaDeleted?.activeFile, undefined, 'context-collector must hide file inside deletedBots.extraDirs even when privateArchives omits it')
  assert.equal(ctxViaDeleted?.openFiles?.includes(extraFile) ?? false, false)
})

test('diagnostics redacts deleted private Bot extraDirs, task/segment workDirs, archivePath, and custom model refs', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-diag-work-'))
  const extraDir = mkdtempSync(join(tmpdir(), 'ds-bot-diag-extra-'))
  const taskDir = mkdtempSync(join(tmpdir(), 'ds-bot-diag-task-'))
  const segDir = mkdtempSync(join(tmpdir(), 'ds-bot-diag-seg-'))
  t.after(() => {
    rmSync(workDir, { recursive: true, force: true })
    rmSync(extraDir, { recursive: true, force: true })
    rmSync(taskDir, { recursive: true, force: true })
    rmSync(segDir, { recursive: true, force: true })
  })
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      shadow: {
        id: 'shadow',
        name: 'ShadowVault',
        role: 'Secret',
        instructions: 'Hidden',
        private: true,
        workDir,
        extraDirs: [extraDir],
        model: 'acme-corp/secret-model-9',
        appliedModel: 'acme-corp/secret-model-9',
        tasks: [{ id: 't1', sessionId: 'shadow-task-1', workDir: taskDir }],
        segments: [{ sessionId: 'shadow-seg-1', workDir: segDir }],
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeMemDir = join(host.home, 'memory', 'bots', 'shadow')
  mkdirSync(activeMemDir, { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Secret memory\n')

  await host.rt.deleteBot('shadow')
  const deleted = host.rt.state.deletedBots.find(entry => entry.id === 'shadow')
  assert.ok(deleted?.archivePath, 'deleted private Bot must have archivePath')

  // Simulate legacy privateArchives missing extraDirs so redaction must rely on state.deletedBots too.
  const archive = host.rt.state.privateArchives.find(entry => entry.id === 'shadow')
  if (archive) delete archive.extraDirs

  host.rt.noteFailure({
    source: 'recycle-bin',
    where: `restore "ShadowVault" at ${deleted.archivePath}`,
    sessionId: 'shadow-task-1',
    text: `Failed for ShadowVault using acme-corp/secret-model-9 across ${workDir}, ${extraDir}, ${taskDir}, and ${segDir}`,
  })

  const report = await host.rt.diagnostics.report()
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(workDir), false, 'workDir must be redacted from diagnostics')
  assert.equal(serialized.includes(extraDir), false, 'extraDir must be redacted from diagnostics')
  assert.equal(serialized.includes(taskDir), false, 'tasks[].workDir must be redacted from diagnostics')
  assert.equal(serialized.includes(segDir), false, 'segments[].workDir must be redacted from diagnostics')
  assert.equal(serialized.includes(deleted.archivePath), false, 'archivePath must be redacted from diagnostics')
  assert.equal(serialized.includes('acme-corp/secret-model-9'), false, 'custom model ref must be redacted from diagnostics')
  assert.equal(serialized.includes('acme-corp'), false, 'custom model provider must be redacted from diagnostics')
  assert.equal(serialized.includes('ShadowVault'), false, 'private deleted Bot name must be redacted from diagnostics')
  assert.equal(serialized.includes('[extra folder]'), true, 'extraDir should be replaced with [extra folder]')
  assert.equal(serialized.includes('[bot workspace]'), true, 'workDirs should be replaced with [bot workspace]')
  assert.equal(serialized.includes('custom/[hidden]'), true, 'custom model should be replaced with custom/[hidden]')
})

test('set-prefs lengthening deletedBotRetentionDays never triggers an unconfirmed immediate purge of overdue Bots', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    prefs: { deletedBotRetentionDays: 7 },
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      overdue: { id: 'overdue', name: 'Overdue', role: 'Helper', instructions: 'Keep me', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeMemDir = join(host.home, 'memory', 'bots', 'overdue')
  mkdirSync(activeMemDir, { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Overdue memory\n')

  await host.rt.deleteBot('overdue')
  const entry = host.rt.state.deletedBots.find(item => item.id === 'overdue')
  assert.ok(entry?.archivePath)
  // Backdate to 15 days ago so it would be expired even under 14-day retention.
  entry.deletedAt = Date.now() - 15 * 86_400_000
  await host.rt.save()

  const res = await host.call('set-prefs', { deletedBotRetentionDays: 14 })
  assert.equal(res?.recycleBinCleanup, undefined, 'lengthening retention should not run immediate recycle bin cleanup')
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 14)
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'overdue'), true, 'overdue Bot must remain in Recently deleted when lengthening retention')
  assert.equal(existsSync(entry.archivePath), true, 'archived memory must not be purged on disk when lengthening retention')
})

test('RecentlyDeletedSection auto-dismisses retention confirmation banner after external restore or purge', async () => {
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: `export { settingsPage } from './src/client/settings-part.js'`,
      resolveDir: join(import.meta.dirname, '..'),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  // Minimal stateful React hook harness to drive RecentlyDeletedSection renders and effects.
  const hookState = []
  let hookIdx = 0
  let pendingEffects = []
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    memo: c => c,
    forwardRef: c => c,
    useRef: (init) => {
      const i = hookIdx++
      if (!(i in hookState)) hookState[i] = { current: init }
      return hookState[i]
    },
    useState: (init) => {
      const i = hookIdx++
      if (!(i in hookState)) hookState[i] = typeof init === 'function' ? init() : init
      const set = (next) => {
        hookState[i] = typeof next === 'function' ? next(hookState[i]) : next
      }
      return [hookState[i], set]
    },
    useMemo: (fn) => {
      hookIdx++
      return fn()
    },
    useCallback: (fn) => {
      hookIdx++
      return fn
    },
    useEffect: (fn) => {
      hookIdx++
      pendingEffects.push(fn)
    },
    useLayoutEffect: (fn) => {
      hookIdx++
      pendingEffects.push(fn)
    },
  }
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return fakeReact
    if (id === 'react-dom') return { createPortal: x => x }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`Unexpected require: ${id}`)
  }
  new Function('require', 'module', 'exports', outputFiles[0].text)(req, mod, mod.exports)
  const { settingsPage } = mod.exports

  const findNodes = (node, pred, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) findNodes(child, pred, out)
      return out
    }
    if (pred(node)) out.push(node)
    if (node.props?.children !== undefined) findNodes(node.props.children, pred, out)
    if (node.props?.action !== undefined) findNodes(node.props.action, pred, out)
    return out
  }
  const findRecentlyDeleted = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findRecentlyDeleted(child)
        if (found !== undefined) return found
      }
      return undefined
    }
    if (typeof node.type === 'function') {
      if (node.type.name === 'RecentlyDeletedSection') return node
      return findRecentlyDeleted(node.type(node.props))
    }
    return findRecentlyDeleted(node.props?.children)
  }
  const baseActions = { openSettings: () => {}, setPrefs: async () => ({}), restoreBot: async () => ({}), purgeDeletedBot: async () => ({}), emptyDeletedBots: async () => ({}) }
  const renderSection = (deletedBots) => {
    hookIdx = 0
    pendingEffects = []
    const page = settingsPage('bots', null, {
      roster: { bots: [], rooms: [], deletedBots, prefs: { deletedBotRetentionDays: 30 }, readOnly: false },
      actions: baseActions,
      run: p => p,
      dsh: {},
    })
    const rdNode = findRecentlyDeleted(page)
    assert.ok(rdNode, 'RecentlyDeletedSection must be rendered on bots settings page')
    hookIdx = 0
    pendingEffects = []
    const tree = rdNode.type(rdNode.props)
    const effects = pendingEffects
    pendingEffects = []
    for (const eff of effects) eff()
    return tree
  }

  const tenDaysAgo = Date.now() - 10 * 86_400_000
  const tree1 = renderSection([{ id: 'b1', name: 'OldBot', deletedAt: tenDaysAgo }])
  const select = findNodes(tree1, n => n.props?.['aria-label'] === 'Retention period')[0]
  assert.ok(select, 'Retention period SelectMenu must exist')

  const hasConfirmBanner = (tree) => JSON.stringify(tree).includes('Keeping 7 days will permanently delete 1 Bot now.')

  // Shorten from 30d to 7d: confirmation banner should open for 1 expiring Bot.
  select.props.onChange('7')
  const tree2 = renderSection([{ id: 'b1', name: 'OldBot', deletedAt: tenDaysAgo }])
  assert.equal(hasConfirmBanner(tree2), true, 'confirmation banner should be visible')

  // External restore/purge clears roster.deletedBots: banner must auto-dismiss.
  renderSection([])
  const tree3 = renderSection([])
  assert.equal(hasConfirmBanner(tree3), false, 'confirmation banner must auto-dismiss once deletedBots no longer contains the pending entry')
})

test('rapid restore then re-delete preserves offloaded large avatar via unique per-deletion filename', async (t) => {
  const largeImage = `data:image/png;base64,${'A'.repeat(6000)}`
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      painter: {
        id: 'painter',
        name: 'Painter',
        role: 'Artist',
        instructions: 'Paint',
        avatar: { image: largeImage, color: '#ff00aa' },
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('painter')
  const firstDeleted = host.rt.state.deletedBots.find(item => item.id === 'painter')
  assert.ok(firstDeleted?.avatarImageFile, 'first deletion should offload avatar')
  const firstFile = firstDeleted.avatarImageFile
  const firstPath = join(host.home, 'deleted-avatars', firstFile)
  assert.equal(existsSync(firstPath), true)

  // Restore awaits old avatar cleanup, then immediately re-delete.
  const restored1 = await host.rt.restoreBot('painter')
  assert.equal(restored1.bot.avatar?.image, largeImage)
  assert.equal(existsSync(firstPath), false, 'first offloaded avatar file should be cleaned up before restoreBot returns')

  await host.rt.deleteBot('painter')
  const secondDeleted = host.rt.state.deletedBots.find(item => item.id === 'painter')
  assert.ok(secondDeleted?.avatarImageFile, 'second deletion should offload avatar')
  assert.notEqual(secondDeleted.avatarImageFile, firstFile, 'successive deletions must not reuse the same avatar sidecar filename')
  const secondPath = join(host.home, 'deleted-avatars', secondDeleted.avatarImageFile)
  assert.equal(existsSync(secondPath), true)

  const restored2 = await host.rt.restoreBot('painter')
  assert.equal(restored2.bot.avatar?.image, largeImage, 'avatar must survive rapid restore then re-delete')
})

test('permanently purging a non-private local-agent Bot clears its unreferenced state.localAgents.sessions entries', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      coder: {
        id: 'coder',
        name: 'Coder',
        role: 'Dev',
        instructions: 'Code',
        sessionId: 'coder-current',
        capabilities: [],
        packs: [],
      },
    },
    localAgents: {
      sessions: {
        chief: { agentId: 'claude', threadId: 'thread-chief' },
        coder: { agentId: 'claude', threadId: 'thread-coder' },
        'coder-current': { agentId: 'claude', threadId: 'thread-coder-current' },
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Soft-delete preserves localAgents.sessions for Undo/Restore.
  await host.rt.deleteBot('coder')
  assert.ok(host.rt.state.localAgents.sessions.coder, 'soft-delete keeps non-private localAgents bot binding')
  assert.ok(host.rt.state.localAgents.sessions['coder-current'], 'soft-delete keeps non-private localAgents current session binding')

  // Permanent purge removes unreferenced localAgents.sessions entries while keeping other Bots intact.
  await host.rt.purgeDeletedBot('coder')
  assert.equal(Object.hasOwn(host.rt.state.localAgents.sessions, 'coder'), false, 'permanent purge must clear bot localAgents session binding')
  assert.equal(Object.hasOwn(host.rt.state.localAgents.sessions, 'coder-current'), false, 'permanent purge must clear current session localAgents binding')
  assert.ok(host.rt.state.localAgents.sessions.chief, 'other Bots localAgents session bindings must remain intact')
})

test('releaseArchive blocks releasing a private Bot while it is still in state.pendingPurges', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-pending-release-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const activeMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(activeMemDir, { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Secret\n')

  await host.rt.deleteBot('vault')
  const deleted = host.rt.state.deletedBots.find(item => item.id === 'vault')
  assert.ok(deleted?.archivePath)

  // Simulate post-Phase-1 crash state: removed from deletedBots, still in pendingPurges & privateArchives.
  host.rt.state.deletedBots = host.rt.state.deletedBots.filter(item => item.id !== 'vault')
  host.rt.state.pendingPurges = [{ id: 'vault', archivePath: deleted.archivePath, deletedAt: deleted.deletedAt }]
  await host.rt.save()

  // archivesView keeps the entry (so client context-collector still protects its folder)
  // while marking purging: true so KeptPrivateSection hides it until background cleanup finishes.
  const pendingArchivesView = host.rt.archivesView()
  const pendingViewEntry = pendingArchivesView.find(item => item.id === 'vault')
  assert.equal(pendingViewEntry?.purging, true, 'archivesView must mark pendingPurges entries as purging: true')

  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createElement: h } = await import('react')
  const Section = ({ title, children }) => h('section', { 'data-title': title }, children)
  const Row = ({ label, hint, children }) => h('div', { 'data-row': label, 'data-hint': hint }, children)
  const htmlWhilePurging = renderToStaticMarkup(h(KeptPrivateSection, {
    roster: { deletedBots: [], privateArchives: pendingArchivesView },
    actions: { releasePrivate: async () => {} },
    run: p => p,
    Section,
    Row,
  }))
  assert.equal(htmlWhilePurging, '', 'KeptPrivateSection must hide private Bots still in state.pendingPurges')

  const secretFile = join(workDir, 'secret.txt')
  const ctxWhilePurging = collectWorkspaceContext({
    ui: { activeFile: secretFile },
    roster: {
      bots: [{ id: 'chief', name: 'Chief' }],
      deletedBots: [],
      privateArchives: pendingArchivesView,
    },
    sessionId: 'chief',
    panelVisible: true,
  })
  assert.equal(ctxWhilePurging?.activeFile, undefined, 'context-collector must still hide files in a pendingPurges private Bot workDir')

  await assert.rejects(
    () => host.rt.releaseArchive('vault'),
    /finishing permanent deletion in the background/,
    'releaseArchive must reject with a distinct background-cleanup message while Bot has an incomplete pendingPurge',
  )
  assert.equal(host.rt.state.privateArchives.some(item => item.id === 'vault'), true, 'privateArchives must stay protected until pendingPurge drains')

  // Once purgeExpiredDeletedBots drains pendingPurges, archivesView clears purging, KeptPrivateSection shows it, and releaseArchive succeeds.
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(existsSync(deleted.archivePath), false, 'drainPendingPurges should remove archived memory on disk')
  assert.equal((host.rt.state.pendingPurges ?? []).length, 0)
  const settledArchivesView = host.rt.archivesView()
  assert.equal(settledArchivesView.find(item => item.id === 'vault')?.purging, undefined, 'archivesView should omit purging once pendingPurge drains')
  const htmlAfterDrain = renderToStaticMarkup(h(KeptPrivateSection, {
    roster: { deletedBots: [], privateArchives: settledArchivesView },
    actions: { releasePrivate: async () => {} },
    run: p => p,
    Section,
    Row,
  }))
  assert.equal(htmlAfterDrain.includes('data-row="Vault"'), true, 'KeptPrivateSection should show Vault once pendingPurge drains')
  await host.rt.releaseArchive('vault')
  assert.equal(host.rt.state.privateArchives.some(item => item.id === 'vault'), false, 'releaseArchive should succeed after pendingPurge finishes')
})

test('purgeDeletedBot fails closed and preserves privacy protection when removing staged archive fails', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-staged-rm-fail-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  let lockedDir
  t.after(async () => {
    if (lockedDir) {
      try { chmodSync(lockedDir, 0o700) } catch { /* ignore */ }
    }
    await host.stop()
  })
  await host.rt.load()

  const activeMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(join(activeMemDir, 'nested'), { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Secret\n')
  writeFileSync(join(activeMemDir, 'nested', 'secret.md'), '# Nested secret\n')

  await host.rt.deleteBot('vault')
  const deleted = host.rt.state.deletedBots.find(item => item.id === 'vault')
  assert.ok(deleted?.archivePath && existsSync(deleted.archivePath))

  // Lock the nested directory so renaming targetArchive -> .purging-* succeeds,
  // but recursive rm(stagedArchive) fails with EACCES.
  lockedDir = join(deleted.archivePath, 'nested')
  chmodSync(lockedDir, 0o500)

  await assert.rejects(
    () => host.rt.purgeDeletedBot('vault'),
    /Could not permanently delete archived memory/,
    'purgeDeletedBot must fail closed when rm(stagedArchive) throws',
  )

  // Archive must be restored back from .purging-*, and deletedBots + privateArchives must stay intact.
  assert.equal(existsSync(deleted.archivePath), true, 'failed staged archive rm must rename archive back to targetArchive')
  const archiveNames = readdirSync(join(host.home, 'memory', 'archive'))
  assert.equal(archiveNames.some(name => name.startsWith('.purging-')), false, 'no leftover .purging-* directory should remain when rename-back succeeds')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'vault'), true, 'vault must remain in deletedBots after failed purge')
  assert.equal(host.rt.state.privateArchives.some(item => item.id === 'vault' && item.archivePath === deleted.archivePath), true, 'privateArchives.archivePath must stay protected after failed purge')
  const owner = await host.rt.privateOwnerOf(join(deleted.archivePath, 'MEMORY.md'), { self: 'chief' })
  assert.ok(owner, 'private archived memory must stay protected after failed purge')

  // Restore permissions and verify retry succeeds cleanly.
  chmodSync(lockedDir, 0o700)
  lockedDir = undefined
  await host.rt.purgeDeletedBot('vault')
  assert.equal(existsSync(deleted.archivePath), false, 'retry after unlocking must remove archived memory')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(host.rt.state.privateArchives.find(item => item.id === 'vault')?.archivePath, undefined)
})

test('purgeDeletedBot fails closed while a leftover .purging-* directory for that Bot cannot be removed', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-leftover-purging-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  let lockedDir
  t.after(async () => {
    if (lockedDir) {
      try { chmodSync(lockedDir, 0o700) } catch { /* ignore */ }
    }
    await host.stop()
  })
  await host.rt.load()

  const activeMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(join(activeMemDir, 'nested'), { recursive: true })
  writeFileSync(join(activeMemDir, 'nested', 'secret.md'), '# Secret\n')

  await host.rt.deleteBot('vault')
  const deleted = host.rt.state.deletedBots.find(item => item.id === 'vault')
  assert.ok(deleted?.archivePath && existsSync(deleted.archivePath))

  // Simulate a previous attempt where targetArchive was renamed to .purging-vault-*
  // and both rm and rename-back failed.
  const leftoverStaged = join(host.home, 'memory', 'archive', '.purging-vault-leftover')
  renameSync(deleted.archivePath, leftoverStaged)
  lockedDir = join(leftoverStaged, 'nested')
  chmodSync(lockedDir, 0o500)

  await assert.rejects(
    () => host.rt.purgeDeletedBot('vault'),
    (err) => /Removed Vault from Recently deleted.*background/.test(err?.message ?? '')
      && !/Try again/i.test(err?.message ?? ''),
    'purgeDeletedBot must not report success while a leftover .purging-<bot>-* directory cannot be removed',
  )
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'vault'), false, 'vault must not be rolled back into deletedBots with a dangling archivePath while leftover .purging-* exists')
  assert.equal(host.rt.state.pendingPurges.some(item => item.id === 'vault'), true, 'vault must stay in pendingPurges while leftover .purging-* exists')
  assert.equal(host.rt.state.privateArchives.some(item => item.id === 'vault' && item.archivePath === deleted.archivePath), true, 'privateArchives must stay protected while leftover .purging-* exists')
  const owner = await host.rt.privateOwnerOf(join(leftoverStaged, 'nested', 'secret.md'), { self: 'chief' })
  assert.ok(owner, 'leftover .purging-* secret file must remain protected by privacy')

  // Unlock and verify background pending-purge drain removes the leftover .purging-* directory and completes cleanup.
  chmodSync(lockedDir, 0o700)
  lockedDir = undefined
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(existsSync(leftoverStaged), false, 'drain retry must remove leftover .purging-* directory')
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal((host.rt.state.pendingPurges ?? []).some(item => item.id === 'vault'), false)
  assert.equal(host.rt.state.privateArchives.find(item => item.id === 'vault')?.archivePath, undefined)
})

test('parts.js offTailAdopted clears deletingBots tombstones after remote restore so chat-tail persistence resumes', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      scout: { id: 'scout', name: 'Scout', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  // Delete scout on Host A, leaving scout in parts.js's deletingBots tombstone set.
  await host.rt.deleteBot('scout')
  assert.equal(host.rt.botOf('scout'), undefined)

  // Simulate Host B taking the lock, restoring scout in state.json, and Host A adopting disk state.
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  disk.bots.scout = { id: 'scout', name: 'Scout', role: '', instructions: '', capabilities: [], packs: [] }
  disk.deletedBots = (disk.deletedBots ?? []).filter(entry => entry.id !== 'scout')
  writeFileSync(join(host.home, 'state.json'), JSON.stringify(disk))
  rmSync(join(host.home, 'state.lock'), { force: true })

  await host.rt.refresh()
  assert.ok(host.rt.botOf('scout'), 'Host A should adopt restored scout from state.json')

  // Let initial cold fillTail settle on empty history, then emit a live assistant/message
  // and verify chat-tail disk persistence works without restarting.
  host.ctx.sessionController = { async page() { return { records: [], hasMore: false } } }
  host.rt.chatTail('scout')
  await new Promise(resolve => setTimeout(resolve, 30))
  const now = Date.now()
  for (const fn of host.ctx.listeners.get('session/event') ?? []) {
    fn({ id: 'scout' }, {
      type: 'assistant/message',
      seq: 1,
      time: now,
      data: { turn: 1, message: { content: [{ type: 'text', text: 'welcome back scout' }] } },
    })
  }
  const tailPath = join(host.home, 'chat-tails', 'scout.json')
  const deadline = Date.now() + 2000
  let savedTail
  while (Date.now() < deadline) {
    if (existsSync(tailPath)) {
      try {
        const parsed = JSON.parse(readFileSync(tailPath, 'utf8'))
        savedTail = parsed
        if (/welcome back scout/.test(String(parsed.preview ?? ''))) break
      } catch {}
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(existsSync(tailPath), true, 'offTailAdopted must clear deletingBots so adopted restored Bot persists chat tails to disk')
  assert.equal(savedTail?.session, 'scout')
  assert.match(String(savedTail?.preview ?? ''), /welcome back scout/)
})

test('pre-commit deleteBot abort preserves browser hold, initiative timing, and computer-use runtime state until commit', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      worker: { id: 'worker', name: 'Worker', role: '', instructions: '', capabilities: [], packs: [], sessionId: 'worker-part-2' },
    },
  }, { browser: true })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  // Populate runtime state across browser.js, initiative.js, and computer/index.js.
  const hold = { by: 'user', reason: 'login', note: 'Signing in' }
  host.rt.browserChannel.setHold('worker', hold)
  assert.deepEqual(host.rt.browserChannel.holdOf('worker'), hold)

  const beforeTurnEnded = Date.now() - 10
  for (const fn of host.ctx.listeners.get('session/event') ?? []) {
    fn({ id: 'worker-part-2' }, { type: 'turn/end', data: { turn: 1 } })
  }
  assert.equal(host.rt.workedSince('worker', beforeTurnEnded), true)

  await host.rt.computerEndpoint('set-enabled', { enabled: true })
  await host.rt.computerEndpoint('takeover', { botId: 'worker' })
  assert.equal(host.rt.isComputerBusy('worker'), true)

  // Abort deleteBot in pre-commit phase via a throwing pre-commit delete hook.
  const offBoom = host.rt.onBotDelete((id) => {
    if (id === 'worker') throw new Error('abort pre-commit')
  })
  t.after(() => offBoom())

  await assert.rejects(() => host.rt.deleteBot('worker'), /abort pre-commit/)
  assert.ok(host.rt.botOf('worker'), 'worker must remain live after pre-commit abort')
  assert.deepEqual(host.rt.browserChannel.holdOf('worker'), hold, 'browser hold must survive pre-commit deleteBot abort')
  assert.equal(host.rt.workedSince('worker', beforeTurnEnded), true, 'initiative timing must survive pre-commit deleteBot abort')
  assert.equal(host.rt.isComputerBusy('worker'), true, 'computer-use hold/runtime state must survive pre-commit deleteBot abort')

  // Once deleteBot commits, all three post-commit hooks clean up runtime state.
  offBoom()
  await host.rt.deleteBot('worker')
  assert.equal(host.rt.botOf('worker'), undefined)
  assert.equal(host.rt.browserChannel.holdOf('worker'), null, 'browser hold must clear after deleteBot commits')
  assert.equal(host.rt.workedSince('worker', beforeTurnEnded), false, 'initiative timing must clear after deleteBot commits')
  assert.equal(host.rt.isComputerBusy('worker'), false, 'computer-use runtime state must clear after deleteBot commits')
})

test('deleteBot persists pendingCleanup before saveForDelete and startup recovery drains armed sessions, secrets, and group goal/tasks after a crash', async (t) => {
  const initialState = {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      // Another active Bot whose session must never be archived even if tampered into pendingCleanup.
      live: { id: 'live', name: 'Live', role: '', instructions: '', sessionId: 'live-sess', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'crashed',
        name: 'Crashed',
        role: 'Ops',
        instructions: 'Watch alerts',
        deletedAt: Date.now() - 60_000,
        sessionId: 'crashed-part-2',
        sessionIds: ['crashed', 'crashed-part-2', 'crashed-group-sess'],
        pendingCleanup: {
          secrets: true,
          coordWorks: true,
          archiveSessions: ['crashed', 'crashed-part-2', 'crashed-group-sess', 'live-sess', '__proto__'],
          rooms: [{ roomId: 'room-1', wasAdmin: true }, { roomId: '__proto__' }],
        },
      },
    ],
    rooms: {
      'room-1': {
        id: 'room-1',
        name: 'Ops Room',
        members: ['chief'],
        admin: null,
        sessions: { chief: 'room-1-chief' },
        goal: {
          title: 'Ship release',
          status: 'active',
          current: 0,
          revision: 1,
          stages: [
            {
              title: 'Stage 1',
              tasks: [
                { id: 'gt-1', botId: 'crashed', title: 'Deploy', status: 'working' },
              ],
            },
          ],
        },
        tasks: {
          't-1': { id: 't-1', botId: 'crashed', title: 'Check logs', status: 'active', startedAt: Date.now() - 1000 },
        },
      },
    },
  }

  const host = startHost(initialState)
  t.after(() => host.stop())

  const archivedCalls = []
  const origArchive = host.ctx.workspaceRegistry.archiveSession
  host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    archivedCalls.push({ sid, opts })
    return origArchive(sid, opts)
  }
  const forgottenSecretBots = []
  const origForgetSecrets = host.rt.forgetBotSecrets
  host.rt.forgetBotSecrets = async (botId) => {
    forgottenSecretBots.push(botId)
    return origForgetSecrets(botId)
  }

  await host.rt.load()
  await host.rt.purgeExpiredDeletedBots()

  // Verify every deleted session (direct + group) was archived with stopActivity: true, while live-sess was untouched.
  for (const sid of ['crashed', 'crashed-part-2', 'crashed-group-sess']) {
    const call = archivedCalls.find(item => item.sid === sid)
    assert.ok(call, `startup recovery must archive ${sid}`)
    assert.equal(call.opts?.stopActivity, true, `startup recovery must pass stopActivity: true for ${sid}`)
  }
  assert.equal(archivedCalls.some(item => item.sid === 'live-sess'), false, 'must never archive a session owned by a live Bot')
  assert.ok(forgottenSecretBots.includes('crashed'), 'startup recovery must wipe pending secrets')

  // Verify group goal was paused (wasAdmin), goal task annotated, and member task cancelled.
  const room = host.rt.roomOf('room-1')
  assert.equal(room.goal.status, 'paused', 'active group goal must pause when deleted admin cleanup recovers')
  assert.equal(room.goal.stages[0].tasks[0].status, 'pending')
  assert.equal(room.tasks['t-1'].status, 'cancelled', 'open member task must cancel during crash recovery')

  // Verify pendingCleanup is cleared on disk after recovery completes.
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const entry = (disk.deletedBots ?? []).find(item => item.id === 'crashed')
  assert.ok(entry, 'crashed Bot remains in Recently deleted until expired/purged')
  assert.equal(entry.pendingCleanup, undefined, 'pendingCleanup must be cleared from disk once drained')
})

test('restoreBot and purgeDeletedBot flush pendingCleanup when a Bot was deleted right before a crash', async (t) => {
  // 1. Immediate restore after crashed delete: strips pendingCleanup and still flushes secrets + room goal/tasks.
  const hostRestore = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'alpha',
        name: 'Alpha',
        role: '',
        instructions: '',
        deletedAt: Date.now() - 10_000,
        sessionId: 'alpha',
        sessionIds: ['alpha'],
        pendingCleanup: {
          secrets: true,
          archiveSessions: ['alpha'],
          rooms: [{ roomId: 'room-a', wasAdmin: true }],
        },
      },
    ],
    rooms: {
      'room-a': {
        id: 'room-a',
        name: 'Room A',
        members: ['chief'],
        admin: null,
        sessions: { chief: 'room-a-chief' },
        goal: { title: 'Goal A', status: 'active', current: 0, revision: 1, stages: [{ title: 'S1', tasks: [] }] },
        tasks: { 'ta-1': { id: 'ta-1', botId: 'alpha', title: 'Task A', status: 'active', startedAt: Date.now() - 1000 } },
      },
    },
  })
  t.after(() => hostRestore.stop())
  const restoredSecretsFlushed = []
  const origForgetRestore = hostRestore.rt.forgetBotSecrets
  hostRestore.rt.forgetBotSecrets = async (botId) => {
    restoredSecretsFlushed.push(botId)
    return origForgetRestore(botId)
  }
  await hostRestore.rt.load()
  // Re-attach pendingCleanup to simulate restore racing ahead of background startup drain.
  const alphaEntry = hostRestore.rt.state.deletedBots.find(item => item.id === 'alpha')
  alphaEntry.pendingCleanup = { secrets: true, rooms: [{ roomId: 'room-a', wasAdmin: true }] }
  hostRestore.rt.roomOf('room-a').goal.status = 'active'
  hostRestore.rt.roomOf('room-a').tasks['ta-1'].status = 'active'
  restoredSecretsFlushed.length = 0

  const restored = await hostRestore.rt.restoreBot('alpha')
  assert.equal(restored.bot.pendingCleanup, undefined, 'restored Bot must never retain pendingCleanup')
  assert.deepEqual(restoredSecretsFlushed, ['alpha'], 'restoreBot must flush pending secrets cleanup')
  assert.equal(hostRestore.rt.roomOf('room-a').goal.status, 'paused', 'restoreBot must flush pending admin goal pause')
  assert.equal(hostRestore.rt.roomOf('room-a').tasks['ta-1'].status, 'cancelled', 'restoreBot must cancel pending member tasks')

  // 2. Immediate purge after crashed delete: still archives sessions with stopActivity: true and wipes secrets.
  const hostPurge = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'beta',
        name: 'Beta',
        role: '',
        instructions: '',
        deletedAt: Date.now() - 10_000,
        sessionId: 'beta',
        sessionIds: ['beta'],
      },
    ],
  })
  t.after(() => hostPurge.stop())
  await hostPurge.rt.load()
  const betaEntry = hostPurge.rt.state.deletedBots.find(item => item.id === 'beta')
  betaEntry.pendingCleanup = { secrets: true, archiveSessions: ['beta'] }

  const purgeArchived = []
  const purgeSecrets = []
  hostPurge.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    purgeArchived.push({ sid, opts })
  }
  hostPurge.rt.forgetBotSecrets = async (botId) => {
    purgeSecrets.push(botId)
  }

  await hostPurge.rt.purgeDeletedBot('beta')
  assert.ok(purgeArchived.some(item => item.sid === 'beta' && item.opts?.stopActivity === true), 'purgeDeletedBot must archive pending sessions with stopActivity: true')
  assert.deepEqual(purgeSecrets, ['beta'], 'purgeDeletedBot must wipe pending secrets')
})

test('deleteBot surfaces cleanupWarnings for stopCoordWorks, retireWorkers, releaseBot, forgetBotRoomReports, and archiveSession failures', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      worker: { id: 'worker', name: 'Worker', role: '', instructions: '', capabilities: [], packs: [] },
    },
    rooms: {
      'room-w': {
        id: 'room-w',
        name: 'Work Room',
        members: ['chief', 'worker'],
        admin: 'chief',
        sessions: { chief: 'room-w-chief', worker: 'room-w-worker' },
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  host.rt.existingCoordDb = () => ({
    isClosed: () => false,
    readonly: false,
    transaction: () => { throw new Error('coord stop failed') },
    listWorks: () => [],
    listCalls: () => [],
    listWaits: () => [],
    workers: { list: () => [] },
  })
  host.rt.retireWorkers = async () => { throw new Error('retire workers failed') }
  host.rt.releaseBot = async () => { throw new Error('release bot failed') }
  host.rt.forgetBotRoomReports = async () => { throw new Error('room reports failed') }
  host.ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'worker') throw new Error('archive session failed')
  }

  const res = await host.rt.deleteBot('worker')
  assert.ok(res && Array.isArray(res.warnings), 'deleteBot must return warnings when core cleanup steps fail')
  for (const expected of [
    'coord stop failed',
    'retire workers failed',
    'release bot failed',
    'room reports failed',
    'archive session failed',
  ]) {
    assert.ok(res.warnings.some(msg => msg.includes(expected)), `cleanupWarnings must include "${expected}", got: ${JSON.stringify(res.warnings)}`)
  }

  // Failed archiveSession and coordWorks/rooms must remain persisted in pendingCleanup for retry.
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const deleted = (disk.deletedBots ?? []).find(entry => entry.id === 'worker')
  assert.ok(deleted?.pendingCleanup, 'failed post-commit cleanup steps must remain in pendingCleanup on disk')
  assert.equal(deleted.pendingCleanup.coordWorks, true)
  assert.ok(deleted.pendingCleanup.archiveSessions.includes('worker'))
  assert.ok(deleted.pendingCleanup.rooms.some(item => item.roomId === 'room-w'))
  assert.equal(deleted.pendingCleanup.secrets, undefined, 'succeeded secrets cleanup must be cleared from pendingCleanup')
})

test('restoreBot rejects folder-overlap privacy conflict introduced concurrently during pendingCleanup.secrets await', async (t) => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'ds-bot-restore-secrets-race-'))
  t.after(() => rmSync(sharedDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      pub: { id: 'pub', name: 'Pub', role: '', instructions: '', workDir: sharedDir, capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Seed archived memory so we also verify rollback on privacy rejection.
  const botMemDir = join(host.home, 'memory', 'bots', 'pub')
  mkdirSync(botMemDir, { recursive: true })
  writeFileSync(join(botMemDir, 'MEMORY.md'), '# pub memory\n')

  await host.rt.deleteBot('pub')
  const pubDeleted = host.rt.state.deletedBots.find(entry => entry.id === 'pub')
  assert.ok(pubDeleted?.archivePath, 'deleted public Bot must have archived memory')
  // Simulate crash before secrets cleanup cleared pendingCleanup.secrets.
  pubDeleted.pendingCleanup = { secrets: true }

  // While restoreBot awaits forgetBotSecrets('pub'), a concurrent updateBot makes Vault private on sharedDir.
  const origForget = host.rt.forgetBotSecrets
  let concurrentUpdateDone = false
  host.rt.forgetBotSecrets = async (botId) => {
    if (botId === 'pub' && !concurrentUpdateDone) {
      concurrentUpdateDone = true
      await host.rt.updateBot('vault', { workDir: sharedDir, private: true })
    }
    return origForget(botId)
  }

  await assert.rejects(
    () => host.rt.restoreBot('pub'),
    /private Bot/i,
    'restoreBot must re-verify privacy after pendingCleanup awaits and reject overlapping folder',
  )
  assert.equal(concurrentUpdateDone, true, 'concurrent updateBot must have completed during forgetBotSecrets await')
  assert.equal(host.rt.botOf('pub'), undefined, 'conflicting public Bot must not be committed to state.bots')
  assert.ok(
    host.rt.state.deletedBots.some(entry => entry.id === 'pub'),
    'conflicting public Bot must remain in Recently deleted',
  )
  assert.equal(existsSync(pubDeleted.archivePath), true, 'restored memory must roll back to archivePath on privacy rejection')
})

test('restoreBot flushes pendingCleanup.coordWorks, retired workers, and archiveSessions before commit', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      live: { id: 'live', name: 'Live', role: '', instructions: '', sessionId: 'live-sess', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'alpha',
        name: 'Alpha',
        role: '',
        instructions: '',
        deletedAt: Date.now() - 10_000,
        sessionId: 'alpha-part-2',
        sessionIds: ['alpha-part-1', 'alpha-part-2', 'alpha-task-1', 'alpha-group-1'],
        segments: [{ sessionId: 'alpha-part-1', from: 1, to: 2 }],
      },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const alphaEntry = host.rt.state.deletedBots.find(item => item.id === 'alpha')
  alphaEntry.pendingCleanup = {
    secrets: true,
    coordWorks: true,
    archiveSessions: ['alpha-part-2', 'alpha-part-1', 'alpha-task-1', 'alpha-group-1', 'live-sess'],
  }

  const stoppedWorks = []
  host.rt.existingCoordDb = () => ({
    isClosed: () => false,
    readonly: false,
    transaction: fn => fn(),
    listWorks: ({ botId } = {}) => (botId === 'alpha' ? [{ workId: 'w-alpha-1', botId: 'alpha', status: 'running' }] : []),
    listCalls: () => [],
    listWaits: () => [],
    getWork: workId => (workId === 'w-alpha-1' ? { workId: 'w-alpha-1', botId: 'alpha', status: 'running', workRef: 'W1' } : undefined),
    stopWork: (workId, opts) => {
      stoppedWorks.push({ workId, by: opts.by })
      return { settled: true, wokenWorkIds: [], executionSnapshots: [] }
    },
    workers: { list: () => [] },
  })
  const retiredBots = []
  host.rt.retireWorkers = async (botId) => {
    retiredBots.push(botId)
    return ['alpha-worker-1']
  }
  const archived = []
  const unarchived = []
  host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    archived.push({ sid, opts })
  }
  host.ctx.workspaceRegistry.unarchiveSession = async (sid) => {
    unarchived.push(sid)
  }

  const restored = await host.rt.restoreBot('alpha')
  assert.equal(restored.bot.pendingCleanup, undefined, 'restored Bot must not keep pendingCleanup')
  assert.deepEqual(
    stoppedWorks,
    [{ workId: 'w-alpha-1', by: 'roster:restoreBot:pendingCleanup' }],
    'restoreBot must flush pendingCleanup.coordWorks before commit',
  )
  assert.deepEqual(retiredBots, ['alpha'], 'restoreBot must retire pending workers before commit')
  for (const sid of ['alpha-part-2', 'alpha-part-1', 'alpha-task-1', 'alpha-group-1', 'alpha-worker-1']) {
    assert.ok(
      archived.some(item => item.sid === sid && item.opts?.stopActivity === true),
      `restoreBot must archive pending session ${sid} with stopActivity: true`,
    )
  }
  assert.equal(
    archived.some(item => item.sid === 'live-sess'),
    false,
    'restoreBot must never archive a session owned by another active Bot',
  )
  assert.deepEqual(unarchived, ['alpha-part-2'], 'restoreBot must only unarchive the primary session after commit')
})

test('concurrent restoreBot aborts background drainPendingDeleteCleanups without tearing down restored session or secrets', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'alpha',
        name: 'Alpha',
        role: '',
        instructions: '',
        deletedAt: Date.now() - 10_000,
        sessionId: 'alpha-primary',
        sessionIds: ['alpha-seg-1', 'alpha-primary'],
        segments: [{ sessionId: 'alpha-seg-1', from: 1, to: 2 }],
        pendingCleanup: {
          secrets: true,
          coordWorks: true,
          archiveSessions: ['alpha-seg-1', 'alpha-primary'],
        },
      },
    ],
  })
  t.after(() => host.stop())

  let pauseOldSeg
  const oldSegPaused = new Promise((resolve) => { pauseOldSeg = resolve })
  let releaseOldSeg
  const oldSegGate = new Promise((resolve) => { releaseOldSeg = resolve })

  const events = []
  host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    events.push({ type: 'archive', sid, stopActivity: opts?.stopActivity })
    if (sid === 'alpha-seg-1' && pauseOldSeg !== null) {
      const notify = pauseOldSeg
      pauseOldSeg = null
      notify()
      await oldSegGate
    }
  }
  host.ctx.workspaceRegistry.unarchiveSession = async (sid) => {
    events.push({ type: 'unarchive', sid })
  }
  const origRelease = host.rt.releaseSession?.bind(host.rt)
  host.rt.releaseSession = (sid, opts) => {
    events.push({ type: 'release', sid, reason: opts?.reason })
    return origRelease?.(sid, opts)
  }
  const origForgetSecrets = host.rt.forgetBotSecrets.bind(host.rt)
  host.rt.forgetBotSecrets = async (botId) => {
    events.push({ type: 'forgetSecrets', botId })
    return origForgetSecrets(botId)
  }

  // Loading triggers background drainPendingDeleteCleanups via rt.onStoreLoaded.
  await host.rt.load()
  await oldSegPaused

  // User clicks Restore while background cleanup is paused mid-flight on alpha-seg-1.
  const restorePromise = host.rt.restoreBot('alpha')
  // Release the paused archiveSession call so background cleanup resumes and aborts.
  releaseOldSeg()
  const restored = await restorePromise

  assert.equal(restored.bot.id, 'alpha')
  assert.ok(host.rt.botOf('alpha'), 'Alpha must be live after restore')
  const unarchiveIdx = events.findIndex(e => e.type === 'unarchive' && e.sid === 'alpha-primary')
  assert.ok(unarchiveIdx >= 0, 'restoreBot must unarchive primary session')
  const postUnarchiveTears = events
    .slice(unarchiveIdx + 1)
    .filter(e => (e.type === 'archive' || e.type === 'release') && e.sid === 'alpha-primary')
  assert.deepEqual(
    postUnarchiveTears,
    [],
    'background delete cleanup must never re-archive or release the restored Bot primary session after unarchive',
  )
  const postUnarchiveSecretWipes = events
    .slice(unarchiveIdx + 1)
    .filter(e => e.type === 'forgetSecrets' && e.botId === 'alpha')
  assert.deepEqual(
    postUnarchiveSecretWipes,
    [],
    'background delete cleanup must never wipe secrets after restore commits',
  )
})

test('deleteBot keeps dropped room sessions in pendingCleanup and reports warning when dropGroupSession rejects', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: '', instructions: '', capabilities: [], packs: [] },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Team Room',
        members: ['chief', 'helper'],
        admin: 'chief',
        sessions: { chief: 'r1-chief', helper: 'r1-helper-sess' },
        segments: { helper: [{ sessionId: 'r1-helper-seg1', from: 1, to: 2 }] },
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  host.rt.dropGroupSession = async () => {
    throw new Error('drop-group-boom')
  }
  const archived = []
  host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    archived.push({ sid, stopActivity: opts?.stopActivity })
  }

  const delRes = await host.rt.deleteBot('helper')
  assert.ok(
    Array.isArray(delRes?.warnings) && delRes.warnings.some(msg => String(msg).includes('drop-group-boom')),
    'deleteBot must surface dropGroupSession rejection in cleanupWarnings',
  )
  const deletedEntry = host.rt.state.deletedBots.find(item => item.id === 'helper')
  assert.ok(deletedEntry, 'deleted Bot must be in Recently deleted')
  const pendingSids = deletedEntry.pendingCleanup?.archiveSessions ?? []
  assert.ok(
    pendingSids.includes('r1-helper-sess') && pendingSids.includes('r1-helper-seg1'),
    'failed dropGroupSession must leave dropped room sessions in pendingCleanup.archiveSessions for retry',
  )

  // Subsequent sweep drains pendingCleanup and archives the dropped room sessions.
  archived.length = 0
  await host.rt.purgeExpiredDeletedBots()
  assert.ok(archived.some(item => item.sid === 'r1-helper-sess' && item.stopActivity === true))
  assert.ok(archived.some(item => item.sid === 'r1-helper-seg1' && item.stopActivity === true))
  assert.equal(deletedEntry.pendingCleanup, undefined, 'pendingCleanup must be cleared after retry succeeds')
})

test('recoverPending discards unapplied WAL when deleted Bot has undefined archivePath instead of recreating memory/bots/<id>', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-wal-no-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'state.json')
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'ghost', name: 'Ghost', role: '', instructions: 'Gone', deletedAt: Date.now(), private: true },
    ],
  }, null, 2))
  // Seed an interrupted WAL for `bot:ghost` whose deletedBots entry has archivePath: undefined.
  writeFileSync(join(dir, 'memory', 'pending.json'), JSON.stringify({
    id: 'wal-ghost-1',
    time: Date.now(),
    op: 'add',
    scope: 'bot:ghost',
    steps: [
      { action: 'write', path: 'bots/ghost/MEMORY.md', text: '# Ghost\n- Should not recreate active dir\n' },
    ],
    row: { id: 'wal-ghost-1', time: Date.now(), op: 'add', scope: 'bot:ghost', actor: 'ghost', actorName: 'Ghost', file: 'MEMORY.md', after: '- Should not recreate active dir' },
  }))

  const host = startHost(undefined, { home: dir, memory: true })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  assert.equal(
    existsSync(join(dir, 'memory', 'bots', 'ghost')),
    false,
    'recoverPending must not recreate memory/bots/<id> when deleted Bot has archivePath === undefined',
  )
  assert.equal(
    existsSync(join(dir, 'memory', 'pending.json')),
    false,
    'unapplied WAL for archivePath-less deleted Bot must be discarded cleanly',
  )
})

test('deletedBotsView strips internal persistence fields and non-finite deletedAt stays excluded from retention-shortening expiry', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'internal',
        name: 'Internal',
        role: 'Ops',
        instructions: 'Secret prompt',
        private: true,
        workDir: '/tmp/internal-work',
        extraDirs: ['/tmp/internal-extra'],
        avatar: { kind: 'emoji', value: '🤖' },
        deletedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        archivePath: '/tmp/fake-archive',
        avatarImageFile: '0123456789abcdef0123456789abcdef.txt',
        sessionId: 'internal-1',
        sessionIds: ['internal-1'],
        segments: [{ sessionId: 'internal-0', from: 1, to: 2 }],
        tasks: [{ id: 't1', status: 'stopped' }],
        sessionState: { closedCards: { 'internal-1': { c1: true } } },
        pendingCleanup: { secrets: true },
      },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()

  const view = host.rt.deletedBotsView()
  assert.equal(view.length, 1)
  const projected = view[0]
  assert.equal(projected.id, 'internal')
  assert.equal(projected.name, 'Internal')
  assert.equal(projected.private, true)
  assert.equal(projected.workDir, '/tmp/internal-work')
  assert.deepEqual(projected.extraDirs, ['/tmp/internal-extra'])
  assert.deepEqual(projected.avatar, { kind: 'emoji', value: '🤖' })
  assert.equal(projected.hasMemory, true)
  assert.equal(projected.hasSessions, true)
  const forbiddenFields = ['archivePath', 'pendingCleanup', 'segments', 'tasks', 'sessionId', 'sessionIds', 'sessionState', 'avatarImageFile', 'instructions']
  for (const forbidden of forbiddenFields) {
    assert.equal(Object.hasOwn(projected, forbidden), false, `deletedBotsView must strip internal field ${forbidden}`)
  }

  // Mutating projected nested objects/arrays must not mutate host state.deletedBots.
  projected.avatar.value = 'mutated'
  projected.extraDirs.push('/tmp/mutated')
  assert.equal(host.rt.state.deletedBots[0].avatar.value, '🤖')
  assert.deepEqual(host.rt.state.deletedBots[0].extraDirs, ['/tmp/internal-extra'])

  // The channel `state` endpoint (ch.view()) must serve the same host-safe projection.
  const stateRes = await host.call('state', {})
  assert.equal(stateRes.ok, true)
  const viewFromChannel = (stateRes.value?.deletedBots ?? []).find(item => item.id === 'internal')
  assert.ok(viewFromChannel)
  for (const forbidden of forbiddenFields) {
    assert.equal(Object.hasOwn(viewFromChannel, forbidden), false, `ch.view().deletedBots must strip internal field ${forbidden}`)
  }

  // Non-finite deletedAt in memory must NOT be flagged as expiring by set-prefs or purgeExpiredDeletedBots.
  host.rt.state.deletedBots[0].deletedAt = Number.NaN
  const prefsRes = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(prefsRes.ok, true)
  assert.equal(prefsRes.value?.recycleBinCleanup?.requiresConfirmation, undefined)
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'internal'), true)
  const sweep = await host.rt.purgeExpiredDeletedBots({
    now: Date.now(),
    allowedEntries: [{ id: 'internal' }],
  })
  assert.equal(sweep.purged, 0)
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'internal'), true)
})

test('finishPurgeCleanup keeps failed pendingCleanup in pendingPurges for retry and aborts on write-lease loss', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      beta: { id: 'beta', name: 'Beta', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Seed memory so purgeBotMemory removes a real archive directory on disk.
  const betaMemDir = join(host.home, 'memory', 'bots', 'beta')
  mkdirSync(betaMemDir, { recursive: true })
  writeFileSync(join(betaMemDir, 'MEMORY.md'), '# beta memory\n')

  await host.rt.deleteBot('beta')
  const betaDeleted = host.rt.state.deletedBots.find(item => item.id === 'beta')
  assert.ok(betaDeleted?.archivePath && existsSync(betaDeleted.archivePath), 'deleted Bot must have archived memory')
  const originalArchivePath = betaDeleted.archivePath

  // Simulate interrupted post-commit cleanup leaving secrets + 2 sessions in pendingCleanup.
  betaDeleted.pendingCleanup = {
    secrets: true,
    archiveSessions: ['beta-seg-1', 'beta'],
  }

  let failOldSeg = true
  const archived = []
  host.ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    archived.push({ sid, stopActivity: opts?.stopActivity })
    if (sid === 'beta-seg-1' && failOldSeg) throw new Error('transient-archive-boom')
  }
  const origForgetSecrets = host.rt.forgetBotSecrets.bind(host.rt)
  const wipedSecrets = []
  host.rt.forgetBotSecrets = async (botId) => {
    wipedSecrets.push(botId)
    return origForgetSecrets(botId)
  }

  await host.rt.purgeDeletedBot('beta')
  assert.equal(existsSync(originalArchivePath), false, 'archived memory directory must be purged on disk')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'beta'), false)
  assert.deepEqual(wipedSecrets, ['beta'], 'secrets step should succeed during first purge attempt')

  // Because beta-seg-1 failed transiently, state.pendingPurges must retain beta with archivePath cleared
  // and only the remaining failed archiveSession persisted on disk.
  const diskAfterFail = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const remainingPurge = (diskAfterFail.pendingPurges ?? []).find(item => item.id === 'beta')
  assert.ok(remainingPurge, 'failed pendingCleanup must keep record in state.pendingPurges for retry')
  assert.equal(remainingPurge.archivePath, undefined, 'cleared archivePath must be persisted once disk archive is removed')
  assert.equal(remainingPurge.pendingCleanup?.secrets, undefined, 'succeeded secrets step must be cleared')
  assert.deepEqual(remainingPurge.pendingCleanup?.archiveSessions, ['beta-seg-1'])

  // Once the transient failure clears, drainPendingPurges (via purgeExpiredDeletedBots) retries and finishes.
  failOldSeg = false
  archived.length = 0
  await host.rt.purgeExpiredDeletedBots()
  assert.ok(
    archived.some(item => item.sid === 'beta-seg-1' && item.stopActivity === true),
    'drainPendingPurges must retry remaining pendingCleanup archiveSessions',
  )
  const diskAfterRetry = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  assert.equal(diskAfterRetry.pendingPurges, undefined, 'pendingPurges must be removed once pendingCleanup empties')

  // Verify write-lease loss inside finishPurgeCleanup aborts runPendingDeleteCleanup before later side effects.
  host.rt.state.pendingPurges = [
    {
      id: 'gamma',
      deletedAt: Date.now() - 5_000,
      pendingCleanup: {
        secrets: true,
        archiveSessions: ['gamma-seg-1'],
      },
    },
  ]
  let leaseValid = true
  const origLease = host.rt.teamWriteLease
  const origAssertLease = host.rt.assertTeamWriteLease
  host.rt.teamWriteLease = () => ({ epoch: 1 })
  host.rt.assertTeamWriteLease = () => {
    if (!leaseValid) throw new Error('ELOCKLOST')
  }
  const gammaArchived = []
  host.ctx.workspaceRegistry.archiveSession = async (sid) => {
    gammaArchived.push(sid)
  }
  host.rt.forgetBotSecrets = async () => {
    leaseValid = false
  }
  try {
    await host.rt.purgeExpiredDeletedBots()
  } finally {
    host.rt.teamWriteLease = origLease
    host.rt.assertTeamWriteLease = origAssertLease
  }
  assert.deepEqual(gammaArchived, [], 'finishPurgeCleanup must abort runPendingDeleteCleanup immediately on lease loss')
  assert.equal(
    (host.rt.state.pendingPurges ?? []).some(item => item.id === 'gamma'),
    true,
    'finishPurgeCleanup must not remove pendingPurges after write-lease loss',
  )
})

test('restoreBot retains failed pendingCleanup items with memory rollback and guards sessionMissing with write lease', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      alpha: { id: 'alpha', name: 'Alpha', role: '', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const alphaMemDir = join(host.home, 'memory', 'bots', 'alpha')
  mkdirSync(alphaMemDir, { recursive: true })
  writeFileSync(join(alphaMemDir, 'MEMORY.md'), '# alpha memory\n')

  await host.rt.deleteBot('alpha')
  const alphaDeleted = host.rt.state.deletedBots.find(item => item.id === 'alpha')
  assert.ok(alphaDeleted?.archivePath && existsSync(alphaDeleted.archivePath))
  alphaDeleted.pendingCleanup = {
    secrets: true,
    archiveSessions: ['alpha-seg-1', 'alpha'],
  }

  let failOldSeg = true
  host.ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'alpha-seg-1' && failOldSeg) throw new Error('archive-seg-failed')
  }

  await assert.rejects(
    () => host.rt.restoreBot('alpha'),
    /pending delete cleanup/i,
    'restoreBot must not silently discard failed pendingCleanup items',
  )
  assert.equal(host.rt.botOf('alpha'), undefined, 'failed pendingCleanup must abort restoreBot commit')
  assert.equal(existsSync(alphaDeleted.archivePath), true, 'restored memory must roll back to archivePath')
  const disk = JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
  const stillDeleted = (disk.deletedBots ?? []).find(item => item.id === 'alpha')
  assert.equal(stillDeleted?.pendingCleanup?.secrets, undefined, 'succeeded secrets step must be cleared on disk')
  assert.deepEqual(stillDeleted?.pendingCleanup?.archiveSessions, ['alpha-seg-1'])

  // Once the transient archive error clears, restoreBot succeeds and tests unarchiveSession lease guard.
  failOldSeg = false
  let leaseValid = true
  const origLease = host.rt.teamWriteLease
  const origAssertLease = host.rt.assertTeamWriteLease
  const origSave = host.rt.save
  const saveCalls = []
  const realLease = origLease()
  host.rt.teamWriteLease = () => realLease
  host.rt.assertTeamWriteLease = (lease) => {
    if (!leaseValid) throw new Error('ELOCKLOST')
    return origAssertLease(lease)
  }
  host.rt.save = async (opts) => {
    saveCalls.push(opts)
    return origSave(opts)
  }
  host.ctx.workspaceRegistry.unarchiveSession = async () => {
    // Lose write lease right before unarchiveSession rejects.
    leaseValid = false
    throw new Error('unarchive-failed-after-lease-loss')
  }
  let res
  try {
    res = await host.rt.restoreBot('alpha')
  } finally {
    host.rt.teamWriteLease = origLease
    host.rt.assertTeamWriteLease = origAssertLease
    host.rt.save = origSave
  }
  assert.equal(res.sessionWarning, true)
  assert.equal(res.bot.sessionMissing, undefined, 'sessionMissing must not be mutated after write-lease loss')
  assert.equal(saveCalls.length, 1, 'rt.save must not be called for sessionMissing after write-lease loss')
  assert.deepEqual(saveCalls[0]?.lease, realLease, 'restoreBot commit save must pass write lease')
})

test('restoreBot computes restoredName after awaiting pendingCleanupOps so concurrent updateBot cannot create duplicate names', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] },
      bob: { id: 'bob', name: 'Bob', role: '', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'alice',
        name: 'Alice',
        role: '',
        instructions: 'Original Alice',
        deletedAt: Date.now() - 1000,
      },
    ],
  })
  t.after(() => host.stop())
  await host.rt.load()
  host.rt.state.deletedBots[0].pendingCleanup = { secrets: true }

  let secretsEntered
  const enteredPromise = new Promise((resolve) => { secretsEntered = resolve })
  let releaseSecrets
  const secretsGate = new Promise((resolve) => { releaseSecrets = resolve })
  const origForget = host.rt.forgetBotSecrets
  host.rt.forgetBotSecrets = async (botId) => {
    if (botId === 'alice') {
      secretsEntered()
      await secretsGate
    }
    return origForget?.(botId)
  }

  // Start background drain so `pendingCleanupOps` holds an in-flight cleanup for `alice`.
  const drainPromise = host.rt.purgeExpiredDeletedBots(Date.now())
  await enteredPromise

  // Start restoring `alice`; it must wait for `pendingCleanupOps` before choosing `restoredName`.
  const restorePromise = host.rt.restoreBot('alice')
  await Promise.resolve()

  // While `restoreBot` is awaiting `pendingCleanupOps`, another Bot takes the name "Alice".
  const renamed = await host.rt.updateBot('bob', { name: 'Alice' })
  assert.equal(renamed.name, 'Alice')

  // Unblock pending cleanup and finish restore.
  releaseSecrets()
  const [res] = await Promise.all([restorePromise, drainPromise])
  host.rt.forgetBotSecrets = origForget

  assert.equal(res.renamed, true, 'restoreBot must suffix the restored Bot name when taken during pendingCleanupOps wait')
  assert.equal(res.bot.name, 'Alice 2')
  const names = Object.values(host.rt.state.bots).map(b => b.name.toLowerCase())
  assert.equal(new Set(names).size, names.length, 'active Bot names must remain unique')
})

test('reconcileDeletedBotArchives and rollbackBotMemoryArchive refuse archives referenced by state.pendingPurges', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pending-purge-reconcile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const archiveDir = join(dir, 'memory', 'archive', 'ghost-2026-01-01T00-00-00-000Z')
  mkdirSync(archiveDir, { recursive: true })
  writeFileSync(join(archiveDir, 'MEMORY.md'), '# Should not be rolled back\n')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      ghost: { id: 'ghost', name: 'Ghost', role: '', instructions: 'Active', capabilities: [], packs: [] },
    },
    deletedBots: [],
    pendingPurges: [
      { id: 'ghost', archivePath: archiveDir, deletedAt: Date.now() - 10_000 },
    ],
  }, null, 2))

  // Startup reconcileDeletedBotArchives runs before sweepRecycleBin/drainPendingPurges;
  // it must not rename the pendingPurges archive back into memory/bots/ghost.
  const host = startHost(undefined, { home: dir, memory: false })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady?.()
  assert.equal(
    existsSync(join(dir, 'memory', 'bots', 'ghost')),
    false,
    'startup reconciliation must not restore an archive belonging to state.pendingPurges into active memory/bots/<id>',
  )

  // Direct rollbackBotMemoryArchive must also reject when state.pendingPurges references the botId
  // (both in-memory and on-disk).
  const secondArchive = join(dir, 'memory', 'archive', 'ghost-2026-01-02T00-00-00-000Z')
  mkdirSync(secondArchive, { recursive: true })
  writeFileSync(join(secondArchive, 'MEMORY.md'), '# Also blocked\n')
  host.rt.state.pendingPurges = [{ id: 'ghost', archivePath: secondArchive }]
  const blockedInMemory = await host.rt.rollbackBotMemoryArchive('ghost', secondArchive)
  assert.equal(blockedInMemory, false, 'canRollbackBotArchive must reject when in-memory state.pendingPurges has botId')
  assert.equal(existsSync(join(dir, 'memory', 'bots', 'ghost')), false)
  assert.equal(existsSync(secondArchive), true)

  // Even if in-memory pendingPurges is cleared, on-disk state.json pendingPurges must still block rollback.
  delete host.rt.state.pendingPurges
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      ghost: { id: 'ghost', name: 'Ghost', role: '', instructions: 'Active', capabilities: [], packs: [] },
    },
    deletedBots: [],
    pendingPurges: [{ id: 'ghost' }],
  }, null, 2))
  const blockedOnDisk = await host.rt.rollbackBotMemoryArchive('ghost', secondArchive)
  assert.equal(blockedOnDisk, false, 'canRollbackBotArchive must reject when on-disk state.json pendingPurges has botId')
  assert.equal(existsSync(join(dir, 'memory', 'bots', 'ghost')), false)
  assert.equal(existsSync(secondArchive), true)
})

test('telemetry privacy guards treat private deletedBots as private even if privateArchives is absent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-telemetry-deleted-private-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workDir = join(dir, 'secret-work')
  const extraDir = join(dir, 'secret-extra')
  const archivePath = join(dir, 'memory', 'archive', 'vault-2026-01-01T00-00-00-000Z')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(extraDir, { recursive: true })
  mkdirSync(archivePath, { recursive: true })

  const host = startHost(undefined, { home: dir, memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  // Simulate state.deletedBots having a private Bot without a corresponding privateArchives entry.
  host.rt.state.privateArchives = []
  host.rt.state.deletedBots = [{
    id: 'vault',
    name: 'Vault',
    private: true,
    workDir,
    extraDirs: [extraDir],
    archivePath,
    sessionId: 'vault-main',
    sessionIds: ['vault-main', 'vault-seg-1'],
    deletedAt: Date.now() - 1000,
  }]

  assert.equal(host.rt.telemetry.isPrivateSession('vault-main'), true, 'primary session of private deletedBot must be private')
  assert.equal(host.rt.telemetry.isPrivateSession('vault-seg-1'), true, 'historical sessionId of private deletedBot must be private')
  assert.equal(host.rt.telemetry.isPrivateSession('unknown-offline', { failClosed: true }), true, 'failClosed must treat host as having private Bot via deletedBots')
  assert.equal(
    host.rt.telemetry.isPrivateSession('other', { record: { attributes: { 'session.cwd': join(workDir, 'sub') } } }),
    true,
    'workDir of private deletedBot must be treated as private cwd',
  )
  assert.equal(
    host.rt.telemetry.isPrivateSession('other', { record: { attributes: { 'session.cwd': join(extraDir, 'file') } } }),
    true,
    'extraDir of private deletedBot must be treated as private cwd',
  )
  assert.equal(
    host.rt.telemetry.isPrivateSession('other', { record: { attributes: { 'session.cwd': archivePath } } }),
    true,
    'archivePath of private deletedBot must be treated as private cwd',
  )
})

test('finishPurgeCleanup calls rt.forgetLocalAgentSession(sid, { persist: false }) for unreferenced purged sessions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-purge-forget-local-agent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      localhelper: { id: 'localhelper', name: 'LocalHelper', role: 'Helper', instructions: 'Help', capabilities: [], packs: [] },
    },
  }, { home: dir, memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  const sid = host.rt.chatOf('localhelper')
  host.rt.state.localAgents = { sessions: { [sid]: { adapter: 'codex', sessionId: sid } } }
  await host.rt.deleteBot('localhelper')

  const calls = []
  const origForget = host.rt.forgetLocalAgentSession
  host.rt.forgetLocalAgentSession = (sessionId, opts) => {
    calls.push({ sessionId, opts })
    return origForget ? origForget(sessionId, opts) : false
  }
  await host.rt.purgeDeletedBot('localhelper')
  host.rt.forgetLocalAgentSession = origForget

  assert.ok(
    calls.some(c => c.sessionId === sid && c.opts?.persist === false),
    'finishPurgeCleanup must invoke rt.forgetLocalAgentSession(sid, { persist: false })',
  )
  assert.equal(Object.hasOwn(host.rt.state.localAgents?.sessions ?? {}, sid), false, 'purged local-agent session must be removed from state')
})

test('commitPurgedEntry keeps pendingPurges and avoids dangling deletedBots rollback on staged purge double fault', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-purge-staged-double-fault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vaulted: { id: 'vaulted', name: 'Vaulted', role: 'Helper', instructions: 'Keep', capabilities: [], packs: [] },
    },
  }, { home: dir, memory: true })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady?.()

  const memDir = join(dir, 'memory', 'bots', 'vaulted')
  mkdirSync(memDir, { recursive: true })
  writeFileSync(join(memDir, 'MEMORY.md'), '# Notes\n')
  await host.rt.deleteBot('vaulted')
  const deletedEntry = host.rt.state.deletedBots.find(item => item.id === 'vaulted')
  assert.ok(deletedEntry?.archivePath, 'expected archived memory path on deleted Bot')

  // Simulate purgeBotMemory returning 'staged' (rm(stagedArchive) + rollback rename both failed).
  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async () => 'staged'
  await assert.rejects(
    () => host.rt.purgeDeletedBot('vaulted'),
    (err) => /Removed Vaulted from Recently deleted.*background/.test(err?.message ?? '')
      && !/Try again/i.test(err?.message ?? ''),
    'purgeDeletedBot must report background cleanup instead of misleading Try again on staged purge',
  )

  // Entry must NOT be rolled back into deletedBots with a dangling archivePath,
  // and pendingPurges must remain on disk for background compensation.
  assert.equal(
    host.rt.state.deletedBots.some(item => item.id === 'vaulted'),
    false,
    'deletedBots must not be rolled back with a dangling archivePath when archive is already staged for deletion',
  )
  assert.equal(
    host.rt.state.pendingPurges.some(item => item.id === 'vaulted'),
    true,
    'state.pendingPurges must remain persisted until staged purge completes',
  )
  const disk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal((disk.deletedBots ?? []).some(item => item.id === 'vaulted'), false)
  assert.equal((disk.pendingPurges ?? []).some(item => item.id === 'vaulted'), true)

  // Once purgeBotMemory succeeds on retry, purgeExpiredDeletedBots drains pendingPurges cleanly.
  host.rt.purgeBotMemory = origPurge
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(
    (host.rt.state.pendingPurges ?? []).some(item => item.id === 'vaulted'),
    false,
    'pendingPurges must drain cleanly once staged purge succeeds',
  )
})

test('emptyDeletedBots and purgeExpiredDeletedBots distinguish staged background cleanup from rollback-eligible failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-empty-staged-status-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      stagedBot: { id: 'stagedBot', name: 'StagedBot', role: 'Helper', instructions: '', capabilities: [], packs: [] },
      retryBot: { id: 'retryBot', name: 'RetryBot', role: 'Helper', instructions: '', capabilities: [], packs: [] },
      expiredStaged: { id: 'expiredStaged', name: 'ExpiredStaged', role: 'Helper', instructions: '', capabilities: [], packs: [] },
    },
  }, { home: dir, memory: true })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady?.()

  await host.rt.deleteBot('stagedBot')
  await host.rt.deleteBot('retryBot')
  await host.rt.deleteBot('expiredStaged')

  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async (_archivePath, botId) => {
    if (botId === 'stagedBot' || botId === 'expiredStaged') return 'staged'
    if (botId === 'retryBot') return false
    return true
  }

  // emptyDeletedBots with only a staged entry must NOT say "Kept in Recently deleted to retry."
  await assert.rejects(
    () => host.rt.emptyDeletedBots({ ids: ['stagedBot'] }),
    (err) => /Removed StagedBot from Recently deleted.*background/.test(err?.message ?? '')
      && !/Kept in Recently deleted/i.test(err?.message ?? ''),
  )
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'stagedBot'), false)
  assert.equal(host.rt.state.pendingPurges.some(item => item.id === 'stagedBot'), true)

  // Re-add a staged bot alongside a rollback-eligible failed bot to verify combined error message.
  const retryEntry = host.rt.state.deletedBots.find(item => item.id === 'retryBot')
  assert.ok(retryEntry)
  await assert.rejects(
    () => host.rt.emptyDeletedBots({ ids: ['retryBot'] }),
    /Could not permanently delete archived memory for RetryBot\. Kept in Recently deleted to retry\./,
  )
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'retryBot'), true)

  // purgeExpiredDeletedBots must count 'staged' separately from 'skipped' (not purged) and keep pendingPurges.
  const expEntry = host.rt.state.deletedBots.find(item => item.id === 'expiredStaged')
  expEntry.deletedAt = Date.now() - 40 * 24 * 60 * 60 * 1000
  await host.rt.save()
  const sweep = await host.rt.purgeExpiredDeletedBots()
  assert.equal(sweep.purged, 0, 'staged purge must not be counted as fully purged')
  assert.equal(sweep.skipped, 0, 'staged purge removed from Recently deleted must not be counted as skipped')
  assert.equal(sweep.staged, 1, 'staged purge must be counted as staged while background cleanup finishes')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'expiredStaged'), false)
  assert.equal(host.rt.state.pendingPurges.some(item => item.id === 'expiredStaged'), true)

  host.rt.purgeBotMemory = origPurge
})

test('purgeBotMemory returns staged when trailing purgeStagedDirsForBot fails after targetArchive removal', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-trailing-staged-fail-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  let lockedLeftoverDir
  t.after(async () => {
    if (lockedLeftoverDir) {
      try { chmodSync(lockedLeftoverDir, 0o700) } catch { /* ignore */ }
    }
    await host.stop()
  })
  await host.rt.load()
  await host.rt.whenMemoryReady?.()

  const activeMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(activeMemDir, { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Secret\n')
  await host.rt.deleteBot('vault')

  const deleted = host.rt.state.deletedBots.find(item => item.id === 'vault')
  assert.ok(deleted?.archivePath && existsSync(deleted.archivePath))

  // Create a leftover `.purging-vault-*` directory with a locked child so targetArchive
  // deletion succeeds, then trailing purgeStagedDirsForBot fails with EACCES.
  const leftoverStaged = join(host.home, 'memory', 'archive', '.purging-vault-legacy')
  lockedLeftoverDir = join(leftoverStaged, 'nested')
  mkdirSync(lockedLeftoverDir, { recursive: true })
  writeFileSync(join(lockedLeftoverDir, 'old.md'), '# Leftover\n')
  chmodSync(lockedLeftoverDir, 0o500)

  await assert.rejects(
    () => host.rt.purgeDeletedBot('vault'),
    (err) => /Removed Vault from Recently deleted.*background/.test(err?.message ?? '')
      && !/Try again/i.test(err?.message ?? ''),
  )

  // targetArchive is already gone on disk, so deletedBots must NOT be rolled back with a dangling archivePath,
  // while pendingPurges and privateArchives stay intact until the leftover staged dir is removed.
  assert.equal(existsSync(deleted.archivePath), false, 'targetArchive was already deleted on disk')
  assert.equal(existsSync(leftoverStaged), true, 'locked leftover staged dir remains until unlocked')
  assert.equal(host.rt.state.deletedBots.some(item => item.id === 'vault'), false, 'must not roll back deletedBots with dangling archivePath')
  assert.equal(host.rt.state.pendingPurges.some(item => item.id === 'vault'), true, 'pendingPurges must stay persisted for background retry')
  assert.equal(
    host.rt.state.privateArchives.some(item => item.id === 'vault' && item.archivePath === deleted.archivePath),
    true,
    'privateArchives protection must stay intact until leftover staged dir is purged',
  )

  // Unlock leftover staged dir and verify pending purge drains cleanly.
  chmodSync(lockedLeftoverDir, 0o700)
  lockedLeftoverDir = undefined
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(existsSync(leftoverStaged), false, 'leftover staged dir must be removed on drain retry')
  assert.equal((host.rt.state.pendingPurges ?? []).some(item => item.id === 'vault'), false)
  assert.equal(
    host.rt.state.privateArchives.find(item => item.id === 'vault')?.archivePath,
    undefined,
    'privateArchives.archivePath should clear once leftover staged dir is removed',
  )
})

test('purgeBotMemoryDirs cleans archive/.purging-* even when bots/.purging-* fails and returns staged', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-independent-staged-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  let lockedActiveDir
  t.after(async () => {
    if (lockedActiveDir) {
      try { chmodSync(lockedActiveDir, 0o700) } catch { /* ignore */ }
    }
    await host.stop()
  })
  await host.rt.load()
  await host.rt.whenMemoryReady?.()

  const activeMemDir = join(host.home, 'memory', 'bots', 'vault')
  mkdirSync(activeMemDir, { recursive: true })
  writeFileSync(join(activeMemDir, 'MEMORY.md'), '# Secret\n')
  await host.rt.deleteBot('vault')

  // Create a locked leftover `.purging-vault-*` under `memory/bots/` AND an unlocked leftover
  // `.purging-vault-*` under `memory/archive/`. Even when the first fails, the second must be removed immediately.
  const leftoverActive = join(host.home, 'memory', 'bots', '.purging-vault-active')
  lockedActiveDir = join(leftoverActive, 'nested')
  mkdirSync(lockedActiveDir, { recursive: true })
  writeFileSync(join(lockedActiveDir, 'old.md'), '# Locked\n')
  chmodSync(lockedActiveDir, 0o500)

  const leftoverArchive = join(host.home, 'memory', 'archive', '.purging-vault-arch')
  mkdirSync(leftoverArchive, { recursive: true })
  writeFileSync(join(leftoverArchive, 'old.md'), '# Archive leftover\n')

  await assert.rejects(
    () => host.rt.purgeDeletedBot('vault'),
    (err) => /Removed Vault from Recently deleted.*background/.test(err?.message ?? ''),
  )
  assert.equal(existsSync(leftoverArchive), false, 'archive/.purging-* must be cleaned even when bots/.purging-* fails')
  assert.equal(existsSync(leftoverActive), true, 'locked bots/.purging-* remains until unlocked')
  assert.equal(host.rt.state.pendingPurges.some(item => item.id === 'vault'), true)

  chmodSync(lockedActiveDir, 0o700)
  lockedActiveDir = undefined
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(existsSync(leftoverActive), false)
  assert.equal((host.rt.state.pendingPurges ?? []).some(item => item.id === 'vault'), false)
})

test('restoreBot appends previous name to mentionNames on name collision for historical mentions', async (t) => {
  const createdBefore = 1_700_000_000_000
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: createdBefore, capabilities: [], packs: [] },
      alice: { id: 'alice', name: 'Alice', role: 'Writer', instructions: '', createdAt: createdBefore, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('alice')
  const deletedEntry = host.rt.state.deletedBots.find(item => item.id === 'alice')
  assert.ok(deletedEntry)
  const deletedAt = deletedEntry.deletedAt

  // Add a newer Bot occupying the name "Alice" after deletion.
  const newer = {
    id: 'alice-new',
    name: 'Alice',
    role: 'New',
    instructions: '',
    createdAt: deletedAt + 1000,
    capabilities: [],
    packs: [],
  }
  host.rt.state.bots[newer.id] = newer
  await host.rt.save()

  const restored = await host.rt.restoreBot('alice')
  assert.equal(restored.renamed, true)
  assert.equal(restored.bot.name, 'Alice 2')
  assert.deepEqual(restored.bot.mentionNames, [{ name: 'Alice', until: deletedAt }])

  const bots = Object.values(host.rt.state.bots)
  const beforeSpans = historicalMentionSpans('Hi @Alice', bots, deletedAt - 1)
  assert.equal(beforeSpans.length, 1)
  assert.equal(beforeSpans[0].bot.id, 'alice', 'pre-deletion @Alice must resolve to restored Bot')
  assert.equal(beforeSpans[0].renamed, true)

  const afterSpans = historicalMentionSpans('Hi @Alice', bots, deletedAt + 2000)
  assert.equal(afterSpans.length, 1)
  assert.equal(afterSpans[0].bot.id, newer.id, 'post-deletion @Alice must resolve to newer Bot')
  assert.equal(afterSpans[0].renamed, false)
})

test('finishPurgeCleanup cleans ancillary notes before removing pendingPurges and respects other pendingPurges session references', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      alpha: { id: 'alpha', name: 'Alpha', role: 'A', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  await host.rt.deleteBot('alpha')
  const deletedAlpha = host.rt.state.deletedBots.find(item => item.id === 'alpha')
  assert.ok(deletedAlpha)
  deletedAlpha.sessionIds = ['alpha-only-seg', 'shared-pending-seg']

  // Another Bot already in state.pendingPurges still references `shared-pending-seg`.
  host.rt.state.pendingPurges = [{
    id: 'other-bot',
    deletedAt: Date.now() - 5000,
    sessionIds: ['shared-pending-seg'],
  }]
  await host.rt.save()

  const deletedNotes = []
  let alphaStillInPendingPurgesDuringNoteCleanup = false
  host.rt.deleteSegmentNotes = async (sids) => {
    alphaStillInPendingPurgesDuringNoteCleanup = (host.rt.state.pendingPurges ?? []).some(item => item.id === 'alpha')
    deletedNotes.push(...sids)
  }

  await host.rt.purgeDeletedBot('alpha')

  assert.equal(
    alphaStillInPendingPurgesDuringNoteCleanup,
    true,
    'pendingPurges must still hold alpha while ancillary segment notes are being deleted',
  )
  assert.deepEqual(
    deletedNotes,
    ['alpha-only-seg'],
    'collectReferencedSegmentSessionIds must protect sessions referenced by other pendingPurges entries',
  )
  assert.equal(
    (host.rt.state.pendingPurges ?? []).some(item => item.id === 'alpha'),
    false,
    'alpha must be removed from pendingPurges once finishPurgeCleanup completes',
  )
})

test('recoverMissingSession fresh mode preserves archived initial session (lostId === bot.id) in bot.segments', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      freshbot: { id: 'freshbot', name: 'FreshBot', role: 'Helper', instructions: '', capabilities: [], packs: [], sessionMissing: 'freshbot' },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  host.archivedIds.add('freshbot')
  host.rt.createSession = async () => 'freshbot-new-1'
  host.rt.resolveAgent = async (sid) => {
    if (sid === 'freshbot') {
      throw Object.assign(new Error('Session is archived'), { archived: true })
    }
    return { id: sid }
  }
  host.ctx.workspaceRegistry.unarchiveSession = async (sid) => {
    if (sid === 'freshbot') throw new Error('still archived')
  }

  const res = await host.rt.recoverMissingSession('freshbot', { mode: 'fresh' })
  assert.equal(res.recovered, true)
  const bot = host.rt.botOf('freshbot')
  assert.ok(bot.sessionId && bot.sessionId !== 'freshbot', 'fresh mode must allocate a new sessionId')
  assert.ok(
    Array.isArray(bot.segments) && bot.segments.some(seg => seg?.sessionId === 'freshbot' && seg?.cleanPart === true),
    'archived initial session (bot.id) must be recorded in bot.segments as cleanPart so history remains reachable',
  )
})

test('side.js and btw.js clear local dropped tombstones on adopt after remote Bot restore', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-side-btw-adopt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const hostA = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      scout: { id: 'scout', name: 'Scout', role: 'Ops', instructions: '', capabilities: [], packs: [] },
    },
  }, { home: dir })
  t.after(() => hostA.stop())
  await hostA.rt.load()

  // Host A deletes scout, setting local `dropped` tombstones in side.js and btw.js.
  await hostA.rt.deleteBot('scout')
  assert.equal(hostA.rt.botOf('scout'), undefined)

  // Simulate another host restoring scout to state.json, then Host A adopting the updated state.
  const statePath = join(dir, 'state.json')
  const raw = JSON.parse(readFileSync(statePath, 'utf8'))
  const deletedScout = (raw.deletedBots ?? []).find(item => item.id === 'scout')
  assert.ok(deletedScout)
  raw.bots.scout = { id: 'scout', name: 'Scout', role: 'Ops', instructions: '', capabilities: [], packs: [] }
  raw.deletedBots = (raw.deletedBots ?? []).filter(item => item.id !== 'scout')
  raw.revision = (raw.revision ?? 0) + 1
  writeFileSync(statePath, JSON.stringify(raw, null, 2))
  rmSync(join(dir, 'state.lock'), { force: true })

  await hostA.rt.refresh()
  assert.ok(hostA.rt.botOf('scout'), 'Host A must adopt remotely restored scout')

  // sideNew must now persist `<home>/side/scout.json` instead of being blocked by stale `dropped` tombstone.
  await hostA.rt.sideNew({ sessionId: 'scout' })
  assert.equal(
    existsSync(join(dir, 'side', 'scout.json')),
    true,
    'side.js must clear dropped tombstone on adopt and persist side chats for restored Bot',
  )

  // btwPartCards must also track and cache the restored Bot's part rather than bailing on `dropped`.
  const beforeCached = hostA.rt.btwCachedParts()
  await hostA.rt.btwPartCards('scout', 'scout')
  assert.ok(
    hostA.rt.btwCachedParts() > beforeCached,
    'btw.js must clear dropped tombstone on adopt and cache cards for restored Bot',
  )
})

test('deleteBot clears session-state cards for worker and group sessions, keeps coordWorks on retireWorkers failure, and awaits group session archive', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      workerbot: { id: 'workerbot', name: 'WorkerBot', role: 'Ops', instructions: '', capabilities: [], packs: [] },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Room',
        members: ['chief', 'workerbot'],
        admin: 'chief',
        sessions: { chief: 'r1-chief', workerbot: 'r1-workerbot-sess' },
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  // Seed pending question/view cards on both the group session and an extra worker session.
  host.rt.state.questions['r1-workerbot-sess'] = { id: 'q-room', prompt: 'room question' }
  host.rt.state.views['worker-extra-1'] = { id: 'v-worker', title: 'worker view' }
  host.rt.state.questions['worker-extra-1'] = { id: 'q-worker', prompt: 'worker question' }

  // 1) Make retireWorkers return extra worker session on first bot delete, while group archive fails.
  host.rt.retireWorkers = async () => ['worker-extra-1']
  let failGroupArchive = true
  host.ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'r1-workerbot-sess' && failGroupArchive) throw new Error('group-archive-transient')
  }

  const delRes = await host.rt.deleteBot('workerbot')
  assert.equal(host.rt.state.questions['r1-workerbot-sess'], undefined, 'group session question must be cleared on deleteBot')
  assert.equal(host.rt.state.questions['worker-extra-1'], undefined, 'extra worker session question must be cleared on deleteBot')
  assert.equal(host.rt.state.views['worker-extra-1'], undefined, 'extra worker session view must be cleared on deleteBot')
  assert.ok(
    Array.isArray(delRes?.warnings) && delRes.warnings.some(msg => String(msg).includes('group-archive-transient')),
    'deleteBot must surface failed group session archiveSession warning',
  )
  const deleted = host.rt.state.deletedBots.find(item => item.id === 'workerbot')
  assert.ok(
    deleted?.pendingCleanup?.archiveSessions?.includes('r1-workerbot-sess'),
    'failed group session archive must stay in pendingCleanup.archiveSessions for retry',
  )

  // Retry succeeds when archiveSession stops failing.
  failGroupArchive = false
  await host.rt.purgeExpiredDeletedBots()
  assert.equal(deleted.pendingCleanup, undefined)

  // 2) Restore and re-delete when retireWorkers throws: pendingCleanup.coordWorks must stay true.
  await host.rt.restoreBot('workerbot')
  host.rt.retireWorkers = async () => {
    throw new Error('Worker ownership changed')
  }
  const delRes2 = await host.rt.deleteBot('workerbot')
  assert.ok(
    Array.isArray(delRes2?.warnings) && delRes2.warnings.some(msg => String(msg).includes('Worker ownership changed')),
  )
  const deleted2 = host.rt.state.deletedBots.find(item => item.id === 'workerbot')
  assert.equal(
    deleted2?.pendingCleanup?.coordWorks,
    true,
    'pendingCleanup.coordWorks must remain true when retireWorkers fails so recovery/restore retries it',
  )
})

test('background purgeExpiredDeletedBots cancels and rolls back Phase 1 when retention is raised before purgeBotMemory', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    prefs: { deletedBotRetentionDays: 7 },
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      aging: { id: 'aging', name: 'Aging', role: 'Ops', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()

  const agingMemDir = join(host.home, 'memory', 'bots', 'aging')
  mkdirSync(agingMemDir, { recursive: true })
  writeFileSync(join(agingMemDir, 'MEMORY.md'), '# aging memory\n')

  await host.rt.deleteBot('aging')
  const deletedAging = host.rt.state.deletedBots.find(item => item.id === 'aging')
  assert.ok(deletedAging?.archivePath && existsSync(deletedAging.archivePath))
  // Age it to 10 days old: expired under 7-day retention, NOT expired under 30-day retention.
  deletedAging.deletedAt = Date.now() - 10 * 24 * 60 * 60 * 1000
  await host.rt.save()

  let purgeMemoryCalled = false
  const origPurgeMemory = host.rt.purgeBotMemory.bind(host.rt)
  host.rt.purgeBotMemory = async (...args) => {
    purgeMemoryCalled = true
    return origPurgeMemory(...args)
  }

  // Intercept Phase-1 save inside commitPurgedEntry to raise retention to 30 days mid-flight.
  const origSave = host.rt.save.bind(host.rt)
  let raisedRetention = false
  host.rt.save = async (opts) => {
    const res = await origSave(opts)
    if (!raisedRetention && (host.rt.state.pendingPurges ?? []).some(p => p.id === 'aging')) {
      raisedRetention = true
      host.rt.state.prefs.deletedBotRetentionDays = 30
    }
    return res
  }

  const sweepRes = await host.rt.purgeExpiredDeletedBots({ background: true, now: Date.now() })
  assert.equal(sweepRes.purged, 0)
  assert.equal(purgeMemoryCalled, false, 'purgeBotMemory must not run after retention was raised')
  assert.equal(
    host.rt.state.deletedBots.some(item => item.id === 'aging'),
    true,
    'non-expired entry must be rolled back into state.deletedBots',
  )
  assert.equal(
    (host.rt.state.pendingPurges ?? []).some(item => item.id === 'aging'),
    false,
    'cancelled pendingPurges record must be removed',
  )
  assert.equal(existsSync(deletedAging.archivePath), true, 'archived memory must remain intact on disk')
})

test('startup reconciles orphaned live-Bot archive before WAL replay and restoreBotMemory reconciles interrupted restore before recoverPending', async (t) => {
  // Part 1: Startup with orphaned live-Bot archive + pending WAL must restore archive FIRST, then apply WAL.
  const dir1 = mkdtempSync(join(tmpdir(), 'ds-bot-wal-reconcile-order-'))
  t.after(() => rmSync(dir1, { recursive: true, force: true }))
  const archiveDir = join(dir1, 'memory', 'archive', 'helper-2026-01-01T00-00-00-000Z')
  mkdirSync(archiveDir, { recursive: true })
  writeFileSync(join(archiveDir, 'MEMORY.md'), '# Original full memory\n')
  writeFileSync(join(archiveDir, 'extra.md'), 'important note\n')
  writeFileSync(join(dir1, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      helper: { id: 'helper', name: 'Helper', role: 'Ops', instructions: '', capabilities: [], packs: [] },
    },
  }, null, 2))
  writeFileSync(join(dir1, 'memory', 'pending.json'), JSON.stringify({
    id: 'wal-helper-1',
    time: Date.now(),
    op: 'add',
    scope: 'bot:helper',
    steps: [
      { action: 'write', path: 'bots/helper/MEMORY.md', text: '# Original full memory\n- WAL addition\n' },
    ],
    row: { id: 'wal-helper-1', time: Date.now(), op: 'add', scope: 'bot:helper', actor: 'helper', actorName: 'Helper', file: 'MEMORY.md', after: '- WAL addition' },
  }))

  const host1 = startHost(undefined, { home: dir1, memory: true })
  t.after(() => host1.stop())
  await host1.rt.load()
  await host1.rt.whenMemoryReady()

  assert.equal(existsSync(archiveDir), false, 'orphaned live-Bot archive must be moved back before WAL replay')
  assert.equal(existsSync(join(dir1, 'memory', 'bots', 'helper', 'extra.md')), true, 'full archived files must be preserved')
  assert.match(readFileSync(join(dir1, 'memory', 'bots', 'helper', 'MEMORY.md'), 'utf8'), /WAL addition/)

  // Part 2: restoreBotMemory with interrupted restore (files at bots/<id>, archive missing) + pending WAL
  // must reconcile archive BEFORE recoverPending so WAL is applied instead of discarded.
  const dir2 = mkdtempSync(join(tmpdir(), 'ds-bot-restore-wal-order-'))
  t.after(() => rmSync(dir2, { recursive: true, force: true }))
  const expectedArchive = join(dir2, 'memory', 'archive', 'ghost-2026-01-01T00-00-00-000Z')
  mkdirSync(join(dir2, 'memory', 'archive'), { recursive: true })
  mkdirSync(join(dir2, 'memory', 'bots', 'ghost'), { recursive: true })
  writeFileSync(join(dir2, 'memory', 'bots', 'ghost', 'MEMORY.md'), '# Pre-WAL ghost memory\n')
  writeFileSync(join(dir2, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      { id: 'ghost', name: 'Ghost', role: '', instructions: '', deletedAt: Date.now() - 1000, archivePath: expectedArchive },
    ],
  }, null, 2))

  const host2 = startHost(undefined, { home: dir2, memory: true })
  t.after(() => host2.stop())
  await host2.rt.load()
  await host2.rt.whenMemoryReady()

  // Simulate interrupted restore right before restoreBotMemory: archive moved to bots/ghost + pending.json exists.
  rmSync(join(dir2, 'memory', 'bots', 'ghost'), { recursive: true, force: true })
  if (existsSync(expectedArchive)) {
    mkdirSync(join(dir2, 'memory', 'bots'), { recursive: true })
    renameSync(expectedArchive, join(dir2, 'memory', 'bots', 'ghost'))
  }
  writeFileSync(join(dir2, 'memory', 'pending.json'), JSON.stringify({
    id: 'wal-ghost-restore-1',
    time: Date.now(),
    op: 'add',
    scope: 'bot:ghost',
    steps: [
      { action: 'write', path: 'bots/ghost/MEMORY.md', text: '# Pre-WAL ghost memory\n- Preserved WAL write\n' },
    ],
    row: { id: 'wal-ghost-restore-1', time: Date.now(), op: 'add', scope: 'bot:ghost', actor: 'ghost', actorName: 'Ghost', file: 'MEMORY.md', after: '- Preserved WAL write' },
  }))

  const restored = await host2.rt.restoreBotMemory('ghost', expectedArchive)
  assert.equal(restored, true)
  assert.match(
    readFileSync(join(dir2, 'memory', 'bots', 'ghost', 'MEMORY.md'), 'utf8'),
    /Preserved WAL write/,
    'restoreBotMemory must reconcile interrupted restore before recoverPending so WAL writes are preserved',
  )
})

test('host taking over write lock drains pending delete cleanups immediately', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-takeover-drain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'state.json')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
    deletedBots: [
      {
        id: 'orphan',
        name: 'Orphan',
        role: '',
        instructions: '',
        deletedAt: Date.now() - 5000,
        pendingCleanup: { secrets: true, archiveSessions: ['orphan-sess'] },
      },
    ],
  }, null, 2))
  // Simulate another live process holding the write lock so Host B starts read-only.
  const lockPath = join(dir, 'state.lock')
  writeFileSync(lockPath, JSON.stringify({ pid: 1, at: Date.now(), host: 'other-host' }))

  const hostB = startHost(undefined, { home: dir })
  t.after(() => hostB.stop({ removeHome: false }))
  await hostB.rt.load()
  assert.ok(hostB.rt.readOnly(), 'Host B must start read-only while another process holds lock')

  let secretsWiped = false
  let sessionArchived = false
  let drainDone
  const drained = new Promise(resolve => { drainDone = resolve })
  const origForgetSecrets = hostB.rt.forgetBotSecrets.bind(hostB.rt)
  hostB.rt.forgetBotSecrets = async (botId) => {
    if (botId === 'orphan') secretsWiped = true
    return origForgetSecrets(botId)
  }
  hostB.ctx.workspaceRegistry.archiveSession = async (sid) => {
    if (sid === 'orphan-sess') {
      sessionArchived = true
      drainDone()
    }
  }

  // Release the foreign lock; Host B takes over via refresh().
  rmSync(lockPath, { force: true })
  await hostB.rt.refresh()
  assert.equal(hostB.rt.readOnly(), undefined, 'Host B must hold write lock after takeover')
  await Promise.race([
    drained,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for takeover drain')), 5000)),
  ])
  assert.equal(secretsWiped, true, 'Host B must wipe pending secrets immediately after write-lock takeover')
  assert.equal(sessionArchived, true, 'Host B must archive pending sessions immediately after write-lock takeover')
})

test('drainPendingDeleteCleanups clears localAgents.sessions for private Bots while preserving non-private bindings', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
  }, { memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  host.rt.state.deletedBots = [
    {
      id: 'priv-crash',
      name: 'PrivCrash',
      role: 'Ops',
      instructions: '',
      private: true,
      deletedAt: Date.now() - 1000,
      sessionId: 'priv-crash-sess',
      sessionIds: ['priv-crash-sess'],
      pendingCleanup: {
        archiveSessions: ['priv-crash-sess'],
      },
    },
    {
      id: 'pub-crash',
      name: 'PubCrash',
      role: 'Ops',
      instructions: '',
      deletedAt: Date.now() - 1000,
      sessionId: 'pub-crash-sess',
      sessionIds: ['pub-crash-sess'],
      pendingCleanup: {
        archiveSessions: ['pub-crash-sess'],
      },
    },
  ]
  host.rt.state.localAgents = {
    sessions: {
      'priv-crash-sess': { adapter: 'codex', sessionId: 'priv-crash-sess' },
      'pub-crash-sess': { adapter: 'codex', sessionId: 'pub-crash-sess' },
    },
  }

  const forgotten = []
  const prevForget = host.rt.forgetLocalAgentSession
  host.rt.forgetLocalAgentSession = (sid, opts) => {
    forgotten.push({ sid, opts })
    if (typeof prevForget === 'function') return prevForget(sid, opts)
    const sessions = host.rt.state.localAgents?.sessions
    if (sessions && Object.hasOwn(sessions, sid)) {
      delete sessions[sid]
      return true
    }
    return false
  }

  await host.rt.purgeExpiredDeletedBots()

  assert.deepEqual(
    forgotten,
    [{ sid: 'priv-crash-sess', opts: { persist: false } }],
    'drainPendingDeleteCleanups must call forgetLocalAgentSession({ persist: false }) only for private Bot sessions',
  )
  assert.equal(
    host.rt.state.localAgents.sessions['priv-crash-sess'],
    undefined,
    'private Bot localAgents.sessions entry must be removed during pending delete cleanup',
  )
  assert.deepEqual(
    host.rt.state.localAgents.sessions['pub-crash-sess'],
    { adapter: 'codex', sessionId: 'pub-crash-sess' },
    'non-private Bot localAgents.sessions binding must remain intact while in the recycle bin',
  )
})

test('deleteBot post-commit releaseBot resolves deletedBot.sessionId and fromId for in-flight forgetBotWork entries', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      worker: {
        id: 'worker',
        name: 'Worker',
        role: 'Ops',
        instructions: '',
        sessionId: 'worker-part-2',
        capabilities: [],
        packs: [],
      },
    },
  }, { memory: false })
  t.after(() => host.stop())
  await host.rt.load()

  const selfOfCalls = []
  const origSelfOf = host.rt.selfOf
  host.rt.selfOf = (id) => {
    selfOfCalls.push(id)
    return origSelfOf(id)
  }

  const delivered = []
  host.rt.deliver = async (payload) => {
    delivered.push(payload)
  }

  host.rt.forgetBotWork = (botId) => {
    if (botId !== 'worker') return []
    return [{
      exchangeId: 'ex-forget-work-1',
      senderSessionId: 'chief',
    }]
  }

  await host.rt.deleteBot('worker')

  assert.equal(host.rt.botOf('worker'), undefined, 'deleted Bot must be removed from state.bots')
  assert.ok(
    selfOfCalls.includes('worker-part-2'),
    `releaseBot must pass deletedBot.sessionId ('worker-part-2') to tellSender instead of undefined or stale botId; saw ${JSON.stringify(selfOfCalls)}`,
  )
  assert.equal(delivered.length, 1, 'sender must be notified that the deleted Bot could not answer')
  assert.equal(delivered[0].fromId, 'worker', 'answerSender must resolve fromId to the deleted botId')
  assert.equal(delivered[0].toId, 'chief')
  assert.equal(delivered[0].replyTo, 'ex-forget-work-1')
  assert.equal(delivered[0].allowDeletedSender, true)
  assert.equal(delivered[0].fromName, 'Worker')
  assert.match(delivered[0].text, /Worker was deleted before it could answer your message\./)
})

test('private Bot archiving window blocks archive walks and direct reads before privateArchives commits, and clears on abort', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-archive-window-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const hashedId = 'vault:secret/1'
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      [hashedId]: {
        id: hashedId,
        name: 'Vault',
        role: 'Secret',
        instructions: 'Top secret',
        private: true,
        workDir,
        capabilities: [],
        packs: [],
      },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  // Seed private memory using the host's own memory writer so safeId hashing matches production.
  await host.rt.memoryAdd({ botId: hashedId, scope: 'own', topic: 'Notes', text: 'classified ledger entry' })

  const archiveRoot = join(host.home, 'memory', 'archive')
  let hookEntered
  const hookEnteredPromise = new Promise((resolve) => { hookEntered = resolve })
  let releaseHook
  const releaseHookPromise = new Promise((resolve) => { releaseHook = resolve })
  let shouldAbort = true

  const offHook = host.rt.onBotDelete(async (botId) => {
    if (botId !== hashedId) return
    hookEntered()
    await releaseHookPromise
    if (shouldAbort) throw new Error('simulated pre-commit abort')
  })
  t.after(() => offHook())

  const abortedDelete = host.rt.deleteBot(hashedId)
  await hookEnteredPromise

  // At this point archiveBotMemory has moved the memory into memory/archive/<safeId>-<ts>,
  // while state.privateArchives and state.deletedBots do NOT yet contain the Bot.
  assert.equal((host.rt.state.privateArchives ?? []).some(e => e.id === hashedId), false)
  assert.equal((host.rt.state.deletedBots ?? []).some(e => e.id === hashedId), false)
  const pendingArchivePath = host.rt.deletingArchivePath(hashedId)
  assert.ok(pendingArchivePath && pendingArchivePath.startsWith(archiveRoot), 'deletingArchivePath must record the moved archive directory')
  assert.equal(existsSync(join(pendingArchivePath, 'MEMORY.md')), true)

  const searchOwner = await host.rt.privateOwnerOf(archiveRoot, { self: 'chief', search: true })
  assert.equal(searchOwner?.id, hashedId, 'grep/search walk of memory/archive must be blocked during private Bot deletion window')
  const globOwner = await host.rt.privateOwnerOf(archiveRoot, { self: 'chief', globDir: true })
  assert.equal(globOwner?.id, hashedId, 'glob walk of memory/archive must be blocked during private Bot deletion window')
  const directOwner = await host.rt.privateOwnerOf(join(pendingArchivePath, 'MEMORY.md'), { self: 'chief' })
  assert.equal(directOwner?.id, hashedId, 'direct read of newly archived private memory must be blocked before privateArchives commits')

  // Abort the delete and verify rollback clears the in-flight deleting/archiving state.
  releaseHook()
  await assert.rejects(() => abortedDelete, /simulated pre-commit abort/)
  assert.equal(host.rt.deletingBots.has(hashedId), false, 'deletingBots must clear after aborted delete')
  assert.equal(host.rt.deletingArchivePath(hashedId), undefined, 'deletingArchivePath must clear after successful archive rollback')
  assert.ok(host.rt.botOf(hashedId), 'Bot must remain active after aborted delete')

  // Now allow deleteBot to complete normally and verify protection transfers cleanly to privateArchives.
  shouldAbort = false
  await host.rt.deleteBot(hashedId)
  assert.equal(host.rt.deletingBots.has(hashedId), false)
  assert.equal(host.rt.deletingArchivePath(hashedId), undefined)
  const archived = (host.rt.state.privateArchives ?? []).find(e => e.id === hashedId)
  assert.ok(archived?.archivePath && existsSync(join(archived.archivePath, 'MEMORY.md')))
  const postCommitOwner = await host.rt.privateOwnerOf(join(archived.archivePath, 'MEMORY.md'), { self: 'chief' })
  assert.equal(postCommitOwner?.id, hashedId, 'archived private memory must remain protected after commit')
})

test('privacy guard blocks direct reads and archive walks when memory/bots/.purging-* staging dir exists', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-bots-purging-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const host = startHost({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      // Short public Bot id 'a' to prove .purging-* guard blocks before matchesOwnIdUnderRoot.
      a: { id: 'a', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      vault: { id: 'vault', name: 'Vault', role: 'Secret', instructions: 'Private', private: true, workDir, capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()
  await host.rt.deleteBot('vault')

  const stagedBotsDir = join(host.home, 'memory', 'bots', '.purging-deadbeef-a-1234')
  mkdirSync(stagedBotsDir, { recursive: true })
  const secretFile = join(stagedBotsDir, 'MEMORY.md')
  writeFileSync(secretFile, '# Secret leftover active memory\n')

  const directOwner = await host.rt.privateOwnerOf(secretFile, { self: 'a' })
  assert.equal(directOwner?.id, 'vault', 'direct read of memory/bots/.purging-* must be blocked even when caller id appears in staging dir name')

  const searchArchiveOwner = await host.rt.privateOwnerOf(join(host.home, 'memory', 'archive'), { self: 'a', search: true })
  assert.equal(searchArchiveOwner?.id, 'vault', 'archive walk must stay closed while memory/bots/.purging-* exists')
})

test('set-prefs reports staged count separately from skipped when shortening retention stages background cleanup', async (t) => {
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
      old1: { id: 'old1', name: 'OldOne', role: 'Worker', instructions: '', capabilities: [], packs: [] },
    },
  })
  t.after(() => host.stop())
  await host.rt.load()
  await host.rt.whenMemoryReady()

  const activeDir = join(host.home, 'memory', 'bots', 'old1')
  mkdirSync(activeDir, { recursive: true })
  writeFileSync(join(activeDir, 'MEMORY.md'), '# OldOne\n')
  await host.rt.deleteBot('old1')

  const entry = host.rt.state.deletedBots.find(item => item.id === 'old1')
  entry.deletedAt = Date.now() - 10 * 24 * 60 * 60 * 1000
  await host.rt.save()

  const origPurge = host.rt.purgeBotMemory
  host.rt.purgeBotMemory = async () => 'staged'
  try {
    const res = await host.call('set-prefs', {
      deletedBotRetentionDays: 7,
      confirmedExpiredEntries: [{ id: 'old1', deletedAt: entry.deletedAt }],
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.value.recycleBinCleanup, { purged: 0, skipped: 0, staged: 1, failed: false })
    assert.equal((host.rt.state.deletedBots ?? []).some(item => item.id === 'old1'), false)
    assert.equal((host.rt.state.pendingPurges ?? []).some(item => item.id === 'old1'), true)
  } finally {
    host.rt.purgeBotMemory = origPurge
  }
})

test('restoreBot pendingCleanup clears session state maps and private Bot localAgents.sessions for retired workers', async (t) => {
  const privWorkDir = mkdtempSync(join(tmpdir(), 'ds-bot-priv-w-'))
  const host = startHost({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', instructions: '', capabilities: [], packs: [] },
    },
  }, { memory: false })
  t.after(() => host.stop())
  t.after(() => rmSync(privWorkDir, { recursive: true, force: true }))
  await host.rt.load()

  host.rt.state.deletedBots = [
    {
      id: 'priv-w',
      name: 'PrivWorker',
      role: 'Ops',
      instructions: '',
      private: true,
      workDir: privWorkDir,
      deletedAt: Date.now() - 1000,
      sessionIds: ['priv-w'],
      pendingCleanup: {
        coordWorks: true,
      },
    },
    {
      id: 'pub-w',
      name: 'PubWorker',
      role: 'Ops',
      instructions: '',
      deletedAt: Date.now() - 1000,
      sessionIds: ['pub-w'],
      pendingCleanup: {
        coordWorks: true,
      },
    },
  ]
  host.rt.state.localAgents = {
    sessions: {
      'chief': { adapter: 'codex', sessionId: 'chief' },
      'priv-w-worker-1': { adapter: 'codex', sessionId: 'priv-w-worker-1' },
      'pub-w-worker-1': { adapter: 'codex', sessionId: 'pub-w-worker-1' },
    },
  }
  const stateMapKeys = [
    'questions',
    'views',
    'resolvedViews',
    'closedCards',
    'closedCardSeqs',
    'exchangeTurns',
    'switching',
  ]
  for (const key of stateMapKeys) {
    host.rt.state[key] = {
      ...host.rt.state[key],
      'chief': { keep: true },
      'priv-w-worker-1': { stale: true },
      'pub-w-worker-1': { stale: true },
    }
  }

  const retiredByBot = new Map([
    ['priv-w', ['priv-w-worker-1']],
    ['pub-w', ['pub-w-worker-1']],
  ])
  const prevRetireWorkers = host.rt.retireWorkers
  host.rt.retireWorkers = async (botId) => retiredByBot.get(botId) ?? []

  const forgotten = []
  const prevForget = host.rt.forgetLocalAgentSession
  host.rt.forgetLocalAgentSession = (sid, opts) => {
    forgotten.push({ sid, opts })
    if (typeof prevForget === 'function') return prevForget(sid, opts)
    const sessions = host.rt.state.localAgents?.sessions
    if (sessions && Object.hasOwn(sessions, sid)) {
      delete sessions[sid]
      return true
    }
    return false
  }

  try {
    const privRes = await host.call('restore-bot', { id: 'priv-w' })
    assert.equal(privRes.ok, true, `restore-bot priv-w failed: ${JSON.stringify(privRes.error)}`)
    const pubRes = await host.call('restore-bot', { id: 'pub-w' })
    assert.equal(pubRes.ok, true, `restore-bot pub-w failed: ${JSON.stringify(pubRes.error)}`)
  } finally {
    host.rt.retireWorkers = prevRetireWorkers
    host.rt.forgetLocalAgentSession = prevForget
  }

  assert.deepEqual(
    forgotten,
    [{ sid: 'priv-w-worker-1', opts: { persist: false } }],
    'restoreBot pendingCleanup must call forgetLocalAgentSession({ persist: false }) only for private Bot sessions',
  )
  assert.equal(
    Object.hasOwn(host.rt.state.localAgents.sessions, 'priv-w-worker-1'),
    false,
    'private Bot retired worker localAgents.sessions entry must be removed during restoreBot pendingCleanup',
  )
  assert.deepEqual(
    host.rt.state.localAgents.sessions['pub-w-worker-1'],
    { adapter: 'codex', sessionId: 'pub-w-worker-1' },
    'non-private Bot localAgents.sessions binding must remain intact during restoreBot pendingCleanup',
  )
  assert.deepEqual(
    host.rt.state.localAgents.sessions.chief,
    { adapter: 'codex', sessionId: 'chief' },
    'unrelated active Bot localAgents.sessions binding must remain intact',
  )
  for (const key of stateMapKeys) {
    assert.equal(
      Object.hasOwn(host.rt.state[key], 'priv-w-worker-1'),
      false,
      `restoreBot pendingCleanup must clear state.${key} for private Bot retired worker`,
    )
    assert.equal(
      Object.hasOwn(host.rt.state[key], 'pub-w-worker-1'),
      false,
      `restoreBot pendingCleanup must clear state.${key} for non-private Bot retired worker`,
    )
    assert.deepEqual(
      host.rt.state[key].chief,
      { keep: true },
      `restoreBot pendingCleanup must preserve state.${key} for unrelated active Bot`,
    )
  }
})



