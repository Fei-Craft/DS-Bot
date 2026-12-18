import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installParts } from '../src/host/parts.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (predicate, { timeoutMs = 2000, stepMs = 5 } = {}) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  return predicate()
}

const userEvent = (seq, text, time = seq * 1000, turn = 1) => ({
  type: 'user/message',
  seq,
  time,
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const botEvent = (seq, text, time = seq * 1000, turn = 1) => ({
  type: 'assistant/message',
  seq,
  time,
  data: { turn, message: { content: [{ type: 'text', text }] } },
})

function makeHost({ home, bots, history, readOnly = false, failPage = false, projections, revisions, leaseState, pageImpl } = {}) {
  const ctx = fakeContext()
  let pageCalls = 0
  let projectionCalls = 0
  let currentReadOnly = readOnly
  let shouldFailPage = failPage
  const deleteHooks = []
  const adoptHooks = []
  const state = {
    bots: { ...bots },
    rooms: {},
    exchangeTurns: {},
    switching: {},
    questions: {},
    views: {},
    mainBotIds: [],
  }
  if (revisions !== undefined) {
    ctx.sessionPersistence = {
      async stat(sessionId) {
        const rev = revisions[sessionId]
        return rev === undefined ? undefined : { revision: rev }
      },
    }
  }
  ctx.sessionController = {
    async page(args) {
      pageCalls += 1
      if (shouldFailPage) throw new Error('transient read error')
      if (pageImpl) return pageImpl(args, pageCalls)
      const events = history[args.address.sessionId] ?? []
      return {
        records: events.map(event => ({ event })),
        hasMore: false,
      }
    },
    ...(projections ? {
      async projections(arg) {
        projectionCalls += 1
        return projections(arg)
      },
    } : {}),
  }
  const rt = {
    ctx,
    config: {},
    home,
    state,
    readOnly: () => (currentReadOnly ? { reason: 'other-host' } : undefined),
    ...(leaseState ? {
      teamWriteLease: () => (leaseState.valid ? { epoch: leaseState.epoch, serial: leaseState.serial, access: 'locked' } : undefined),
      assertTeamWriteLease: (lease, context) => {
        if (!lease || !leaseState.valid || lease.epoch !== leaseState.epoch || lease.serial !== leaseState.serial) {
          throw Object.assign(new Error(`ds-bot lost the state lock (${context})`), { code: 'ELOCKLOST' })
        }
      },
    } : {}),
    setReadOnly: value => { currentReadOnly = value },
    setFailPage: value => { shouldFailPage = value },
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    selfOf: (sessionId) => {
      for (const bot of Object.values(state.bots)) {
        if (bot.sessionId === sessionId || bot.id === sessionId) return bot.id
        if ((bot.segments ?? []).some(seg => seg.sessionId === sessionId)) return bot.id
        if ((bot.tasks ?? []).some(task => task.sessionId === sessionId || (task.segments ?? []).some(seg => seg.sessionId === sessionId))) return bot.id
      }
      return undefined
    },
    isBotSession: id => rt.selfOf(id) !== undefined,
    chatOwners: new Map(Object.values(state.bots).map(bot => [bot.sessionId ?? bot.id, bot.id])),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    teamTools: [],
    onAdopted: (hook) => {
      adoptHooks.push(hook)
      return () => {
        const idx = adoptHooks.indexOf(hook)
        if (idx >= 0) adoptHooks.splice(idx, 1)
      }
    },
    triggerAdopted: () => {
      for (const hook of [...adoptHooks]) hook()
    },
    onBotDelete: (hook) => {
      deleteHooks.push(hook)
      return () => {
        const idx = deleteHooks.indexOf(hook)
        if (idx >= 0) deleteHooks.splice(idx, 1)
      }
    },
    deleteBot: async (botId) => {
      for (const hook of [...deleteHooks]) await hook(botId)
      delete state.bots[botId]
    },
    load: async () => {},
    save: async () => {},
    createSession: async () => 's-fresh',
    applyPermission: async () => {},
    workDirOf: () => home,
    noteFailure() {},
    warn() {},
    notifyLive() {},
    emitSessionEvent(sessionId, event) {
      const session = { id: sessionId }
      for (const fn of ctx.listeners.get('session/event') ?? []) fn(session, event)
    },
  }
  installParts(rt)
  return {
    ctx,
    rt,
    get pageCalls() { return pageCalls },
    get projectionCalls() { return projectionCalls },
    async dispose() {
      await ctx.dispose()
    },
  }
}

test('persisted chat tail avoids cold Session paging and projection reads on restart (#1666)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const history = {
    s1: [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 3 } },
      userEvent(2, 'Hello Alpha', 1001, 3),
      botEvent(3, 'Ready to help', 1500, 3),
    ],
  }

  const first = makeHost({ home, bots, history, projections: () => ({ values: { turnOutline: [{ turn: 3 }] } }) })
  t.after(() => first.dispose())
  first.rt.chatTail('s1')
  const tail1 = await waitFor(() => first.rt.chatTail('s1'))
  assert.deepEqual(tail1, { lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(first.pageCalls, 1)

  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))
  const onDisk = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.deepEqual(onDisk, { session: 's1', lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  await first.dispose()

  // Restart on the same home: chatTail must hydrate from <home>/tail/b1.json with zero Session log reads.
  const second = makeHost({ home, bots, history, projections: () => ({ values: { turnOutline: [{ turn: 3 }] } }) })
  t.after(() => second.dispose())
  second.rt.chatTail('s1')
  const tail2 = await waitFor(() => second.rt.chatTail('s1'))
  assert.deepEqual(tail2, { lastAt: 1500, preview: 'Ready to help', lastBotAt: 1500, latestTurn: 3 })
  assert.equal(second.pageCalls, 0, 'restart must not trigger cold Session paging')
  assert.equal(second.projectionCalls, 0, 'restart must not trigger projection reads on cache hit')
})

test('a confirmed empty chat persists its empty tail while a transient read failure never persists', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-fail-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    bEmpty: { id: 'bEmpty', sessionId: 's-empty', name: 'Empty', segments: [] },
    bFlaky: { id: 'bFlaky', sessionId: 's-flaky', name: 'Flaky', segments: [] },
  }
  const history = {
    's-empty': [],
    's-flaky': [userEvent(1, 'Recovered after retry', 4200, 1)],
  }

  // 1. Transient failure on bFlaky must stay retryable and write nothing to disk.
  const host = makeHost({ home, bots, history, failPage: true })
  t.after(() => host.dispose())
  host.rt.chatTail('s-flaky')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(host.rt.chatTail('s-flaky'), undefined)
  assert.equal(existsSync(join(home, 'chat-tails', 'bFlaky.json')), false, 'transient failure must not write a tail file')

  // Retry succeeds once reads recover, and now persists.
  host.rt.setFailPage(false)
  host.rt.chatTail('s-flaky')
  const recovered = await waitFor(() => host.rt.chatTail('s-flaky'))
  assert.equal(recovered.preview, 'Recovered after retry')
  await waitFor(() => existsSync(join(home, 'chat-tails', 'bFlaky.json')))

  // 2. Confirmed empty chat persists `{ lastAt: 0, preview: '' }` and avoids paging after restart.
  host.rt.chatTail('s-empty')
  const emptyTail = await waitFor(() => host.rt.chatTail('s-empty'))
  assert.deepEqual(emptyTail, { lastAt: 0, preview: '' })
  await waitFor(() => existsSync(join(home, 'chat-tails', 'bEmpty.json')))
  await host.dispose()

  const restarted = makeHost({ home, bots, history })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-empty')
  const emptyAfterRestart = await waitFor(() => restarted.rt.chatTail('s-empty'))
  assert.deepEqual(emptyAfterRestart, { lastAt: 0, preview: '' })
  assert.equal(restarted.pageCalls, 0)
})

test('a background part does not overwrite the saved tail of the Bot own chat, and restart ignores a mismatched session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-part-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    b1: {
      id: 'b1',
      sessionId: 's-current',
      name: 'Alpha',
      segments: [{ sessionId: 's-earlier' }],
      tasks: [{ id: 't1', sessionId: 's-task', segments: [] }],
    },
  }
  const history = {
    's-current': [botEvent(1, 'Current chat reply', 5000, 2)],
    's-earlier': [botEvent(1, 'Old part message', 9000, 9)],
    's-task': [botEvent(1, 'Task thread message', 9500, 4)],
  }

  const host = makeHost({ home, bots, history })
  t.after(() => host.dispose())

  host.rt.chatTail('s-current')
  await waitFor(() => host.rt.chatTail('s-current'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  // Load and emit live events on an earlier part and a task session: neither may touch b1.json.
  host.rt.chatTail('s-earlier')
  host.rt.chatTail('s-task')
  await waitFor(() => host.rt.chatTail('s-earlier') && host.rt.chatTail('s-task'))
  host.rt.emitSessionEvent('s-earlier', botEvent(2, 'Late old part event', 9999, 10))
  host.rt.emitSessionEvent('s-task', botEvent(2, 'Late task event', 9998, 5))
  await new Promise(resolve => setTimeout(resolve, 40))

  const saved = JSON.parse(readFileSync(tailPath, 'utf8'))
  assert.equal(saved.session, 's-current')
  assert.equal(saved.preview, 'Current chat reply')
  await host.dispose()

  // Overwrite disk file with another part's session id: restart must ignore it and fall back to cold read.
  writeFileSync(tailPath, JSON.stringify({ session: 's-earlier', lastAt: 9999, preview: 'Wrong part' }), 'utf8')
  const restarted = makeHost({ home, bots, history })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-current')
  const fresh = await waitFor(() => restarted.rt.chatTail('s-current'))
  assert.equal(fresh.preview, 'Current chat reply')
  assert.equal(restarted.pageCalls, 1)
})

test('live events arriving before chatTail is queried update the persisted tail without losing lastBotAt', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-bg-live-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 1000,
    preview: 'Earlier reply',
    lastBotAt: 1000,
    latestTurn: 2,
  }), 'utf8')

  const host = makeHost({ home, bots, history: { s1: [] } })
  t.after(() => host.dispose())

  // No chatTail() call yet — a background IM/schedule user message arrives on s1.
  host.rt.emitSessionEvent('s1', { type: 'turn/start', seq: 10, time: 2000, data: { turn: 3 } })
  host.rt.emitSessionEvent('s1', userEvent(11, 'New background message', 2100, 3))

  const updated = await waitFor(() => {
    const data = JSON.parse(readFileSync(tailPath, 'utf8'))
    return data.preview === 'New background message' ? data : undefined
  })
  assert.deepEqual(updated, {
    session: 's1',
    lastAt: 2100,
    preview: 'New background message',
    lastBotAt: 1000,
    latestTurn: 3,
  })
  assert.equal(host.pageCalls, 0, 'background live event with valid disk cache must not cold-page')
})

test('read-only host reads persisted tail without paging and never writes to disk', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-ro-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] },
    b2: { id: 'b2', sessionId: 's2', name: 'Beta', segments: [] },
  }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({
    session: 's1',
    lastAt: 3000,
    preview: 'Cached in RO',
    lastBotAt: 3000,
    latestTurn: 4,
  }), 'utf8')

  const ro = makeHost({
    home,
    bots,
    history: { s2: [botEvent(1, 'Cold in RO', 4000, 1)] },
    readOnly: true,
  })
  t.after(() => ro.dispose())

  ro.rt.chatTail('s1')
  const cached = await waitFor(() => ro.rt.chatTail('s1'))
  assert.equal(cached.preview, 'Cached in RO')
  assert.equal(ro.pageCalls, 0)

  ro.rt.chatTail('s2')
  const cold = await waitFor(() => ro.rt.chatTail('s2'))
  assert.equal(cold.preview, 'Cold in RO')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(join(home, 'chat-tails', 'b2.json')), false, 'read-only host must not write tail files')
})

test('deleting a Bot removes its tail and orphan tmp files, blocks late rebuilds, and privacy blocks normal-team Bots', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-delete-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const entry = manifestEntry('chat-tails')
  assert.ok(entry, 'chat-tails directory must be registered in STORAGE_MANIFEST')
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.privacyTier, 'host')
  assert.equal(entry.privacyClass, 'home-generic')
  assert.equal(entry.bareKnownHostDir, true)
  assert.equal(entry.rebuildable, true)

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const host = makeHost({ home, bots, history: { s1: [botEvent(1, 'Secret message', 1200, 1)] } })
  t.after(() => host.dispose())

  const tailPath = join(home, 'chat-tails', 'b1.json')
  host.rt.chatTail('s1')
  await waitFor(() => host.rt.chatTail('s1'))
  await waitFor(() => existsSync(tailPath))
  const orphanTmp = `${tailPath}.99999.deadbeef.tmp`
  writeFileSync(orphanTmp, '{}', 'utf8')

  // Trigger deleteBot and confirm both tail file and orphan .tmp files are removed.
  const botsCopy = host.rt.state.bots.b1
  await host.rt.deleteBot('b1')
  assert.equal(existsSync(tailPath), false, 'deleting a Bot must remove its plaintext tail preview file')
  assert.equal(existsSync(orphanTmp), false, 'deleting a Bot must sweep orphan tmp files')

  // Even if state.bots still temporarily held b1 during roster teardown, late events cannot recreate b1.json.
  host.rt.state.bots.b1 = botsCopy
  host.rt.emitSessionEvent('s1', botEvent(2, 'Late teardown message', 2500, 2))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(tailPath), false, 'late events during/after Bot deletion must never recreate tail file')
})

test('write lease loss blocks tail commit and deletion, and revision mismatch or adopt invalidates stale cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-lease-rev-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-1' }
  const leaseState = { valid: true, epoch: 1, serial: 1 }
  const history = { s1: [botEvent(1, 'Version 1', 1000, 1)] }

  const host1 = makeHost({ home, bots, history, revisions, leaseState })
  t.after(() => host1.dispose())
  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-1')

  // Invalidate lease before a new live event: write must be fenced and leave disk untouched.
  leaseState.valid = false
  host1.rt.emitSessionEvent('s1', botEvent(2, 'Should not commit', 2000, 2))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).preview, 'Version 1')
  await host1.dispose()

  // Restart with unchanged revision: zero cold paging.
  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-1' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Version 1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)

  // Simulate external takeover / adopt after another host wrote a newer revision to disk & session log.
  history.s1 = [botEvent(1, 'Version 1', 1000, 1), botEvent(2, 'Version 2 from other host', 3000, 2)]
  const host3 = makeHost({ home, bots, history, revisions: { s1: 'rev-2' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => host3.dispose())
  // Initial hydrate serves cached preview immediately, then stat revision mismatch triggers refresh.
  assert.equal(host3.rt.chatTail('s1')?.preview, 'Version 1')
  const refreshed = await waitFor(() => (host3.rt.chatTail('s1')?.preview === 'Version 2 from other host' ? host3.rt.chatTail('s1') : undefined))
  assert.equal(refreshed.lastAt, 3000)
  assert.equal(host3.pageCalls, 1)

  // Revision drift to an EARLIER truncated log must replace the stale higher timestamp/turn, not keep it.
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 9000, preview: 'Removed message', lastBotAt: 9000, latestTurn: 12, revision: 'rev-old' }), 'utf8')
  history.s1 = [botEvent(1, 'Truncated earlier message', 1500, 2)]
  const hostTrunc = makeHost({ home, bots, history, revisions: { s1: 'rev-trunc' }, leaseState: { valid: true, epoch: 1, serial: 1 } })
  t.after(() => hostTrunc.dispose())
  assert.equal(hostTrunc.rt.chatTail('s1')?.preview, 'Removed message')
  const replaced = await waitFor(() => (hostTrunc.rt.chatTail('s1')?.preview === 'Truncated earlier message' ? hostTrunc.rt.chatTail('s1') : undefined))
  assert.deepEqual(replaced, { lastAt: 1500, preview: 'Truncated earlier message', lastBotAt: 1500, latestTurn: 2 })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-trunc')
  assert.deepEqual(JSON.parse(readFileSync(tailPath, 'utf8')), {
    session: 's1',
    lastAt: 1500,
    preview: 'Truncated earlier message',
    lastBotAt: 1500,
    latestTurn: 2,
    revision: 'rev-trunc',
  })

  // onAdopted clears in-memory cache so a read-only window taking over re-hydrates fresh disk data.
  writeFileSync(tailPath, JSON.stringify({ session: 's1', lastAt: 4000, preview: 'Version 3 on disk', revision: 'rev-2' }), 'utf8')
  host3.rt.triggerAdopted()
  assert.equal(host3.rt.chatTail('s1')?.preview, 'Version 3 on disk')
})

test('10-page scan cap with remaining history does not self-retrigger retries and partial failed reads do not persist incomplete cache', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-incomplete-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    bCap: { id: 'bCap', sessionId: 's-cap', name: 'CapBot', segments: [] },
    bRace: { id: 'bRace', sessionId: 's-race', name: 'RaceBot', segments: [] },
  }
  let capPageCalls = 0
  const host = makeHost({
    home,
    bots,
    history: {},
    pageImpl: async ({ address }) => {
      if (address.sessionId === 's-cap') {
        capPageCalls += 1
        return {
          records: [{ event: { type: 'turn/start', seq: 100 - capPageCalls, time: 100, data: { turn: 5 } } }],
          hasMore: true,
        }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
      throw new Error('page read failed mid-flight')
    },
  })
  t.after(() => host.dispose())

  // 1. 10 pages all non-previewable with hasMore=true must NOT persist `{ lastAt: 0, preview: '' }`
  //    AND subsequent chatTail calls (e.g. triggered by notifyLive) must NOT self-retrigger another 10-page scan.
  host.rt.chatTail('s-cap')
  await waitFor(() => host.rt.chatTail('s-cap'))
  assert.equal(capPageCalls, 10)
  host.rt.chatTail('s-cap')
  host.rt.chatTail('s-cap')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(capPageCalls, 10, 'capped 10-page scan must not self-retrigger additional scans on chatTail()')
  assert.equal(existsSync(join(home, 'chat-tails', 'bCap.json')), false, 'exhausting 10 pages with hasMore must not persist empty cache')

  // 2. Cold read fails while a concurrent live user event arrives: keep live preview in memory,
  //    but mark incomplete so subsequent user events do not write a partial tail missing historical lastBotAt.
  host.rt.chatTail('s-race')
  host.rt.emitSessionEvent('s-race', userEvent(20, 'Live during failed read', 5000, 3))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(host.rt.chatTail('s-race')?.preview, 'Live during failed read')
  host.rt.emitSessionEvent('s-race', userEvent(21, 'Second live message', 6000, 4))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(existsSync(join(home, 'chat-tails', 'bRace.json')), false, 'incomplete tail must not persist without completed history read')
})

test('recoverMissingSession migrates preview without stale latestTurn onto the replacement part', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-switch-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const host = makeHost({
    home,
    bots,
    history: {
      s1: [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 9 } },
        botEvent(2, 'Carry this preview', 5000, 9),
      ],
    },
  })
  t.after(() => host.dispose())

  host.rt.chatTail('s1')
  await waitFor(() => host.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  host.rt.resolveAgent = async () => { throw Object.assign(new Error('Session not found'), { code: 'session/not-found' }) }
  host.rt.desiredModel = async () => undefined
  host.rt.resolveModel = async () => undefined
  host.rt.defaultModel = async () => undefined
  host.rt.sessionModelScope = async () => undefined
  host.rt.applyModel = async () => {}
  const result = await host.rt.recoverMissingSession('b1', 's1')
  assert.equal(result.recovered, true)
  assert.equal(result.sessionId, 's-fresh')
  const migrated = await waitFor(() => {
    const data = JSON.parse(readFileSync(tailPath, 'utf8'))
    return data.session === 's-fresh' ? data : undefined
  })
  assert.deepEqual(migrated, {
    session: 's-fresh',
    lastAt: 5000,
    preview: 'Carry this preview',
    lastBotAt: 5000,
    carried: true,
  })
  await host.dispose()

  // Restart on the migrated fresh part even after metadata writes bumped revision:
  // carried preview must stay intact rather than being wiped to empty.
  const restarted = makeHost({
    home,
    bots: { b1: { id: 'b1', sessionId: 's-fresh', name: 'Alpha', segments: [] } },
    history: { 's-fresh': [] },
    revisions: { 's-fresh': 'rev-after-handoff-meta' },
  })
  t.after(() => restarted.dispose())
  restarted.rt.chatTail('s-fresh')
  const afterRestart = await waitFor(() => restarted.rt.chatTail('s-fresh'))
  assert.deepEqual(afterRestart, {
    lastAt: 5000,
    preview: 'Carry this preview',
    lastBotAt: 5000,
    carried: true,
  })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-after-handoff-meta')
  assert.equal(restarted.rt.chatTail('s-fresh')?.preview, 'Carry this preview')
})

test('turn/end refreshes persisted revision after session flush so restart stays zero-page', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-turnend-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-msg' }
  const history = { s1: [botEvent(1, 'Initial', 1000, 1)] }
  const host1 = makeHost({ home, bots, history, revisions })
  t.after(() => host1.dispose())

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  // Simulate assistant/message persisted before turn/end advances the log revision on ctx.sessions.flush(session).
  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) revisions.s1 = 'rev-turn-end'
      return true
    },
  }
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, botEvent(2, 'Reply before turn/end', 2000, 2))
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'Reply before turn/end')
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-msg')

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) {
    fn(session, { type: 'turn/end', seq: 3, time: 2010, data: { turn: 2 } })
  }
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).revision === 'rev-turn-end')
  await host1.dispose()

  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-turn-end' } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'Reply before turn/end')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})

test('concurrent live user message during replaceStale refresh does not inherit rolled-back lastBotAt or latestTurn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-stale-race-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  const tailPath = join(home, 'chat-tails', 'b1.json')
  writeFileSync(tailPath, JSON.stringify({
    session: 's1',
    lastAt: 9000,
    preview: 'Rolled-back reply',
    lastBotAt: 9000,
    latestTurn: 12,
    revision: 'rev-old',
  }), 'utf8')

  let releasePage
  const host = makeHost({
    home,
    bots,
    history: {},
    revisions: { s1: 'rev-trunc' },
    pageImpl: async () => {
      await new Promise(resolve => { releasePage = resolve })
      return {
        records: [{ event: botEvent(1, 'Surviving earlier reply', 1500, 2) }],
        hasMore: false,
      }
    },
  })
  t.after(() => host.dispose())

  // Hydrate triggers async replaceStale refresh because rev-trunc !== rev-old.
  assert.equal(host.rt.chatTail('s1')?.preview, 'Rolled-back reply')
  await waitFor(() => releasePage !== undefined)

  // Live user message arrives while replaceStale page read is in flight.
  host.rt.emitSessionEvent('s1', userEvent(2, 'Fresh user prompt', 3000, 3))
  releasePage()

  const settled = await waitFor(() => (host.rt.chatTail('s1')?.latestTurn === 3 ? host.rt.chatTail('s1') : undefined))
  assert.deepEqual(settled, {
    lastAt: 3000,
    preview: 'Fresh user prompt',
    lastBotAt: 1500,
    latestTurn: 3,
  })
  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).latestTurn === 3)
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).lastBotAt, 1500)
})

test('files-only [PASS] turn with deliverables/presented reconciles filename preview on turn/end and survives restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-presented-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = { b1: { id: 'b1', sessionId: 's1', name: 'Alpha', segments: [] } }
  const revisions = { s1: 'rev-1' }
  const history = {
    s1: [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      userEvent(2, 'Send me the PDF', 1001, 1),
    ],
  }
  const host1 = makeHost({ home, bots, history, revisions })
  t.after(() => host1.dispose())

  host1.rt.chatTail('s1')
  await waitFor(() => host1.rt.chatTail('s1'))
  const tailPath = join(home, 'chat-tails', 'b1.json')
  await waitFor(() => existsSync(tailPath))

  const presentedEvent = {
    type: 'deliverables/presented',
    seq: 3,
    time: 2000,
    data: { turn: 1, files: [{ path: '/tmp/report.pdf' }] },
  }
  const passReply = botEvent(4, '[PASS]', 2005, 1)
  const turnEnd = { type: 'turn/end', seq: 5, time: 2010, data: { turn: 1 } }
  const session = { id: 's1' }
  host1.ctx.sessions = {
    async flush(target) {
      if (target === session) {
        history.s1 = [...history.s1, presentedEvent, passReply, turnEnd]
        revisions.s1 = 'rev-2'
      }
      return true
    },
  }

  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, presentedEvent)
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, passReply)
  for (const fn of host1.ctx.listeners.get('session/event') ?? []) fn(session, turnEnd)

  await waitFor(() => JSON.parse(readFileSync(tailPath, 'utf8')).preview === 'report.pdf')
  assert.equal(JSON.parse(readFileSync(tailPath, 'utf8')).revision, 'rev-2')
  await host1.dispose()

  const host2 = makeHost({ home, bots, history, revisions: { s1: 'rev-2' } })
  t.after(() => host2.dispose())
  assert.equal(host2.rt.chatTail('s1')?.preview, 'report.pdf')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host2.pageCalls, 0)
})

test('safeTailFile ignores Windows-invalid and reserved Bot IDs without throwing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-tail-invalid-id-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const bots = {
    'CON': { id: 'CON', sessionId: 's-con', name: 'Con', segments: [] },
    'bad:id': { id: 'bad:id', sessionId: 's-bad', name: 'Bad', segments: [] },
  }
  const history = {
    's-con': [botEvent(1, 'Reserved device name', 1000, 1)],
    's-bad': [botEvent(1, 'Colon id', 2000, 1)],
  }
  const host = makeHost({ home, bots, history })
  t.after(() => host.dispose())

  host.rt.chatTail('s-con')
  host.rt.chatTail('s-bad')
  await waitFor(() => host.rt.chatTail('s-con') && host.rt.chatTail('s-bad'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(existsSync(join(home, 'chat-tails')), false)
})
