import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { teamActions } from '../src/client/team-core/actions.js'

function startHost(initialState, { home: existingHome } = {}) {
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
  const rt = createRuntime(ctx, { home })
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
        codeMode: 'hybrid',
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
  assert.equal(snap.codeMode, 'hybrid')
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
  assert.equal(restored.codeMode, 'hybrid')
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

  // Wait for startup cleanup in memory recovery effect to settle.
  await host.rt.load()
  await new Promise(resolve => setTimeout(resolve, 60))

  assert.equal(host.rt.state.deletedBots.length, 1, '31-day-old entry should be purged on startup under default 30-day retention')
  assert.equal(host.rt.state.deletedBots[0].id, 'freshBot')
  assert.equal(existsSync(oldArchive), false, 'expired archive directory should be removed on startup')
  assert.equal(existsSync(freshArchive), true)

  // Configure retention to 7 days via set-prefs, then run cleanup tick.
  const prefRes = await host.call('set-prefs', { deletedBotRetentionDays: 7 })
  assert.equal(prefRes.ok, true)
  assert.equal(host.rt.state.prefs.deletedBotRetentionDays, 7)

  const tickRes = await host.rt.purgeExpiredDeletedBots(now)
  assert.equal(tickRes.purged, 1)
  assert.equal(host.rt.state.deletedBots.length, 0)
  assert.equal(existsSync(freshArchive), false, '10-day-old entry should be purged under 7-day retention')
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

  // Clicking Undo triggers restore-bot and shows confirmation notice.
  uiState.toast.action.run()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(rpcCalls[1], { endpoint: 'restore-bot', payload: { id: 'analyst' } })
  assert.match(uiState.toast.text, /restored/i)
})
