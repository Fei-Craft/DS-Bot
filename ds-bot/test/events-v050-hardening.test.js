// v0.5.0 Events Engine hardening regression suite (Fix-3):
//   P0-4  : Cold-start automatic recoverPendingDeliveries without manual recoverPending()
//   P1-12 : Watchdog & work watch ignore idle foreground work (fg:<botId>)
//   P1-13 : activeSessionCausal / activeBotCausal cleanup on turn/end, non-running status,
//           part rollover, session release / dispose, entity delete, and lease change
//   P1-14 : writeJsonAtomic uses replaceFileSync + lease check + syncDirSync;
//           failed disk writes never diverge in-memory watches / pendingDeliveries
//   P1-15 : deliverNow isolates deliverToTarget so post-delivery bookkeeping failures
//           never enqueue into DLQ or double-deliver on recovery
//   P1-16 : probeGithub pr_state overflow loop re-throws rateLimited/authFailed,
//           uses per-PR ETags, caps detail calls, and uses state=closed batch O(1)
//   P1-17 : replayDeadLetter preserves explicit config.match for push watches (live & deleted)
//   P2-03 : internal.js clears activeSessions on error/aborted/stopped/disposed/released,
//           prunes dead entities in pollWatchdogInner, and clears all maps in dispose()
//   P2-04 : handleTargetRemoved('bot', id) disables createdBy===id watches and purges contextQueue
//   P2-05 : probeFolder caps folderSnapshot on walk.truncated keeping current + newest unseen
//   P2-06 : probeHttp redacts URL query params / userinfo in events and errors
//   P2-07 : LRU touch on cache hits for seenMailUids, seenRssIds, and seenIssueIds
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import * as eventsMod from '../src/host/events/index.js'
import { redactUrlForBot, writeJsonAtomic } from '../src/host/events/router.js'
import * as ledgerMod from '../src/host/ledger.js'
import * as storeMod from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

function startHttpServer(t, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const baseUrl = `http://127.0.0.1:${addr.port}`
      t.after(() => new Promise(done => server.close(() => done())))
      resolve({ server, port: addr.port, baseUrl })
    })
    server.on('error', reject)
  })
}

function makeBaseTeam(workRoot) {
  const b1Dir = join(workRoot, 'ws-b1')
  const b2Dir = join(workRoot, 'ws-b2')
  mkdirSync(b1Dir, { recursive: true })
  mkdirSync(b2Dir, { recursive: true })
  return {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', workDir: b1Dir, instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Builder', role: 'Dev', sessionId: 'b2', workDir: b2Dir, instructions: '', createdAt: 2 },
      b3: { id: 'b3', name: 'Helper', role: 'Ops', sessionId: 'b3', instructions: '', createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Core Team',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'everyone',
        sessions: { b1: 'g_b1', b2: 'g_b2' },
        log: [],
        seq: 0,
        createdAt: 5,
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
    _dirs: { b1Dir, b2Dir },
  }
}

function createHost(t, { home, workRoot, seed, eventsConfig = {}, readOnly = false } = {}) {
  const ownsHome = !home
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-ev-v050-'))
  const wRoot = workRoot ?? mkdtempSync(join(tmpdir(), 'dsb-ev-v050-ws-'))
  const team = seed ?? makeBaseTeam(wRoot)
  if (ownsHome) {
    const clean = { ...team }
    delete clean._dirs
    writeFileSync(join(dir, 'state.json'), JSON.stringify(clean))
  }

  const ctx = fakeContext()
  const followups = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, snapshotEvents: () => [] },
        followup(msg, opts) {
          followups.push({ sessionId: id, msg, opts })
        },
        steer(msg, opts) {
          followups.push({ sessionId: id, msg, opts, steer: true })
        },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }

  let botRoute
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    if (opts.path === '/api/bot') botRoute = opts
    return origRegister(opts)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async (sid) => ({ agent: agentOf(sid) }),
      selectModel: async () => {},
      page: async () => ({ events: [], hasMore: false }),
    },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : origGet(name))

  const rt = createRuntime(ctx, {
    home: dir,
    memoryReview: false,
    events: { disableTimers: true, ...eventsConfig },
  })
  if (readOnly) {
    rt.readOnly = () => 'Locked by another host'
    rt.teamWriteLease = () => null
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await rt.ledger?.flush?.()
    await ctx.dispose()
    if (ownsHome) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      if (!workRoot) rmSync(wRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  t.after(dispose)

  const call = async (endpoint, payload = {}) => {
    const res = await botRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const runPreStep = async (sessionId, baseMessages = []) => {
    const listeners = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx >= listeners.length) return { kind: 'proceed', messages: [...baseMessages] }
      const fn = listeners[idx++]
      return await fn({ agent: { id: sessionId, session: { id: sessionId } }, signal: { aborted: false } }, next)
    }
    return await next()
  }

  return { rt, ctx, home: dir, workRoot: wRoot, dirs: team._dirs, followups, call, runPreStep, dispose }
}

// =============================================================================
// P0-4: Cold-start auto-recovery WITHOUT manually calling rt.events.recoverPending()
// =============================================================================
test('P0-4: cold-start rt.load() automatically recovers pending deliveries, orphan events, and claimed one-shot watches without manual recoverPending()', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-p0-4-cold-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-p0-4-cold-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Host 1: create a persistent watch + a one-shot watch, simulate crashes before delivery commits.
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  const origResolve1 = h1.ctx.sessionController.resolveAgent
  let crashOnOneShot = false
  h1.ctx.sessionController.resolveAgent = async (sid) => {
    if (crashOnOneShot && sid === 'b2') {
      const err = new Error('Simulated crash after one-shot claim')
      err.code = 'ELOCKLOST'
      throw err
    }
    return await origResolve1(sid)
  }
  await h1.rt.load()

  const persistentWatch = (await h1.call('events-watch-save', {
    watch: {
      name: 'Cold-start persistent watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'cold-orphan' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const oneShotWatch = (await h1.call('events-watch-save', {
    watch: {
      name: 'Cold-start one-shot watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'cold-once' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Orphan event appended to ledger before routing/pending write
  await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'cold-orphan', name: 'ColdOrphan' },
    trust: 'external_untrusted',
    eventType: 'job.done',
    summary: 'Orphan survived cold boot',
    dedupeKey: 'p0-4-orphan-1',
  })

  // 2) Claimed one-shot watch + durable immediate pending entry
  crashOnOneShot = true
  await h1.rt.events.acceptEvent({
    source: { kind: 'api', id: 'cold-once', name: 'ColdOnce' },
    eventType: 'release.shipped',
    summary: 'One-shot survived cold boot',
    dedupeKey: 'p0-4-once-1',
  })
  assert.equal(h1.followups.length, 0)
  assert.equal(h1.rt.events.router.getWatch(oneShotWatch.id).status, 'claimed')
  assert.equal(h1.rt.events.router.listPendingDeliveries().length, 1)
  await h1.dispose()

  // Host 2: genuine cold start WITHOUT calling `h2.rt.events.recoverPending()`.
  const h2 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h2.rt.load()
  assert.equal(h2.rt.hasLoaded(), true)

  // Wait only for automatic recovery triggered by cold-start load (never invoking recoverPending).
  const deadline = Date.now() + 3_000
  while ((h2.followups.length < 2 || h2.rt.events.router.listPendingDeliveries().length > 0) && Date.now() < deadline) {
    await delay(15)
  }
  await h2.rt.events.waitForRecovery()

  const b1Msgs = h2.followups.filter(f => f.sessionId === 'b1').map(f => f.msg.content[0].text)
  const b2Msgs = h2.followups.filter(f => f.sessionId === 'b2').map(f => f.msg.content[0].text)
  assert.equal(b1Msgs.length, 1, 'cold start must auto-recover orphan ledger event to b1')
  assert.match(b1Msgs[0], /Orphan survived cold boot/)
  assert.equal(b2Msgs.length, 1, 'cold start must auto-recover claimed one-shot pending event to b2')
  assert.match(b2Msgs[0], /One-shot survived cold boot/)
  assert.equal(h2.rt.events.router.listPendingDeliveries().length, 0, 'all pending entries must be drained automatically')
  assert.equal(h2.rt.events.router.getWatch(oneShotWatch.id).status, 'completed', 'claimed one-shot watch must auto-complete')
  assert.ok(persistentWatch.id)

  // Calling syncLease() again for the same generation must NOT re-trigger recovery.
  let extraRecoveries = 0
  const origRecover = h2.rt.events.router.recoverPendingDeliveries
  h2.rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraRecoveries += 1
    return await origRecover(...args)
  }
  h2.rt.events.syncLease()
  await h2.rt.events.waitForRecovery()
  assert.equal(extraRecoveries, 0, 'recovery must run strictly once per lease generation')
})

test('P0-4: store.baseLoad() firing onAdopted BEFORE storeReady=true still auto-runs recoverPendingDeliveries once, and retries cleanly after failure', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-p0-4-base-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-p0-4-base-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed durable watch + orphan ledger event using full host, then dispose cleanly.
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  await h1.call('events-watch-save', {
    watch: {
      name: 'BaseLoad recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'base-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'base-rec', name: 'BaseRec' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Recovered after storeReady flip',
    dedupeKey: 'p0-4-base-1',
  })
  await h1.dispose()

  // Boot a minimal runtime (store + ledger + events ONLY, so rt.load() has NOT run yet during install).
  const bootMinimalColdHost = () => {
    const ctx = fakeContext()
    const delivered = []
    const rt = {
      ctx,
      home: sharedHome,
      statePath: join(sharedHome, 'state.json'),
      config: { home: sharedHome, events: { disableTimers: true } },
      teamTools: [],
      warn: () => {},
      autoRoomName: () => 'Group',
      retitleRoom: async () => {},
      deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    }
    storeMod.install(rt)
    ledgerMod.install(rt)
    eventsMod.install(rt)
    t.after(async () => {
      await rt.ledger?.flush?.()
      await ctx.dispose()
    })
    return { rt, ctx, delivered }
  }

  // Case 1: Normal cold start where onAdopted fires BEFORE storeReady=true -> runs recovery ONCE automatically!
  const c1 = bootMinimalColdHost()
  assert.equal(c1.rt.hasLoaded(), false, 'store must start unloaded before rt.load()')
  let hasLoadedDuringAdopted = null
  c1.rt.onAdopted(() => { hasLoadedDuringAdopted = c1.rt.hasLoaded() })

  let normalAttempts = 0
  const origRecover1 = c1.rt.events.router.recoverPendingDeliveries
  c1.rt.events.router.recoverPendingDeliveries = async (...args) => {
    normalAttempts += 1
    return await origRecover1(...args)
  }

  await c1.rt.load()
  assert.equal(hasLoadedDuringAdopted, false, 'real store.baseLoad() fires onAdopted while hasLoaded() is still false')
  assert.equal(c1.rt.hasLoaded(), true)
  await c1.rt.events.waitForRecovery()
  assert.equal(normalAttempts, 1, 'cold-start load must automatically run recovery strictly once for the lease generation')
  assert.equal(c1.delivered.length, 1, 'orphan event must be delivered without manually calling recoverPending()')
  assert.match(c1.delivered[0].text, /Recovered after storeReady flip/)

  // Further syncLease() calls for the same generation must NOT re-run recovery.
  c1.rt.events.syncLease()
  await c1.rt.events.waitForRecovery()
  assert.equal(normalAttempts, 1, 'recovery must not repeat once generation succeeded')
  await c1.rt.ledger?.flush?.()
  await c1.ctx.dispose()

  // Case 2: If recovery fails transiently during cold start, recoveredGeneration resets so subsequent sync retries cleanly!
  const c2Seed = createHost(t, { home: sharedHome, workRoot, seed: team })
  await c2Seed.rt.load()
  await c2Seed.rt.events.waitForRecovery()
  await c2Seed.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'base-rec', name: 'BaseRec' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Recovered after transient failure retry',
    dedupeKey: 'p0-4-base-retry-2',
  })
  await c2Seed.dispose()

  const c2 = bootMinimalColdHost()
  let failRecovery = true
  let retryAttempts = 0
  const origRecover2 = c2.rt.events.router.recoverPendingDeliveries
  c2.rt.events.router.recoverPendingDeliveries = async (...args) => {
    retryAttempts += 1
    if (failRecovery) throw new Error('Transient disk glitch during recovery')
    return await origRecover2(...args)
  }

  await c2.rt.load()
  await c2.rt.events.waitForRecovery()
  assert.ok(retryAttempts >= 1, 'cold-start load must attempt recovery')
  assert.equal(c2.delivered.length, 0)

  // Clear transient failure -> syncLease() retries on same generation and delivers cleanly!
  const attemptsBeforeRetry = retryAttempts
  failRecovery = false
  c2.rt.events.syncLease()
  await c2.rt.events.waitForRecovery()
  assert.equal(retryAttempts, attemptsBeforeRetry + 1)
  assert.equal(c2.delivered.length, 1)
  assert.match(c2.delivered[0].text, /Recovered after transient failure retry/)

  // Subsequent syncLease() must not re-run once succeeded.
  c2.rt.events.syncLease()
  await c2.rt.events.waitForRecovery()
  assert.equal(retryAttempts, attemptsBeforeRetry + 1)
})

// =============================================================================
// P1-12: Watchdog & work watch ignore idle foreground work (`fg:<botId>`)
// =============================================================================
test('P1-12: Watchdog and work watch skip idle foreground work (fg:<botId>) while still detecting stalled running works', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const t0 = 1_700_000_000_000
  // Idle foreground works for b1 and b2 (mirrors real coordDb state when Bots are idle).
  h.rt.coordDb.createWork({
    workId: 'fg:b1',
    botId: 'b1',
    sessionId: 'b1',
    kind: 'foreground',
    status: 'idle',
    title: 'Chief foreground',
    createdAt: t0,
    updatedAt: t0,
  })
  h.rt.coordDb.createWork({
    workId: 'fg:b2',
    botId: 'b2',
    sessionId: 'b2',
    kind: 'foreground',
    status: 'idle',
    title: 'Builder foreground',
    createdAt: t0,
    updatedAt: t0,
  })
  // One genuinely stalled active task work on b1.
  const activeTask = h.rt.coordDb.createWork({
    workId: 'work_active_1',
    workRef: 'W55',
    botId: 'b1',
    sessionId: 'b1',
    kind: 'task',
    status: 'running',
    title: 'Active task',
    createdAt: t0,
    updatedAt: t0,
  }).work

  // Self-targeting watchdog on b2 (would infinitely self-wake if idle fg:b2 were treated as active).
  const wdB2 = (await h.call('events-watch-save', {
    watch: {
      name: 'Watchdog b2',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { botId: 'b2', staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Team-wide watchdog targeting b1.
  const wdAll = (await h.call('events-watch-save', {
    watch: {
      name: 'Watchdog all',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Direct work watch with `stale` on idle fg:b2.
  const workWatchFg = (await h.call('events-watch-save', {
    watch: {
      name: 'Work watch fg:b2',
      kind: 'work',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { workId: 'fg:b2', events: ['stale', 'completed'], staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const later = Math.max(t0, activeTask.updatedAt ?? t0) + 600_000
  const rB2 = await h.rt.events.internal.pollWatch(wdB2.id, { nowMs: later })
  assert.equal(rB2.emitted, 0, 'idle foreground work fg:b2 must NEVER fire watchdog.stalled')

  const rFgWork = await h.rt.events.internal.pollWatch(workWatchFg.id, { nowMs: later })
  assert.equal(rFgWork.emitted, 0, 'idle foreground work must NEVER fire work.stale')

  const rAll = await h.rt.events.internal.pollWatch(wdAll.id, { nowMs: later })
  assert.equal(rAll.emitted, 1, 'team-wide watchdog must alert ONLY for the active task work, not idle fg works')
  assert.match(h.followups.at(-1).msg.content[0].text, /#W55/)
  assert.doesNotMatch(h.followups.at(-1).msg.content[0].text, /fg:/)

  // A genuinely stalled delegated task sitting in `idle` MUST alert once (and NOT spam on repeat poll).
  const idleTask = h.rt.coordDb.createWork({
    workId: 'work_idle_task_1',
    workRef: 'W56',
    botId: 'b3',
    sessionId: 'b3',
    kind: 'task',
    status: 'idle',
    title: 'Forgotten delegated task',
    createdAt: t0,
    updatedAt: t0,
  }).work
  const workWatchTask = (await h.call('events-watch-save', {
    watch: {
      name: 'Work watch W56',
      kind: 'work',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { workRef: 'W56', events: ['stale'], staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const taskLater = Math.max(t0, idleTask.updatedAt ?? t0) + 600_000
  assert.equal((await h.rt.events.internal.pollWatch(workWatchTask.id, { nowMs: taskLater })).emitted, 1, 'idle delegated task must still emit work.stale once')
  assert.equal((await h.rt.events.internal.pollWatch(workWatchTask.id, { nowMs: taskLater + 60_000 })).emitted, 0, 'idle delegated task must not spam duplicate work.stale without progress')
})

// =============================================================================
// P1-13 & P2-03: Causal chain cleanup & internal session/entity lifecycle cleanup
// =============================================================================
test('P1-13: activeSessionCausal and activeBotCausal clear on turn/end, non-running agent/status, part rollover, session release, entity delete, and lease changes', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const seedChain = async (sessionId, watchId = 'w_seed', botId = 'b1') => {
    await h.runPreStep(sessionId, [{
      role: 'user',
      content: [{ type: 'text', text: '[Internal Event] wake' }],
      source: {
        kind: 'bot',
        role: 'event',
        watchId,
        causalChain: { hopCount: 1, watchIds: [watchId], botIds: [botId, 'b2'], roomIds: [] },
      },
    }])
    assert.ok(h.rt.events.getActiveCausalChain({ sessionId, botId: 'b2' }), `chain must be seeded on ${sessionId}`)
  }

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // 1) turn/end keeps causal chain readable synchronously for sibling session/event listeners,
  //    then clears activeSessionCausal & activeBotCausal on the next microtask
  await seedChain('b2', 'w_turn_end')
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), 'turn/end must keep causal chain readable for synchronous sibling listeners')
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'turn/end must clear causal chain after microtask')

  // 2) non-running agent/status (idle, error, aborted, stopped) clears causal chain
  for (const status of ['idle', 'error', 'aborted', 'stopped']) {
    await seedChain('b2', `w_status_${status}`)
    h.ctx.emit('agent/status', { agent: { id: 'b2' }, status })
    assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, `agent/status=${status} must clear causal chain`)
  }

  // 3) part rollover clears previous session causal chain
  await seedChain('b2', 'w_part_rollover')
  h.rt.state.bots.b2.sessionId = 'b2-part2'
  await h.rt.save()
  const rollDeadline = Date.now() + 2_000
  while (h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }) !== null && Date.now() < rollDeadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'part rollover must clear prior session causal chain')
  // Restore sessionId for subsequent assertions
  h.rt.state.bots.b2.sessionId = 'b2'
  await h.rt.save()

  // 4) rt.releaseSession (onSessionReleased) & agent/disposed clear causal chain
  await seedChain('b2', 'w_released')
  h.rt.releaseSession('b2', { reason: 'idle-unload', force: true })
  await h.rt.awaitSessionRelease?.('b2')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'onSessionReleased must clear causal chain')

  await seedChain('b2', 'w_disposed')
  h.ctx.emit('agent/disposed', { agent: { id: 'b2' } })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/disposed must clear causal chain')

  // 5) lease takeover & lease loss clear causal chain
  await seedChain('b2', 'w_takeover')
  h.rt.events.syncLease({ forceReload: true })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'lease takeover must clear causal chain')

  await seedChain('b2', 'w_lost')
  const origRo = h.rt.readOnly
  const origLease = h.rt.teamWriteLease
  h.rt.readOnly = () => 'Lost lock'
  h.rt.teamWriteLease = () => null
  h.rt.events.syncLease()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'lease loss must clear causal chain')
  h.rt.readOnly = origRo
  h.rt.teamWriteLease = origLease
  h.rt.events.syncLease()

  // 6) entity deletion clears causal chain (room delete & bot delete)
  await seedChain('g_b2', 'w_room_del')
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2' }))
  await h.rt.deleteRoom('r1')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2' }), null, 'room deletion must clear group session causal chain')

  await seedChain('b2', 'w_bot_del')
  await h.rt.deleteBot('b2')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'bot deletion must clear bot causal chain')
})

test('P2-03: internal watchdog clears activeSessions on error/aborted/stopped/disposed/released and prunes dead entities', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'All bots watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = 1_700_000_000_000
  for (const status of ['error', 'aborted', 'stopped']) {
    h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
    h.ctx.emit('agent/status', { agent: { id: 'b2' }, status })
    const res = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
    assert.equal(res.emitted, 0, `status=${status} must clear activeSessions so watchdog does not falsely alert`)
  }

  // agent/disposed clears activeSessions
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.ctx.emit('agent/disposed', { agent: { id: 'b2' } })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'agent/disposed must clear activeSessions')

  // onSessionReleased clears activeSessions
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.rt.releaseSession('b2', { reason: 'idle-unload', force: true })
  await h.rt.awaitSessionRelease?.('b2')
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'onSessionReleased must clear activeSessions')

  // Dead entity deleted directly from state without callback is pruned during pollWatchdogInner
  h.rt.events.internal.onSessionEvent({ session: { id: 'b3' }, event: { type: 'turn/start' }, nowMs: t0 })
  delete h.rt.state.bots.b3
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'pollWatchdogInner must prune deleted bot sessions')
})

// =============================================================================
// P1-14: writeJsonAtomic lease check + transactional rollback for watches/pending
// =============================================================================
test('P1-14: writeJsonAtomic enforces lease inside replaceFileSync check and failed writes never diverge in-memory watches or pendingDeliveries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const created = (await h.call('events-watch-save', {
    watch: {
      name: 'Tx watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'tx-w' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const diskBefore = readFileSync(watchesPath, 'utf8')

  // Break watches.json with a directory so replaceFileSync fails with real OS EISDIR.
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  // 1) saveWatch (create & update), toggleWatch, pauseWatch, completeWatch, recordWatchCheck, recordWatchHit, deleteWatch
  assert.throws(() => h.rt.events.router.saveWatch({
    name: 'Should not linger in memory',
    kind: 'push',
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'ghost' } },
  }, { isUser: true }))
  assert.equal(h.rt.events.router.listWatches().length, 1, 'failed create must NOT insert watch into memory')

  assert.throws(() => h.rt.events.router.toggleWatch(created.id, false, { isUser: true }))
  assert.equal(h.rt.events.router.getWatch(created.id).enabled, true, 'failed toggleWatch must NOT mutate in-memory enabled')
  assert.equal(h.rt.events.router.getWatch(created.id).version, created.version, 'failed toggleWatch must NOT bump in-memory version')

  assert.throws(() => h.rt.events.router.pauseWatch(created.id, 'manual'))
  assert.equal(h.rt.events.router.getWatch(created.id).status, 'active', 'failed pauseWatch must NOT mutate in-memory status')

  assert.throws(() => h.rt.events.router.recordWatchHit(created.id))
  assert.equal(h.rt.events.router.getWatch(created.id).hitCount, 0, 'failed recordWatchHit must NOT increment in-memory hitCount')

  assert.throws(() => h.rt.events.router.recordWatchCheck(created.id, { nowMs: 12345 }))
  assert.equal(h.rt.events.router.getWatch(created.id).lastCheckedAt, null, 'failed recordWatchCheck must NOT mutate in-memory lastCheckedAt')

  assert.throws(() => h.rt.events.router.deleteWatch(created.id, { isUser: true }))
  assert.ok(h.rt.events.router.getWatch(created.id), 'failed deleteWatch must NOT remove watch from memory')

  // Restore watches.json and confirm disk & memory are still consistent
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, diskBefore)

  // 2) Break pending-deliveries.json with a directory -> failed staging must NOT pollute in-memory pendingDeliveries
  rmSync(pendingPath, { recursive: true, force: true })
  mkdirSync(pendingPath, { recursive: true })
  assert.throws(() => h.rt.events.router.stagePlannedDeliveries(
    { id: 'ev_tx_1', summary: 'test' },
    [{
      deliveryKey: 'ev_tx_1:w:bot:b1',
      watchId: created.id,
      watchVersion: created.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  ))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'failed pending write must NOT leak into in-memory pendingDeliveries')
  rmSync(pendingPath, { recursive: true, force: true })

  // 3) writeJsonAtomic re-verifies lease in replaceFileSync check and cleans up temp file on lease loss
  let checkCount = 0
  const fakeRt = {
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 0, serial: 1 }),
    assertTeamWriteLease: () => {
      checkCount += 1
      if (checkCount >= 2) {
        throw Object.assign(new Error('lock lost during rename'), { code: 'ELOCKLOST' })
      }
    },
  }
  const targetFile = join(h.home, 'events', 'lease-check.json')
  assert.throws(
    () => writeJsonAtomic(fakeRt, targetFile, { ok: true }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(existsSync(targetFile), false, 'target file must not be published when lease check fails before rename')
})

// =============================================================================
// P1-15: Post-delivery bookkeeping errors never enqueue DLQ or double-deliver
// =============================================================================
test('P1-15: bookkeeping write errors after confirmed deliverToTarget do NOT write failed_dlq/DLQ and reconcile idempotently without double delivery', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const oneShot = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot bookkeeping resilience',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'bk-src' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  const deliveredKeys = new Set()
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver(opts)
    if (opts?.idempotencyKey) deliveredKeys.add(opts.idempotencyKey)
    // Right AFTER delivery to target succeeded, break watches.json so recordWatchHit + completeWatch fail!
    rmSync(watchesPath, { recursive: true, force: true })
    mkdirSync(watchesPath, { recursive: true })
    return res
  }
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failDecisionOnce = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failDecisionOnce && dec?.outcome === 'delivered') {
      failDecisionOnce = false
      throw new Error('Simulated transient ledger write error after delivery')
    }
    return await origRecordDecision(dec, opts)
  }
  h.rt.queryDeliveryStatus = async (_sid, query) => {
    if (query?.idempotencyKey && deliveredKeys.has(query.idempotencyKey)) {
      return { status: 'completed', consumed: true, idempotencyKey: query.idempotencyKey }
    }
    return { status: 'not_found', consumed: false }
  }

  const acc = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'bk-src', name: 'BkSrc' },
    eventType: 'order.paid',
    summary: 'Paid once even if bookkeeping fails',
    dedupeKey: 'p1-15-once',
  })

  // Target received the event once; MUST NOT be treated as failed_dlq or enqueued into DLQ!
  assert.equal(h.followups.length, 1, 'target must receive the event once')
  assert.equal(acc.decisions[0]?.outcome, 'delivered', 'deliverNow must report confirmed delivery outcome, never failed_dlq')
  assert.equal(h.rt.events.router.listDeadLetters().length, 0, 'post-delivery bookkeeping error must NEVER enqueue into DLQ')
  const ev = h.rt.events.ledger.readEvent(acc.event.id)
  assert.equal(ev.decisions.some(d => d.outcome === 'failed_dlq'), false, 'must never write failed_dlq after confirmed delivery')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 1, 'pending entry must be retained when terminal bookkeeping failed')

  // Restore disk and run recovery -> reconciles decision & completes one-shot watch with ZERO duplicate delivery!
  h.rt.deliver = origDeliver
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  await h.rt.events.recoverPending()

  assert.equal(h.followups.length, 1, 'idempotent recovery must NOT double-deliver after bookkeeping recovery')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'pending entry must drain after reconciliation')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'completed', 'one-shot watch must finalize to completed')
  const evAfter = h.rt.events.ledger.readEvent(acc.event.id)
  assert.ok(evAfter.decisions.some(d => d.outcome === 'delivered' && d.deduplicated === true))
})

// =============================================================================
// P1-16: probeGithub pr_state overflow caps detail calls, uses ETags, batches closed PRs,
//        and re-throws rateLimited (429) / authFailed (401)
// =============================================================================
test('P1-16: probeGithub pr_state overflow caps detail calls, uses per-PR ETags, catches closed PRs via state=closed batch, and propagates 429/401', async (t) => {
  let openList = [
    { number: 1, title: 'PR 1', state: 'open', head: { sha: 's1' }, html_url: 'https://github.com/acme/repo/pull/1', user: { login: 'dev' } },
    { number: 2, title: 'PR 2', state: 'open', head: { sha: 's2' }, html_url: 'https://github.com/acme/repo/pull/2', user: { login: 'dev' } },
  ]
  let closedList = []
  let overflowMode = 'ok'
  const hits = []

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    hits.push({ url: req.url, inm: req.headers['if-none-match'] ?? '' })
    if (req.url.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(openList))
      return
    }
    if (req.url.includes('/pulls?state=closed')) {
      if (overflowMode === 'closed_429') {
        res.writeHead(429, { 'Retry-After': '30' })
        res.end('rate limited')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"closed-v1"' })
      res.end(JSON.stringify(closedList))
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(req.url)
    if (m) {
      if (overflowMode === 'detail_429') {
        res.writeHead(429, { 'Retry-After': '45' })
        res.end('rate limited')
        return
      }
      if (overflowMode === 'detail_401') {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      const num = Number(m[1])
      const etag = `"pr-${num}-v1"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag })
      res.end(JSON.stringify({
        number: num,
        title: `PR ${num}`,
        state: 'open',
        merged: false,
        head: { sha: `s${num}` },
        html_url: `https://github.com/acme/repo/pull/${num}`,
        user: { login: 'dev' },
      }))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: {
      allowLoopbackHttp: true,
      maxGithubOverflowChecksPerPoll: 2,
    },
  })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Overflow repo PR state',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/repo', apiBase: baseUrl, watch: ['pr_state'], maxPrs: 2, tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true })).emitted, 0)

  // Seed 6 tracked open PRs (101..106) into runtime state so all 6 overflow page 1.
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  for (let n = 101; n <= 106; n += 1) {
    rtState.trackedPrs[String(n)] = {
      number: n,
      title: `PR ${n}`,
      state: 'open',
      merged: false,
      draft: false,
      headSha: `s${n}`,
      url: `https://github.com/acme/repo/pull/${n}`,
      author: 'dev',
      actor: 'dev',
      trackedAt: 1000 + n,
    }
  }
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Mark PR #106 merged in the closed list!
  closedList = [{
    number: 106,
    title: 'PR 106',
    state: 'closed',
    merged_at: '2026-12-25T00:00:00Z',
    head: { sha: 's106' },
    html_url: 'https://github.com/acme/repo/pull/106',
    user: { login: 'dev' },
  }]

  // Poll 2: PR #106 caught via O(1) pulls?state=closed batch; per-PR detail requests strictly capped at 2!
  hits.length = 0
  const r2 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 10_000 })
  assert.equal(r2.emitted, 1, 'PR #106 merge must be detected immediately via state=closed batch')
  assert.match(h.followups.at(-1).msg.content[0].text, /PR #106 merged/)
  const detailHits2 = hits.filter(x => /\/pulls\/\d+$/.test(x.url))
  assert.equal(detailHits2.length, 2, 'overflow detail requests must be strictly capped at maxGithubOverflowChecksPerPoll (2)')
  assert.ok(hits.some(x => x.url.includes('/pulls?state=closed')), 'must query state=closed batch when overflow exceeds cap')

  // Poll 3 & 4: round-robin finishes remaining PRs, then Poll 5 re-checks PR #101 WITH its stored ETag (304)!
  closedList = []
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 20_000 })
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 30_000 })
  hits.length = 0
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 40_000 })
  const recheckedWithEtag = hits.filter(x => /\/pulls\/(101|102)$/.test(x.url) && x.inm !== '')
  assert.ok(recheckedWithEtag.length >= 1, `expected per-PR If-None-Match ETag on overflow re-check, got ${JSON.stringify(hits)}`)

  // Rate-limit 429 inside overflow detail lookup must NOT be swallowed!
  overflowMode = 'detail_429'
  hits.length = 0
  const r429 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 50_000 })
  assert.equal(r429.rateLimited, true, '429 in overflow loop must propagate rateLimited')
  assert.equal(hits.filter(x => /\/pulls\/\d+$/.test(x.url)).length, 1, 'must stop immediately on first 429 without firing remaining overflow requests')
  const rtAfter429 = h.rt.events.probes.readRuntime(w.id)
  assert.ok(rtAfter429.backoffUntilMs > 50_000, 'backoffUntilMs must be recorded on overflow 429')

  // Auth failure 401 inside overflow detail lookup must NOT be swallowed -> auto-pauses watch!
  overflowMode = 'detail_401'
  const r401 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: rtAfter429.backoffUntilMs + 1_000 })
  assert.equal(r401.paused, true, '401 in overflow loop must propagate authFailed and pause watch')
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'error')
})

// =============================================================================
// P1-17: replayDeadLetter preserves explicit config.match for push watches
// =============================================================================
test('P1-17: replayDeadLetter restores explicit push config.match both while live and after watch deletion (while wildcard push stays restricted)', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // User creates an explicit-match push watch on b2 that subscribes to github issues (even when event targets b1).
  const pushWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Mirror GitHub issues to b2',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceKind: 'github', eventTypes: ['github.issue.opened'] },
        fastPath: { maxPerHour: 1, coalesceMs: 0 },
      },
    },
  })).value.watch

  // Event 1 targets b1 (external) -> fans out to b2 (consumes 1/1 hourly slot).
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #1',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-1',
  }, { directTarget: { kind: 'bot', botId: 'b1' } })

  // Event 2 targets b1 -> trips b2 pushWatch rate_limit -> lands in DLQ with persisted match snapshot!
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #2 (DLQ live replay)',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-2',
  }, { directTarget: { kind: 'bot', botId: 'b1' } })

  const dlq1 = h.rt.events.router.listDeadLetters().find(d => d.watchId === pushWatch.id)
  assert.ok(dlq1, 'rate-limited explicit push watch event must land in DLQ')
  assert.deepEqual(dlq1.match, { sourceKind: 'github', eventTypes: ['github.issue.opened'] })

  // Case A: Replay while live watch exists -> MUST deliver (NOT denied_source_scope)!
  const repLive = await h.rt.events.router.replayDeadLetter(dlq1.id)
  assert.equal(repLive.outcome, 'delivered', `explicit push watch replay must succeed, got: ${JSON.stringify(repLive)}`)
  assert.ok(h.followups.some(f => f.sessionId === 'b2' && f.msg.content[0].text.includes('Issue #2 (DLQ live replay)')))

  // Case B: Create a second DLQ entry, DELETE the original push watch, and replay -> MUST still succeed from entry.match!
  const ev3 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #3 (DLQ after delete)',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-3',
  })
  const dlq2 = h.rt.events.router.recordDeadLetter(ev3, pushWatch, { reason: 'rate_limit', pauseReason: 'rate_limit' })
  assert.deepEqual(dlq2.match, { sourceKind: 'github', eventTypes: ['github.issue.opened'] })
  h.rt.events.deleteWatch(pushWatch.id, { isUser: true })

  const repDeleted = await h.rt.events.router.replayDeadLetter(dlq2.id)
  assert.equal(repDeleted.outcome, 'delivered', `replay after watch delete must restore entry.match, got: ${JSON.stringify(repDeleted)}`)
  assert.ok(h.followups.some(f => f.sessionId === 'b2' && f.msg.content[0].text.includes('Issue #3 (DLQ after delete)')))

  // Case C: Wildcard push watch (no explicit match) MUST still be blocked by external isolation on replay!
  const wildcardWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Wildcard push',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: {}, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const dlqWild = h.rt.events.router.recordDeadLetter(ev3, wildcardWatch, { reason: 'manual' })
  assert.equal(dlqWild.match, undefined)
  const repWild = await h.rt.events.router.replayDeadLetter(dlqWild.id)
  assert.equal(repWild.outcome, 'denied_source_scope', 'wildcard push watch without explicit match must remain denied')
})

// =============================================================================
// P2-04: handleTargetRemoved('bot', id) disables createdBy===id & purges contextQueue
// =============================================================================
test('P2-04: deleting a Bot disables watches with createdBy === id and purges bot:<id> contextQueue entries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // Bot b2 creates a room-targeted watch (target is r1, NOT b2) and a user-notify watch (target is null).
  const wRoomByB2 = await h.rt.events.saveWatch({
    name: 'Room watch created by b2',
    kind: 'push',
    mode: 'wake',
    target: { kind: 'room', roomId: 'r1' },
    config: { match: { sourceId: 'b2-room-src' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: false, callerBotId: 'b2' })

  const wNotifyByB2 = await h.rt.events.saveWatch({
    name: 'Notify watch created by b2',
    kind: 'push',
    mode: 'notify',
    target: null,
    config: { match: { sourceId: 'b2-notify-src' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: false, callerBotId: 'b2' })

  // Context watches for b1 and b2
  await h.rt.events.saveWatch({
    name: 'Context b2',
    kind: 'push',
    mode: 'context',
    target: { kind: 'bot', botId: 'b2' },
    config: { match: { sourceId: 'ctx-shared' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: true })
  await h.rt.events.saveWatch({
    name: 'Context b1',
    kind: 'push',
    mode: 'context',
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'ctx-shared' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: true })

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'ctx-shared', name: 'CtxShared' },
    eventType: 'info',
    summary: 'Queued for both b1 and b2',
    dedupeKey: 'p2-04-ctx-1',
  })
  assert.equal(h.rt.events.router.listPendingContext('bot:b2', { includeHandedOff: true }).length, 1)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true }).length, 1)

  // Delete Bot b2
  await h.rt.deleteBot('b2')

  const afterRoomWatch = h.rt.events.router.getWatch(wRoomByB2.id)
  const afterNotifyWatch = h.rt.events.router.getWatch(wNotifyByB2.id)
  assert.equal(afterRoomWatch.enabled, false, 'watch created by deleted Bot targeting a room must be disabled')
  assert.equal(afterRoomWatch.status, 'disabled')
  assert.equal(afterRoomWatch.pauseReason, 'bot_deleted')
  assert.equal(afterNotifyWatch.enabled, false, 'notify watch created by deleted Bot must be disabled')
  assert.equal(afterNotifyWatch.pauseReason, 'bot_deleted')

  // bot:b2 contextQueue purged both in memory and on disk; bot:b1 preserved!
  assert.equal(h.rt.events.router.listPendingContext('bot:b2', { includeHandedOff: true }).length, 0)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true }).length, 1)
  const diskCtx = JSON.parse(readFileSync(join(h.home, 'events', 'context-queue.json'), 'utf8'))
  assert.equal(diskCtx.items.some(item => item.targetKey === 'bot:b2'), false, 'bot:b2 entries must be removed from context-queue.json')
  assert.equal(diskCtx.items.some(item => item.targetKey === 'bot:b1'), true, 'bot:b1 entries must remain in context-queue.json')
})

// =============================================================================
// P2-05: probeFolder caps folderSnapshot when walk.truncated === true
// =============================================================================
test('P2-05: probeFolder caps folderSnapshot at maxFiles * 2 on truncated walks, keeping current entries and newest unseen prev keys', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const watchedDir = join(h.dirs.b1Dir, 'big-folder')
  mkdirSync(watchedDir, { recursive: true })
  // Create 15 files so maxFiles: 10 (min clamp) triggers walk.truncated === true
  for (let i = 1; i <= 15; i += 1) {
    const filePath = join(watchedDir, `curr-${String(i).padStart(2, '0')}.txt`)
    writeFileSync(filePath, `file-${i}`)
    const ts = new Date(2_000_000 + i * 1_000)
    utimesSync(filePath, ts, ts)
  }

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Bounded truncated folder',
      kind: 'folder',
      target: { kind: 'bot', botId: 'b1' },
      config: { path: watchedDir, maxFiles: 10, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline
  await h.rt.events.pollWatch(w.id, { manual: true })

  // Seed 20 unseen historical entries with mtimeMs 100..2000 into runtime snapshot
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  assert.equal(rtState.lastWalkStats.truncated, true)
  const walkedNow = Object.keys(rtState.folderSnapshot)
  assert.equal(walkedNow.length, 10)

  const seededPrev = { ...rtState.folderSnapshot }
  for (let i = 1; i <= 20; i += 1) {
    seededPrev[`ghost-${String(i).padStart(2, '0')}.txt`] = { size: 10, mtimeMs: i * 100 }
  }
  rtState.folderSnapshot = seededPrev
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Poll 2: truncated walk merges prev + current -> must cap at maxFiles * 2 = 20 (10 current + 10 newest unseen: ghost-11..ghost-20)
  await h.rt.events.pollWatch(w.id, { manual: true })
  const after = h.rt.events.probes.readRuntime(w.id)
  const snapKeys = Object.keys(after.folderSnapshot)
  assert.equal(snapKeys.length, 20, `folderSnapshot must be capped at maxFiles * 2 (20), got ${snapKeys.length}`)
  for (const currKey of walkedNow) {
    assert.ok(snapKeys.includes(currKey), `walked current key ${currKey} must be retained`)
  }
  assert.ok(snapKeys.includes('ghost-20.txt') && snapKeys.includes('ghost-11.txt'), 'newest unseen entries by mtimeMs must be kept')
  assert.equal(snapKeys.includes('ghost-01.txt'), false, 'oldest unseen entries must be evicted')
  assert.equal(snapKeys.includes('ghost-10.txt'), false, 'older unseen entries beyond cap must be evicted')
})

// =============================================================================
// P2-06: probeHttp redacts URL query params / userinfo in events and errors
// =============================================================================
test('P2-06: probeHttp redacts query params and userinfo from event body, meta.url, meta.feedUrl, and error messages', async (t) => {
  let mode = 'ok'
  let body = 'v1'
  let rssItems = [{ id: 'rss-1', title: 'Base item', link: 'https://news.example.com/1' }]

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url.startsWith('/feed')) {
      const xml = `<?xml version="1.0"?><rss><channel>${rssItems.map(i => `<item><guid>${i.id}</guid><title>${i.title}</title><link>${i.link}</link></item>`).join('')}</channel></rss>`
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
      res.end(xml)
      return
    }
    if (mode === 'down') {
      res.writeHead(503, { 'Content-Type': 'text/plain' })
      res.end('service unavailable')
      return
    }
    if (mode === '304') {
      res.writeHead(304)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', ETag: '"e1"' })
    res.end(body)
  })

  const secretToken = 'super_secret_query_tok_98765'
  const healthUrl = `${baseUrl}/status?token=${secretToken}&env=prod`
  const rssUrl = `${baseUrl}/feed?api_key=${secretToken}`
  const expectedRedactedHealth = redactUrlForBot(healthUrl)
  const expectedRedactedRss = redactUrlForBot(rssUrl)
  assert.ok(!expectedRedactedHealth.includes(secretToken))
  assert.ok(expectedRedactedHealth.endsWith('?[redacted]'))

  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  const wBoth = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL both',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'both', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const wRss = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL rss',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: rssUrl, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Baseline both & rss
  await h.rt.events.pollWatch(wBoth.id, { manual: true })
  await h.rt.events.pollWatch(wRss.id, { manual: true })

  // 2) Content change -> redacted URL in body & meta.url
  body = 'v2'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 3) Health down (503) -> redacted URL
  mode = 'down'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 4) Health recovered via 304 -> redacted URL
  mode = '304'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 5) RSS new item -> redacted feedUrl (and fallback url when link absent)
  rssItems = [
    { id: 'rss-2', title: 'New article without link', link: '' },
    ...rssItems,
  ]
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1)

  // 6) Network error containing raw URL in error.message -> sanitized in health_down event AND change-mode lastError!
  const wErr = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL err',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'health', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wChangeErr = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL change err',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'change', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  mode = 'ok'
  await h.rt.events.pollWatch(wErr.id, { manual: true })
  await h.rt.events.pollWatch(wChangeErr.id, { manual: true })
  const origReq = h.rt.config.events.request
  h.rt.config.events.request = () => {
    const req = new EventEmitter()
    req.setTimeout = () => req
    req.destroy = () => {}
    req.end = () => {
      process.nextTick(() => req.emit('error', new Error(`connect ECONNREFUSED ${healthUrl}`)))
    }
    return req
  }
  const errPoll = await h.rt.events.pollWatch(wErr.id, { manual: true })
  const changeErrPoll = await h.rt.events.pollWatch(wChangeErr.id, { manual: true })
  h.rt.config.events.request = origReq
  assert.equal(errPoll.emitted, 1)
  assert.equal(changeErrPoll.ok, false)
  assert.equal(String(changeErrPoll.error ?? '').includes(secretToken), false, 'thrown HTTP error must redact URL query params')
  assert.equal(String(h.rt.events.router.getWatch(wChangeErr.id).lastError ?? '').includes(secretToken), false, 'watch.lastError must not contain raw URL query params')

  const allEvents = h.rt.events.ledger.listEvents({ limit: 50 })
  assert.ok(allEvents.length >= 5)
  for (const ev of allEvents) {
    const serialized = JSON.stringify(ev)
    assert.equal(serialized.includes(secretToken), false, `secret query param leaked in ledger event ${ev.eventType}: ${serialized}`)
  }
  const rssEv = allEvents.find(e => e.eventType === 'http.rss_item')
  assert.equal(rssEv.meta.feedUrl, expectedRedactedRss)
  assert.equal(rssEv.meta.url, expectedRedactedRss)
  const changeEv = allEvents.find(e => e.eventType === 'http.content_changed')
  assert.equal(changeEv.meta.url, expectedRedactedHealth)
})

// =============================================================================
// P2-07: LRU touch on cache hits for seenMailUids, seenRssIds, and seenIssueIds
// =============================================================================
test('P2-07: LRU touch prevents eviction and duplicate re-emission of active items across SEEN_CAP in mail, rss, and github issues probes', async (t) => {
  let mailRows = [{ uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' }]
  let rssItems = [{ id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' }]
  let ghIssues = [{ id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' }]

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url === '/rss') {
      const xml = `<?xml version="1.0"?><rss><channel>${rssItems.map(i => `<item><guid>${i.id}</guid><title>${i.title}</title><link>${i.link}</link></item>`).join('')}</channel></rss>`
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
      res.end(xml)
      return
    }
    if (req.url.startsWith('/repos/acme/lru/issues?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(ghIssues))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: {
      allowLoopbackHttp: true,
      mailSearch: async () => ({ messages: mailRows }),
    },
  })
  await h.rt.load()

  const wMail = (await h.call('events-watch-save', {
    watch: {
      name: 'Mail LRU',
      kind: 'mail',
      target: { kind: 'bot', botId: 'b1' },
      config: { folder: 'INBOX', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wRss = (await h.call('events-watch-save', {
    watch: {
      name: 'RSS LRU',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${baseUrl}/rss`, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wGh = (await h.call('events-watch-save', {
    watch: {
      name: 'GitHub Issues LRU',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/lru', apiBase: baseUrl, watch: ['issues'], tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Baseline all three
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 0)
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 0)
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 0)

  // Fill each seen list to SEEN_CAP (2000) with the still-active item at index 0 (oldest position).
  const padSeen = (watchId, field, oldestKey, prefix) => {
    const p = join(h.home, 'events', 'runtime', `${watchId}.json`)
    const st = JSON.parse(readFileSync(p, 'utf8'))
    const arr = [oldestKey]
    for (let i = 1; i < 2000; i += 1) arr.push(`${prefix}-${i}`)
    st[field] = arr
    writeFileSync(p, JSON.stringify(st))
  }
  padSeen(wMail.id, 'seenMailUids', ':INBOX:old-mail', ':INBOX:filler')
  padSeen(wRss.id, 'seenRssIds', 'old-rss', 'rss-filler')
  padSeen(wGh.id, 'seenIssueIds', '900001', 'issue-filler')

  // Poll 1: 1 new item arrives alongside the still-present oldest item -> touches oldest item to tail!
  mailRows = [
    { uid: 'new-mail-1', from: 'bob@example.com', subject: 'New 1' },
    { uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' },
  ]
  rssItems = [
    { id: 'new-rss-1', title: 'New RSS 1', link: 'https://example.com/n1' },
    { id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' },
  ]
  ghIssues = [
    { id: 900002, number: 2, title: 'New issue 1', body: 'new', user: { login: 'bob' }, labels: [], html_url: 'https://github.com/acme/lru/issues/2' },
    { id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' },
  ]
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 1)
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1)
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 1)

  // Poll 2: another new item arrives -> old item MUST still be in seen set and NOT re-emitted!
  mailRows = [
    { uid: 'new-mail-2', from: 'carol@example.com', subject: 'New 2' },
    { uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' },
  ]
  rssItems = [
    { id: 'new-rss-2', title: 'New RSS 2', link: 'https://example.com/n2' },
    { id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' },
  ]
  ghIssues = [
    { id: 900003, number: 3, title: 'New issue 2', body: 'new', user: { login: 'carol' }, labels: [], html_url: 'https://github.com/acme/lru/issues/3' },
    { id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' },
  ]
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 1, 'old-mail must not re-emit after SEEN_CAP rollover')
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1, 'old-rss must not re-emit after SEEN_CAP rollover')
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 1, 'old-issue must not re-emit after SEEN_CAP rollover')
})

// =============================================================================
// B4-P1: eventsOnSessionSignal / eventsOnRoomSignal never cause unhandledRejection
// =============================================================================
test('B4-P1: eventsOnSessionSignal and eventsOnRoomSignal catch errors cleanly without unhandledRejection and suppress ELOCKLOST/read-only noise', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const warnings = []
  h.rt.warn = (...args) => warnings.push(args.map(String).join(' '))

  let unhandled = null
  const onUnhandled = (err) => { unhandled = err }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  // Create active session + room watches so signal dispatch executes router/ledger paths
  await h.call('events-watch-save', {
    watch: {
      name: 'Session signal watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })
  await h.call('events-watch-save', {
    watch: {
      name: 'Room signal watch',
      kind: 'room',
      target: { kind: 'bot', botId: 'b1' },
      config: { roomId: 'r1', events: ['message'], fastPath: { coalesceMs: 0 } },
    },
  })

  // 1) Non-lease error inside dispatch: MUST resolve to 0, log rt.warn, and NEVER trigger unhandledRejection
  const origRecordEvent = h.rt.events.ledger.recordEvent
  h.rt.events.ledger.recordEvent = async () => {
    throw new Error('EIO: simulated ledger write failure during signal dispatch')
  }

  // Fire-and-forget (mirrors `void rt.eventsOnSessionSignal?.(...)` in turns.js / groups.js)
  void h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done' })
  void h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 1, from: 'b2', fromName: 'Builder', text: 'Hi' } })
  const sRes = await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done 2' })
  const rRes = await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 2, from: 'b2', fromName: 'Builder', text: 'Hi 2' } })
  await delay(20)
  assert.equal(unhandled, null, 'signal dispatch errors must NEVER leak as unhandledRejection')
  assert.equal(sRes, 0)
  assert.equal(rRes, 0)
  assert.ok(warnings.some(w => w.includes('session watch dispatch failed')), 'session dispatch error must be logged via rt.warn')
  assert.ok(warnings.some(w => w.includes('room watch dispatch failed')), 'room dispatch error must be logged via rt.warn')

  // 2) ELOCKLOST / bot/read-only errors: MUST resolve to 0 WITHOUT noisy warnings
  warnings.length = 0
  h.rt.events.ledger.recordEvent = async () => {
    throw Object.assign(new Error('lost lock'), { code: 'ELOCKLOST' })
  }
  assert.equal(await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done 3' }), 0)
  h.rt.events.ledger.recordEvent = async () => {
    throw Object.assign(new Error('read only'), { code: 'bot/read-only' })
  }
  assert.equal(await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 3, from: 'b2', fromName: 'Builder', text: 'Hi 3' } }), 0)
  await delay(20)
  assert.equal(unhandled, null)
  assert.equal(warnings.length, 0, 'ELOCKLOST and bot/read-only errors must not log noisy dispatch warnings')

  h.rt.events.ledger.recordEvent = origRecordEvent
})

// =============================================================================
// B3-P2: Code Mode PTC dispatch events refresh watchdog session activity
// =============================================================================
test('B3-P2: tool/ptc-dispatch-start and tool/ptc-dispatch refresh watchdog lastActivityAt during long run_code scripts', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'PTC activity watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = 1_700_000_000_000
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })

  // Nested PTC tool starts at t0 + 25s -> refreshes activity, so t0 + 50s is only 25s (< 30s)
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'tool/ptc-dispatch-start' }, nowMs: t0 + 25_000 })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 50_000 })).emitted, 0, 'tool/ptc-dispatch-start must refresh lastActivityAt')

  // Nested PTC tool finishes at t0 + 50s -> refreshes activity, so t0 + 75s is only 25s (< 30s)
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'tool/ptc-dispatch' }, nowMs: t0 + 50_000 })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 75_000 })).emitted, 0, 'tool/ptc-dispatch must refresh lastActivityAt')

  // Once script actually stalls for > 30s (at t0 + 90s), watchdog still alerts cleanly!
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 90_000 })).emitted, 1, 'genuinely stalled PTC script must still trigger watchdog.stalled')
})

// =============================================================================
// PR #4697 Review-1 (P1): deferPendingRemoval callers (flushCoalescedEntry,
// drainDeferred, recoverPendingDeliveries) retain pending receipts and avoid
// marking folded items `coalesced_into` when post-delivery bookkeeping fails
// =============================================================================
test('PR4697-R1: coalesced, deferred, and folded recovery retain pending receipts when deliverNow post-delivery bookkeeping fails', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const deliveredKeys = new Set()
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver(opts)
    if (opts?.idempotencyKey) deliveredKeys.add(opts.idempotencyKey)
    return res
  }
  h.rt.queryDeliveryStatus = async (_sid, query) => {
    if (query?.idempotencyKey && deliveredKeys.has(query.idempotencyKey)) {
      return { status: 'completed', consumed: true, idempotencyKey: query.idempotencyKey }
    }
    return { status: 'not_found', consumed: false }
  }

  // --- Subcase A: Coalesced batch (`flushCoalescedEntry`, deferPendingRemoval: true) ---
  const coalWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesced bookkeeping watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r1-coal' }, fastPath: { coalesceMs: 5_000 } },
    },
  })).value.watch

  const t0 = Date.now()
  const c1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    eventType: 'build.step',
    entityKey: 'job-1',
    summary: 'Step 1 (folded)',
    dedupeKey: 'pr4697-r1-c1',
  }, { nowMs: t0 })
  const c2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    eventType: 'build.step',
    entityKey: 'job-1',
    summary: 'Step 2 (leader)',
    dedupeKey: 'pr4697-r1-c2',
  }, { nowMs: t0 + 10 })

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failLeaderDecision = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failLeaderDecision && dec?.outcome === 'delivered') {
      throw new Error('Simulated ledger failure after coalesced target delivery')
    }
    return await origRecordDecision(dec, opts)
  }

  // Trigger coalesced flush via recoverPendingDeliveries past dueAt while ledger decision fails!
  const firstCoalRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: t0 + 10_000 })
  assert.equal(h.followups.length, 1, 'coalesced leader must be delivered once')
  assert.ok(firstCoalRec.deferred >= 1, 'bookkeeping failure during coalesced flush must report deferred')
  const coalPendingAfterFail = h.rt.events.router.listPendingDeliveries()
  assert.equal(coalPendingAfterFail.length, 1, 'pending receipt must be RETAINED when coalesced bookkeeping fails')
  assert.equal(coalPendingAfterFail[0].targetAccepted?.outcome, 'delivered', 'durable targetAccepted receipt must remain on disk')
  assert.equal(h.rt.events.ledger.readEvent(c1.event.id).decisions.some(d => d.outcome === 'coalesced_into'), false, 'folded item must NOT be marked coalesced_into while leader decision failed')
  assert.equal(h.rt.events.ledger.readEvent(c2.event.id).decisions.some(d => d.outcome === 'delivered'), false)

  // Clear ledger failure and recover -> reconciles idempotently with ZERO duplicate delivery!
  failLeaderDecision = false
  const secondCoalRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: t0 + 15_000 })
  assert.equal(secondCoalRec.deferred, 0)
  assert.equal(h.followups.length, 1, 'coalesced recovery must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'pending receipt must drain once bookkeeping completes')
  assert.ok(h.rt.events.ledger.readEvent(c2.event.id).decisions.some(d => d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(c1.event.id).decisions.some(d => d.outcome === 'coalesced_into'))

  // --- Subcase B: Quiet-hours deferred one-shot watch (`drainDeferred`, completeWatch fails) ---
  const deferOnceWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Deferred one-shot watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r1-defer' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const d1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-defer', name: 'R1Defer' },
    eventType: 'digest',
    entityKey: 'dig-1',
    summary: 'Quiet event 1',
    dedupeKey: 'pr4697-r1-d1',
  }, { nowMs: quietTs })
  const d2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-defer', name: 'R1Defer' },
    eventType: 'digest',
    entityKey: 'dig-1',
    summary: 'Quiet event 2',
    dedupeKey: 'pr4697-r1-d2',
  }, { nowMs: quietTs + 1_000 })

  // Break watches.json right after target delivery so completeWatch fails during drainDeferred!
  const watchesPath = join(h.home, 'events', 'watches.json')
  let watchesBackup = null
  const origDeliver2 = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver2(opts)
    if (opts?.toId === 'b2') {
      watchesBackup = readFileSync(watchesPath, 'utf8')
      rmSync(watchesPath, { recursive: true, force: true })
      mkdirSync(watchesPath, { recursive: true })
    }
    return res
  }

  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  h.rt.deliver = origDeliver2

  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'deferred leader must deliver once to b2')
  assert.equal(h.rt.events.router.getWatch(deferOnceWatch.id).status, 'claimed', 'one-shot watch remains claimed when completeWatch fails')
  const deferPending = h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === deferOnceWatch.id)
  assert.ok(deferPending.length >= 1, 'promoted pending receipt must be retained when drainDeferred bookkeeping fails')
  assert.equal(deferPending[0].targetAccepted?.outcome, 'delivered')
  assert.equal(h.rt.events.ledger.readEvent(d1.event.id).decisions.some(d => d.outcome === 'coalesced_into'), false, 'folded deferred item must not be marked coalesced_into prematurely')

  // Restore watches.json and recover -> completes one-shot watch & cleans pending with ZERO duplicate delivery!
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: morningTs + 5_000 })
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'must NOT double-deliver deferred one-shot on recovery')
  assert.equal(h.rt.events.router.getWatch(deferOnceWatch.id).status, 'completed')
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === deferOnceWatch.id).length, 0)
  assert.ok(h.rt.events.ledger.readEvent(d2.event.id).decisions.some(d => d.outcome === 'delivered'))

  // --- Subcase C: recoverPendingDeliveries with folded immediate entry when recordDecision fails ---
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const evFoldedId = h.rt.events.ledger.newEventId()
  const evLeaderId = h.rt.events.ledger.newEventId()
  const dKeyRec1 = h.rt.events.router.deliveryKeyOf(evFoldedId, coalWatch.id, 'bot:b1')
  const dKeyRec2 = h.rt.events.router.deliveryKeyOf(evLeaderId, coalWatch.id, 'bot:b1')
  const evFolded = await h.rt.events.ledger.recordEvent({
    id: evFoldedId,
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'job-rec',
    summary: 'Folded recovery #1',
    dedupeKey: 'pr4697-r1-rec-1',
    deliveryPlan: [{
      deliveryKey: dKeyRec1,
      watchId: coalWatch.id,
      watchVersion: coalWatch.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  })
  const evLeader = await h.rt.events.ledger.recordEvent({
    id: evLeaderId,
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'job-rec',
    summary: 'Leader recovery #2',
    dedupeKey: 'pr4697-r1-rec-2',
    deliveryPlan: [{
      deliveryKey: dKeyRec2,
      watchId: coalWatch.id,
      watchVersion: coalWatch.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  })
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dKeyRec2,
    kind: 'immediate',
    eventId: evLeader.id,
    event: evLeader,
    watchId: coalWatch.id,
    watchVersion: coalWatch.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 2,
    folded: [{ eventId: evFolded.id, deliveryKey: dKeyRec1 }],
    foldedDeliveryKeys: [dKeyRec1],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  failLeaderDecision = true
  const b1Before = h.followups.filter(f => f.sessionId === 'b1').length
  const recFail = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1Before + 1)
  assert.ok(recFail.deferred >= 1 && recFail.remaining >= 1, 'recoverPendingDeliveries must report unresolved pending when bookkeeping fails')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 1, 'folded immediate pending entry must remain on disk')
  assert.equal(h.rt.events.ledger.readEvent(evFolded.id).decisions.length, 0, 'folded item must not be marked coalesced_into when leader decision failed')

  failLeaderDecision = false
  const recOk = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recOk.deferred, 0)
  assert.equal(recOk.remaining, 0)
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1Before + 1, 'recovery retry must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.ok(h.rt.events.ledger.readEvent(evFolded.id).decisions.some(d => d.outcome === 'coalesced_into'))
  h.rt.events.ledger.recordDecision = origRecordDecision
})

// =============================================================================
// PR #4697 Review-2 (P1 + P2): GitHub open-list 304 still reconciles overflow
// PRs AND preserves `pullsClosed` & per-PR `pr:<num>` ETags
// =============================================================================
test('PR4697-R2: GitHub open-list 304 reconciles merged/closed overflow PRs and preserves pullsClosed and per-PR ETags', async (t) => {
  const openEtag = '"open-v1"'
  let closedEtag = '"closed-v1"'
  const openList = [
    { number: 1, title: 'PR 1', state: 'open', head: { sha: 's1' }, html_url: 'https://github.com/acme/repo/pull/1', user: { login: 'dev' } },
    { number: 2, title: 'PR 2', state: 'open', head: { sha: 's2' }, html_url: 'https://github.com/acme/repo/pull/2', user: { login: 'dev' } },
  ]
  let closedList = []
  const prDetails = {
    201: { number: 201, title: 'PR 201', state: 'open', merged: false, etag: '"pr-201-v1"' },
    202: { number: 202, title: 'PR 202', state: 'open', merged: false, etag: '"pr-202-v1"' },
    203: { number: 203, title: 'PR 203', state: 'open', merged: false, etag: '"pr-203-v1"' },
    204: { number: 204, title: 'PR 204', state: 'open', merged: false, etag: '"pr-204-v1"' },
  }
  const hits = []

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    const inm = req.headers['if-none-match'] ?? ''
    if (req.url.includes('/pulls?state=open')) {
      const matched = inm === openEtag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: openEtag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: openEtag })
      res.end(JSON.stringify(openList))
      return
    }
    if (req.url.includes('/pulls?state=closed')) {
      const matched = inm === closedEtag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: closedEtag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: closedEtag })
      res.end(JSON.stringify(closedList))
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(req.url)
    if (m && prDetails[m[1]]) {
      const d = prDetails[m[1]]
      const matched = inm === d.etag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: d.etag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: d.etag })
      res.end(JSON.stringify({
        number: d.number,
        title: d.title,
        state: d.state,
        merged: d.merged,
        head: { sha: `s${d.number}` },
        html_url: `https://github.com/acme/repo/pull/${d.number}`,
        user: { login: 'dev' },
      }))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: { allowLoopbackHttp: true, maxGithubOverflowChecksPerPoll: 2 },
  })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: '304 overflow watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/repo', apiBase: baseUrl, watch: ['pr_state'], maxPrs: 2, tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline page 1 (#1, #2) with openEtag '"open-v1"'
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 1_000 })).emitted, 0)

  // Seed 4 overflow open PRs (#201..#204) into runtime trackedPrs
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  for (let n = 201; n <= 204; n += 1) {
    rtState.trackedPrs[String(n)] = {
      number: n,
      title: `PR ${n}`,
      state: 'open',
      merged: false,
      draft: false,
      headSha: `s${n}`,
      url: `https://github.com/acme/repo/pull/${n}`,
      author: 'dev',
      actor: 'dev',
      trackedAt: 500 + n,
      onOpenPage: false,
    }
  }
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Poll 2: open-list returns 304 Not Modified!
  // Overflow reconciliation STILL runs -> caches pullsClosed ETag + pr:201 & pr:202 ETags.
  hits.length = 0
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 10_000 })).emitted, 0)
  assert.equal(hits.find(x => x.url.includes('state=open'))?.status, 304, 'open-list must have returned 304')
  const rtAfterP2 = h.rt.events.probes.readRuntime(w.id)
  assert.equal(rtAfterP2.etags.pulls, openEtag)
  assert.equal(rtAfterP2.etags.pullsClosed, '"closed-v1"', 'open-list 304 must persist pullsClosed ETag')
  assert.equal(rtAfterP2.etags['pr:201'], '"pr-201-v1"', 'open-list 304 must persist per-PR overflow ETag')
  assert.equal(rtAfterP2.etags['pr:202'], '"pr-202-v1"')

  // Now PR #204 merges (in state=closed) and PR #203 closes (via detail) while page 1 is STILL 304!
  closedEtag = '"closed-v2"'
  closedList = [{
    number: 204,
    title: 'PR 204',
    state: 'closed',
    merged_at: '2026-12-25T12:00:00Z',
    head: { sha: 's204' },
    html_url: 'https://github.com/acme/repo/pull/204',
    user: { login: 'dev' },
  }]
  prDetails[203] = { ...prDetails[203], state: 'closed', etag: '"pr-203-v2"' }

  // Poll 3: open-list is STILL 304 -> MUST detect BOTH #204 merged (closed batch) AND #203 closed (detail)!
  hits.length = 0
  const r3 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 20_000 })
  assert.equal(hits.find(x => x.url.includes('state=open'))?.status, 304)
  assert.equal(hits.find(x => x.url.includes('state=closed'))?.inm, '"closed-v1"', 'closed batch must send cached ETag')
  assert.equal(r3.emitted, 2, 'open-list 304 must detect both closed-batch merge and detail-checked close')
  const texts3 = h.followups.slice(-2).map(f => f.msg.content[0].text).join('\n')
  assert.match(texts3, /PR #204 merged/)
  assert.match(texts3, /PR #203 closed/)

  // Poll 4: steady-state 304 on open-list (only #201, #202 remain overflow, <= cap) ->
  // MUST send If-None-Match for pr:201 & pr:202, receive 304, AND retain pullsClosed + pr:201 + pr:202 ETags!
  hits.length = 0
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 30_000 })).emitted, 0)
  assert.equal(hits.find(x => x.url.endsWith('/pulls/201'))?.status, 304, 'pr:201 must hit 304 with retained ETag')
  assert.equal(hits.find(x => x.url.endsWith('/pulls/202'))?.status, 304, 'pr:202 must hit 304 with retained ETag')
  const rtAfterP4 = h.rt.events.probes.readRuntime(w.id)
  assert.equal(rtAfterP4.etags.pulls, openEtag)
  assert.equal(rtAfterP4.etags.pullsClosed, '"closed-v2"', 'steady-state 304 must NOT wipe pullsClosed ETag')
  assert.equal(rtAfterP4.etags['pr:201'], '"pr-201-v1"', 'steady-state 304 must NOT wipe pr:201 ETag')
  assert.equal(rtAfterP4.etags['pr:202'], '"pr-202-v1"', 'steady-state 304 must NOT wipe pr:202 ETag')
})

// =============================================================================
// PR #4697 Review-3 (P1): schedulePendingRecovery retries deferred_status_unknown
// automatically within the same lease generation until settled
// =============================================================================
test('PR4697-R3: cold-start recovery retries automatically with backoff in the same lease generation when queryDeliveryStatus initially returns claimed', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r3-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r3-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + immediate pending wake entry on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Claimed status retry watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r3-claimed' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r3-claimed', name: 'R3Claimed' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Initially claimed then settled',
    dedupeKey: 'pr4697-r3-claimed-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'immediate',
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  await h1.dispose()

  // Boot fresh minimal cold host with short recoveryRetryMs (30ms) where queryDeliveryStatus
  // returns `claimed` on probes 1-2 and settles to `completed` on probe 3.
  const ctx = fakeContext()
  const delivered = []
  let statusChecks = 0
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome, events: { recoveryRetryMs: 30 } },
    teamTools: [],
    warn: () => {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async (_sid, query) => {
      if (query?.idempotencyKey === dKey) {
        statusChecks += 1
        if (statusChecks <= 2) return { status: 'claimed', consumed: false }
        return { status: 'completed', consumed: true }
      }
      return { status: 'not_found', consumed: false }
    },
  }
  storeMod.install(rt)
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  await rt.load()
  const genAtLoad = rt.events.leaseGeneration()

  // Wait WITHOUT calling recoverPending() or syncLease()! Backoff timer must settle within same generation.
  const deadline = Date.now() + 3_000
  while (rt.events.router.listPendingDeliveries().length > 0 && Date.now() < deadline) {
    await delay(20)
  }
  await rt.events.waitForRecovery()

  assert.equal(rt.events.leaseGeneration(), genAtLoad, 'retry must settle within the SAME lease generation')
  assert.ok(statusChecks >= 3, `expected >= 3 automatic status checks across retries, got ${statusChecks}`)
  assert.equal(rt.events.router.listPendingDeliveries().length, 0, 'pending delivery must settle automatically')
  assert.equal(delivered.length, 0, 'completed target must reconcile without duplicate delivery')
  const storedEv = rt.events.ledger.readEvent(ev.id)
  assert.ok(storedEv.decisions.some(d => d.deliveryKey === dKey && d.outcome === 'delivered' && d.deduplicated === true))

  // Once settled, generation is pinned: further syncLease() calls must not trigger extra recovery passes.
  let extraCalls = 0
  const origRec = rt.events.router.recoverPendingDeliveries
  rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraCalls += 1
    return await origRec(...args)
  }
  rt.events.syncLease()
  await rt.events.waitForRecovery()
  assert.equal(extraCalls, 0, 'recovery must stop retrying once generation has zero unresolved items')
})

// =============================================================================
// PR #4697 Review-4 (P2): claimOneShotWatch preserves competing pending entries
// if saveWatches fails
// =============================================================================
test('PR4697-R4: claimOneShotWatch does not prune competing pending deliveries if saveWatches fails', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const oneShot = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot atomic claim',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-once' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r4-once', name: 'R4Once' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Candidate #1',
    dedupeKey: 'pr4697-r4-1',
  })
  const ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r4-once', name: 'R4Once' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Competing candidate #2',
    dedupeKey: 'pr4697-r4-2',
  })
  const dKey1 = h.rt.events.router.deliveryKeyOf(ev1.id, oneShot.id, 'bot:b1')
  const dKey2 = h.rt.events.router.deliveryKeyOf(ev2.id, oneShot.id, 'bot:b1')

  h.rt.events.router.stagePlannedDeliveries(ev1, [{
    deliveryKey: dKey1,
    watchId: oneShot.id,
    watchVersion: oneShot.version,
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    mode: 'wake',
    isVirtual: false,
  }])
  h.rt.events.router.stagePlannedDeliveries(ev2, [{
    deliveryKey: dKey2,
    watchId: oneShot.id,
    watchVersion: oneShot.version,
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    mode: 'wake',
    isVirtual: false,
  }])
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 2)

  // Break watches.json with a directory so saveWatches throws EISDIR inside claimOneShotWatch!
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  await assert.rejects(() => h.rt.events.router.deliverToWatch(ev1, oneShot))

  // Watch MUST still be active AND competing pending entry dKey2 MUST still exist in memory and on disk!
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'active')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).enabled, true)
  const pendingInMem = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingInMem.some(p => p.deliveryKey === dKey2), 'competing pending entry dKey2 must remain in memory when saveWatches fails')
  const pendingOnDisk = JSON.parse(readFileSync(join(h.home, 'events', 'pending-deliveries.json'), 'utf8'))
  assert.ok(pendingOnDisk.some(p => p.deliveryKey === dKey2), 'competing pending entry dKey2 must remain on disk when saveWatches fails')

  // Restore watches.json -> delivery now claims, completes, and prunes competing pending cleanly!
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  const okRes = await h.rt.events.router.deliverToWatch(ev1, oneShot)
  assert.equal(okRes.outcome, 'delivered')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'completed')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey2), false, 'competing pending entry must be pruned once claim succeeds')
})

// =============================================================================
// PR #4697 R2-1 (P1): Synchronous signal dispatch + identity-guarded microtask
// clearSessionCausal on turn/end preserves causal chain loop/hop enforcement
// =============================================================================
test('PR4697-R2-1: eventsOnSessionSignal and eventsOnRoomSignal observe causal chain across turn/end in both listener orders without wiping a newer turn', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // Watch B observes b2 turn_done -> targets b1
  const wLoop = (await h.call('events-watch-save', {
    watch: {
      name: 'Session turn_done b2->b1',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // --- Subcase A: turn/end fires BEFORE eventsOnSessionSignal in the same tick ---
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] woke b2 from b1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_upstream_a',
      causalChain: { hopCount: 1, watchIds: ['w_upstream_a'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  const pA = h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Finished A' })
  await pA
  assert.equal(h.rt.events.router.getWatch(wLoop.id).status, 'paused', 'turn/end before eventsOnSessionSignal must still enforce detectCausalLoop')
  assert.equal(h.rt.events.router.getWatch(wLoop.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'causal chain must clear once turn/end microtask runs')

  // --- Subcase B: eventsOnSessionSignal fires BEFORE turn/end + enforces MAX_CAUSAL_HOPS ---
  await h.call('events-watch-resume', { id: wLoop.id })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] deep hop chain' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_hop_6',
      causalChain: { hopCount: 6, watchIds: ['w_h1', 'w_h2', 'w_h3', 'w_h4', 'w_h5', 'w_hop_6'], botIds: ['other_bot'], roomIds: [] },
    },
  }])
  // Synchronous signal call followed immediately by turn/end in the same synchronous tick
  const pB = h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Finished B' })
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await pB
  assert.equal(h.rt.events.router.getWatch(wLoop.id).status, 'paused', 'eventsOnSessionSignal before turn/end must enforce MAX_CAUSAL_HOPS synchronously')
  assert.equal(h.rt.events.router.getWatch(wLoop.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  const bEvents = h.rt.events.ledger.listEvents({ watchId: wLoop.id, limit: 5 })
  assert.ok(
    bEvents.some(e => e.decisions?.some(d => d.outcome === 'blocked_causal_loop' && String(d.reason ?? '').includes('6 hops'))),
    'ledger decision must record MAX_CAUSAL_HOPS enforcement',
  )
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null)

  // --- Subcase C: eventsOnRoomSignal observes active causal chain synchronously alongside turn/end ---
  const wRoom = (await h.call('events-watch-save', {
    watch: {
      name: 'Room message r1->b1',
      kind: 'room',
      target: { kind: 'bot', botId: 'b1' },
      config: { roomId: 'r1', events: ['message'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  await h.runPreStep('g_b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] group wake' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_room_src',
      causalChain: { hopCount: 1, watchIds: ['w_room_src'], botIds: ['b1', 'b2'], roomIds: ['r1'] },
    },
  }])
  const pC = h.rt.eventsOnRoomSignal({
    type: 'message',
    roomId: 'r1',
    record: { seq: 42, from: 'b2', fromName: 'Builder', text: 'Group echo' },
  })
  emitSessionEvent({ id: 'g_b2' }, { type: 'turn/end' })
  await pC
  assert.equal(h.rt.events.router.getWatch(wRoom.id).status, 'paused', 'eventsOnRoomSignal alongside turn/end must preserve causal loop detection')
  assert.equal(h.rt.events.router.getWatch(wRoom.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2', botId: 'b2' }), null)

  // --- Subcase D: Turn 1 deferred microtask clear MUST NOT wipe Turn 2 causal chain set before M_clear runs ---
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] turn 1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_turn_1',
      causalChain: { hopCount: 1, watchIds: ['w_turn_1'], botIds: ['b1'], roomIds: [] },
    },
  }])
  let resolveNext2 = null
  const turn2PreStep = h.rt.eventsPreStep(
    { agent: { id: 'b2' } },
    () => new Promise((resolve) => { resolveNext2 = resolve }),
  )
  while (!resolveNext2) await Promise.resolve()
  // Queue Turn 2's continuation microtask BEFORE Turn 1's turn/end clear microtask,
  // while activeSessionCausal still holds Turn 1's entry at turn/end capture time.
  resolveNext2({
    kind: 'accept',
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: '[Internal Event] turn 2' }],
      source: {
        kind: 'bot',
        role: 'event',
        watchId: 'w_turn_2',
        causalChain: { hopCount: 2, watchIds: ['w_turn_2'], botIds: ['b1'], roomIds: [] },
      },
    }],
  })
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await turn2PreStep
  await Promise.resolve()
  await Promise.resolve()
  const surviving = h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' })
  assert.ok(surviving, 'Turn 1 deferred clear microtask must NOT wipe Turn 2 causal chain')
  assert.ok(surviving.watchIds.includes('w_turn_2'), `expected Turn 2 watchId w_turn_2 to survive, got ${JSON.stringify(surviving)}`)
  assert.equal(surviving.watchIds.includes('w_turn_1'), false, 'Turn 1 watchId must not linger into Turn 2')
})

// =============================================================================
// PR #4697 R2-2 (P2): Rapid lease takeover N -> N+1 while gen N recovery is
// mid-flight immediately chains gen N+1 recovery and waitForRecovery awaits N+1
// =============================================================================
test('PR4697-R2-2: rapid lease takeover N->N+1 while gen N recovery is mid-flight chains gen N+1 immediately and waitForRecovery awaits N+1', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r2-takeover-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r2-takeover-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + immediate pending wake delivery on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Takeover chained recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r2-takeover' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r2-takeover', name: 'R2Takeover' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Recover across rapid lease takeover',
    dedupeKey: 'pr4697-r2-takeover-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'immediate',
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  await h1.dispose()

  // Boot fresh cold host with a gate that holds gen N recovery mid-flight
  const ctx = fakeContext()
  const delivered = []
  let statusCallCount = 0
  let releaseGenN = null
  let genNEntered = null
  const genNStarted = new Promise((resolve) => { genNEntered = resolve })
  const warnings = []
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome },
    teamTools: [],
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async (_sid, query) => {
      if (query?.idempotencyKey === dKey) {
        statusCallCount += 1
        if (statusCallCount === 1) {
          genNEntered()
          return await new Promise((resolve) => { releaseGenN = resolve })
        }
      }
      return { status: 'not_found', consumed: false }
    },
  }
  storeMod.install(rt)
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  await rt.load()
  await genNStarted
  const genN = rt.events.leaseGeneration()
  const waitBeforeTakeover = rt.events.waitForRecovery()

  // Rapidly take over gen N -> N+1 -> N+2 WHILE gen N recovery is blocked mid-flight!
  const takeoverStartedAt = Date.now()
  rt.events.syncLease({ forceReload: true })
  assert.equal(rt.events.leaseGeneration(), genN + 1, 'first takeover must advance generation to N+1')
  rt.events.syncLease({ forceReload: true })
  assert.equal(rt.events.leaseGeneration(), genN + 2, 'second rapid takeover must advance generation to N+2')

  let afterTakeoverSettled = false
  const waitAfterTakeover = rt.events.waitForRecovery().then((res) => {
    afterTakeoverSettled = true
    return res
  })
  await delay(30)
  assert.equal(afterTakeoverSettled, false, 'waitForRecovery must not resolve before gen N unwinds and latest gen completes')

  // Unblock gen N -> gen N unwinds (stale token), superseded N+1 skips cleanly, and N+2 immediately chains & delivers!
  releaseGenN({ status: 'not_found', consumed: false })
  const [resBefore, resAfter] = await Promise.all([waitBeforeTakeover, waitAfterTakeover])
  const elapsedMs = Date.now() - takeoverStartedAt

  assert.ok(elapsedMs < 2_000, `chained takeover recovery must run immediately without 5s LOCK_SYNC_MS wait (took ${elapsedMs}ms)`)
  assert.equal(statusCallCount, 2, 'gen N+2 must execute immediately after gen N unwinds while superseded gen N+1 skips')
  assert.equal(delivered.length, 1, 'pending event must be delivered exactly once under gen N+2')
  assert.equal(rt.events.router.listPendingDeliveries().length, 0, 'pending delivery must be cleared after gen N+2 recovery')
  assert.equal(resAfter?.recovered, 1, 'waitForRecovery after takeover must resolve with gen N+2 recovery result')
  assert.equal(resBefore?.recovered, 1, 'waitForRecovery captured before takeover must also await chained gen N+2 result')
  assert.equal(warnings.length, 0, `expected zero stale-generation recovery warnings, got: ${warnings.join('; ')}`)

  // Verify gen N+2 is now pinned: subsequent syncLease() must not re-run recovery.
  let extraRecoveries = 0
  const origRec = rt.events.router.recoverPendingDeliveries
  rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraRecoveries += 1
    return await origRec(...args)
  }
  rt.events.syncLease()
  await rt.events.waitForRecovery()
  assert.equal(extraRecoveries, 0, 'gen N+2 must be pinned as recovered once chained recovery completes')
})

// =============================================================================
// PR #4697 R3-1 (P1): Coalesced mid-flush race never evicts flushing entry or
// copies prior targetAccepted/attemptedSessionIds onto a newer event
// =============================================================================
test('PR4697-R3-1: coalesced mid-flush race (before/after targetAccepted and during bookkeeping retry) keeps both pending entries isolated and delivers both events', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 5_000 } })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesced mid-flush isolation watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r3-coal-race' }, fastPath: { coalesceMs: 60_000, maxPerHour: 50 } },
    },
  })).value.watch

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const origRecordDecision = h.rt.events.ledger.recordDecision
  const origDeliver = h.rt.deliver

  // --- Subcase A: E2 arrives AFTER targetAccepted is stamped on E1 while E1 awaits recordDecision ---
  const r1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-a',
    summary: 'Batch 1 event E1',
    dedupeKey: 'pr4697-r3-e1',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(r1.event.id, w.id, 'bot:b1')

  let e1DecisionEntered = null
  const e1DecisionGateReady = new Promise((resolve) => { e1DecisionEntered = resolve })
  let releaseE1Decision = null
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.deliveryKey === k1 && rec?.outcome === 'delivered') {
      e1DecisionEntered()
      await new Promise((resolve) => { releaseE1Decision = resolve })
    }
    return await origRecordDecision(rec, opts)
  }

  const flush1Promise = h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-a`)
  await e1DecisionGateReady
  assert.equal(h.followups.length, 1, 'E1 must have been delivered to target before suspending on recordDecision')

  // Ingest E2 for the SAME (watchId, entityKey) while E1 is mid-flush with targetAccepted stamped!
  const r2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-a',
    summary: 'Batch 2 event E2',
    dedupeKey: 'pr4697-r3-e2',
  })
  const k2 = h.rt.events.router.deliveryKeyOf(r2.event.id, w.id, 'bot:b1')
  assert.notEqual(k2, k1)

  const pendingDuringRaceA = h.rt.events.router.listPendingDeliveries()
  const pK1 = pendingDuringRaceA.find(p => p.deliveryKey === k1)
  const pK2 = pendingDuringRaceA.find(p => p.deliveryKey === k2)
  assert.ok(pK1, 'E1 pending entry must NOT be evicted by arriving E2')
  assert.equal(pK1.kind, 'immediate', 'flushing E1 pending entry must be detached as immediate')
  assert.equal(pK1.coalesceKey, undefined)
  assert.equal(pK1.targetAccepted?.deliveryKey, k1, 'E1 targetAccepted must be bound to k1')
  assert.equal(pK1.targetAccepted?.outcome, 'delivered')
  assert.ok(pK2, 'E2 must create its own separate coalescing pending entry')
  assert.equal(pK2.kind, 'coalescing')
  assert.equal(pK2.targetAccepted, undefined, 'E2 must NEVER inherit E1 targetAccepted receipt')
  assert.equal(pK2.attemptedSessionIds, undefined, 'E2 must NEVER inherit E1 attemptedSessionIds')
  const diskPendingA = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.ok(diskPendingA.some(p => p.deliveryKey === k1), 'E1 write-ahead entry must stay persisted on disk')
  assert.ok(diskPendingA.some(p => p.deliveryKey === k2 && !p.targetAccepted), 'E2 must be persisted cleanly without targetAccepted')

  // Let E1 finish, then flush E2 -> BOTH E1 and E2 must deliver cleanly!
  releaseE1Decision()
  await flush1Promise
  h.rt.events.ledger.recordDecision = origRecordDecision

  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1), false)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), true)

  const flush2Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-a`)
  assert.equal(flush2Res?.outcome, 'delivered')
  assert.notEqual(flush2Res?.deduplicated, true, 'E2 must be genuinely delivered, NOT silently deduplicated')
  assert.equal(h.followups.length, 2, 'BOTH E1 and E2 must be delivered to target')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  // --- Subcase B: E4 arrives BEFORE targetAccepted is stamped while E3 awaits deliverToTarget ---
  const r3 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-b',
    summary: 'Batch 1 event E3',
    dedupeKey: 'pr4697-r3-e3',
  })
  const k3 = h.rt.events.router.deliveryKeyOf(r3.event.id, w.id, 'bot:b1')

  let e3DeliverEntered = null
  const e3DeliverReady = new Promise((resolve) => { e3DeliverEntered = resolve })
  let releaseE3Deliver = null
  h.rt.deliver = async (opts) => {
    if (opts?.idempotencyKey === k3) {
      e3DeliverEntered()
      await new Promise((resolve) => { releaseE3Deliver = resolve })
    }
    return await origDeliver(opts)
  }

  const flush3Promise = h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-b`)
  await e3DeliverReady

  const r4 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-b',
    summary: 'Batch 2 event E4',
    dedupeKey: 'pr4697-r3-e4',
  })
  const k4 = h.rt.events.router.deliveryKeyOf(r4.event.id, w.id, 'bot:b1')
  const pendingDuringRaceB = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingDuringRaceB.some(p => p.deliveryKey === k3 && p.kind === 'immediate'), 'E3 must stay in pendingDeliveries while mid-deliver')
  assert.ok(pendingDuringRaceB.some(p => p.deliveryKey === k4 && p.kind === 'coalescing' && !p.targetAccepted && !p.attemptedSessionIds), 'E4 must not inherit E3 attemptedSessionIds')

  releaseE3Deliver()
  await flush3Promise
  h.rt.deliver = origDeliver

  const flush4Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-b`)
  assert.equal(flush4Res?.outcome, 'delivered')
  assert.equal(h.followups.length, 4, 'BOTH E3 and E4 must deliver cleanly')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  // --- Subcase C: E5 hits bookkeepingComplete === false (enters coalesceRetryMap), then E6 arrives ---
  const r5 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-c',
    summary: 'Batch 1 event E5',
    dedupeKey: 'pr4697-r3-e5',
  })
  const k5 = h.rt.events.router.deliveryKeyOf(r5.event.id, w.id, 'bot:b1')

  let failK5Decision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failK5Decision && rec?.deliveryKey === k5 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write failure for E5')
    }
    return await origRecordDecision(rec, opts)
  }

  const flush5Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-c`)
  assert.equal(flush5Res?.bookkeepingComplete, false)
  assert.equal(h.followups.length, 5)
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'E5 retry must be tracked in coalesceRetryMap')

  // E6 arrives for the SAME (watchId, entityKey) while E5 is waiting in coalesceRetryMap!
  const r6 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-c',
    summary: 'Batch 2 event E6',
    dedupeKey: 'pr4697-r3-e6',
  })
  const k6 = h.rt.events.router.deliveryKeyOf(r6.event.id, w.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 2, 'E5 retry and E6 new coalesce window must stay separate')
  const pendingC = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingC.some(p => p.deliveryKey === k5 && p.targetAccepted?.deliveryKey === k5), 'E5 targetAccepted must stay intact when E6 arrives')
  assert.ok(pendingC.some(p => p.deliveryKey === k6 && !p.targetAccepted), 'E6 must NOT fold E5 or inherit E5 targetAccepted')

  // Clear ledger error, flush E6 and recover E5 -> E5 reconciles without double-delivering, E6 delivers once!
  failK5Decision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const flush6Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-c`)
  assert.equal(flush6Res?.outcome, 'delivered')
  assert.notEqual(flush6Res?.deduplicated, true)
  assert.equal(h.followups.length, 6, 'E6 must be delivered freshly while E5 waits to reconcile')

  const rec5 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec5.deferred, 0)
  assert.equal(h.followups.length, 6, 'E5 bookkeeping reconciliation must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 0, 'coalesceRetryMap must clear once E5 settles')
  assert.ok(h.rt.events.ledger.readEvent(r5.event.id).decisions.some(d => d.deliveryKey === k5 && d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(r6.event.id).decisions.some(d => d.deliveryKey === k6 && d.outcome === 'delivered' && d.deduplicated !== true))

  // --- Subcase D: Defense-in-depth — targetAccepted with mismatched deliveryKey is rejected ---
  const ev7 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'ent-race-d',
    summary: 'Mismatched targetAccepted guard E7',
    dedupeKey: 'pr4697-r3-e7',
  })
  const k7 = h.rt.events.router.deliveryKeyOf(ev7.id, w.id, 'bot:b1')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: k7,
    kind: 'immediate',
    eventId: ev7.id,
    event: ev7,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    targetAccepted: { deliveryKey: k1, outcome: 'delivered', sessionId: 'b1', at: Date.now() },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const rec7 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec7.deferred, 0)
  assert.equal(h.followups.length, 7, 'mismatched targetAccepted.deliveryKey must NOT suppress genuine delivery of E7')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R3-2 (P2): agent/disposed falls back to agent?.session?.id
// =============================================================================
test('PR4697-R3-2: agent/disposed cleans up session causal chain and watchdog tracking when only agent.session.id is present', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'Disposed fallback watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Seed activeSessionCausal / activeBotCausal AND activeSessions / sessionStatus on b2
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] active turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_disp_fallback',
      causalChain: { hopCount: 1, watchIds: ['w_disp_fallback'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  const t0 = Date.now()
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.rt.events.internal.onAgentStatus({ agent: { id: 'b2' }, status: 'running', nowMs: t0 })
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }))

  // Emit agent/disposed with ONLY agent.session.id (no top-level agent.id)
  h.ctx.emit('agent/disposed', { agent: { session: { id: 'b2' } } })

  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/disposed with agent.session.id must clear causal chain')
  const wdRes = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdRes.emitted, 0, 'agent/disposed with agent.session.id must clear internal activeSessions so watchdog does not alert')
})

// =============================================================================
// PR #4697 R4-1: Lease-lost promotePendingToImmediate & clearPendingForWatch
// never mutate in-memory pendingDeliveries without persisting
// =============================================================================
test('PR4697-R4-1: lease loss prevents promotePendingToImmediate and clearPendingForWatch from mutating in-memory pendingDeliveries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Lease guard pending watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-lease' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const r1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-lease', name: 'R4Lease' },
    eventType: 'ping',
    entityKey: 'ent-lease-1',
    summary: 'Coalesced event under active lease',
    dedupeKey: 'pr4697-r4-lease-1',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(r1.event.id, w.id, 'bot:b1')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)?.kind, 'coalescing')

  // Wrap teamWriteLease so we can deterministically drop the lease right at the
  // exact call inside promotePendingToImmediate (Subcase A) and clearPendingForWatch (Subcase B)
  // while keeping readOnly() === undefined so listPendingDeliveries() inspects raw in-memory state.
  const origTeamLease = h.rt.teamWriteLease
  const baseLease = origTeamLease()
  let dropAtCall = 0
  let leaseChecks = 0
  h.rt.teamWriteLease = () => {
    if (dropAtCall > 0) {
      leaseChecks += 1
      if (leaseChecks >= dropAtCall) {
        return Object.freeze({ ...baseLease, serial: baseLease.serial + 99 })
      }
    }
    return baseLease
  }

  // Subcase A: lease passes flushCoalescedEntry's tryCaptureToken (call 1) and drops right
  // at promotePendingToImmediate's isTokenValid(token) (call 2) -> must NOT mutate in-memory pendingDeliveries!
  const tokenA = h.rt.events.leaseFence.sync({ forceReload: true })
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)?.kind, 'coalescing')
  dropAtCall = 2
  leaseChecks = 0
  const flushRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-lease-1`, { token: tokenA })
  dropAtCall = 0
  assert.equal(flushRes?.outcome, 'aborted_lease_lost', 'flushCoalesced must abort when lease drops before promotePendingToImmediate')
  assert.ok(leaseChecks >= 2, `expected promotePendingToImmediate to evaluate lease check, saw ${leaseChecks}`)
  const memAfterLostPromote = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)
  assert.equal(memAfterLostPromote?.kind, 'coalescing', 'in-memory pendingDeliveries must stay coalescing when lease is lost in promotePendingToImmediate')
  const diskAfterLostPromote = JSON.parse(readFileSync(pendingPath, 'utf8')).find(p => p.deliveryKey === k1)
  assert.equal(diskAfterLostPromote?.kind, 'coalescing', 'on-disk pendingDeliveries must stay coalescing when lease is lost')

  // Subcase B: lease passes pauseWatch's tryCaptureToken (call 1) + saveWatches writeFenced/writeJsonAtomic/replaceFileSync (calls 2-4),
  // then drops right at clearPendingForWatch's isTokenValid(token) (call 5) -> must NOT mutate in-memory pendingDeliveries!
  const liveToken = h.rt.events.leaseFence.sync({ forceReload: true })
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1), true)
  dropAtCall = 5
  leaseChecks = 0
  const paused = h.rt.events.router.pauseWatch(w.id, 'manual', { token: liveToken })
  dropAtCall = 0
  assert.equal(paused?.status, 'paused')
  assert.ok(leaseChecks >= 5, `expected clearPendingForWatch to observe dropped lease on call 5, saw ${leaseChecks}`)
  const memAfterLostClear = h.rt.events.router.listPendingDeliveries()
  const diskAfterLostClear = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.equal(
    memAfterLostClear.some(p => p.deliveryKey === k1),
    diskAfterLostClear.some(p => p.deliveryKey === k1),
    'in-memory pendingDeliveries must match disk when lease drops before clearPendingForWatch',
  )
  assert.equal(memAfterLostClear.some(p => p.deliveryKey === k1), true, 'clearPendingForWatch must not mutate in-memory pendingDeliveries without persisting')

  h.rt.teamWriteLease = origTeamLease
})

// =============================================================================
// PR #4697 R4-2: pauseWatch circuit-break preserves coalesceRetryMap to DLQ,
// retains targetAccepted receipts, orders saveWatches before DLQ, and deliverNow
// protects DLQ-write failure & one-shot recordDecision failure
// =============================================================================
test('PR4697-R4-2: pauseWatch circuit-break preserves coalesceRetryMap to DLQ, retains targetAccepted receipts, avoids phantom DLQ on saveWatches failure, and preserves pending on DLQ/ledger write failures', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break coalesceRetryMap watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const origQueryStatus = h.rt.queryDeliveryStatus
  const origRecordDecision = h.rt.events.ledger.recordDecision

  // Entity A: 2 folded events (a1, a2) -> flush hits `claimed` -> enters coalesceRetryMap (NO targetAccepted)
  const a1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-a',
    summary: 'Entity A folded #1',
    dedupeKey: 'pr4697-r4-a1',
  })
  const a2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-a',
    summary: 'Entity A leader #2',
    dedupeKey: 'pr4697-r4-a2',
  })
  const kA2 = h.rt.events.router.deliveryKeyOf(a2.event.id, w.id, 'bot:b1')

  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kA2
      ? { status: 'claimed', consumed: false }
      : { status: 'not_found', consumed: false }
  )
  const flushARes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-a`)
  assert.equal(flushARes?.outcome, 'deferred_status_unknown')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'Entity A must be queued in coalesceRetryMap')

  // Entity B: b1 delivers cleanly (uses the 1/hour quota + stamps targetAccepted), then recordDecision fails ->
  // enters coalesceRetryMap WITH targetAccepted!
  h.rt.queryDeliveryStatus = origQueryStatus
  const b1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-b',
    summary: 'Entity B delivered but ledger failed',
    dedupeKey: 'pr4697-r4-b1',
  })
  const kB1 = h.rt.events.router.deliveryKeyOf(b1.event.id, w.id, 'bot:b1')
  let failB1Decision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failB1Decision && rec?.deliveryKey === kB1 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write failure for b1')
    }
    return await origRecordDecision(rec, opts)
  }
  const flushBRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-b`)
  assert.equal(flushBRes?.bookkeepingComplete, false)
  assert.equal(h.followups.length, 1, 'Entity B must have delivered once')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 2, 'Entity A and Entity B must both be in coalesceRetryMap')

  // Entity C: buffered in coalesceMap; Entity D: flushes and trips rate_limit circuit break!
  const c1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-c',
    summary: 'Entity C buffered in coalesceMap',
    dedupeKey: 'pr4697-r4-c1',
  })
  const d1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-d',
    summary: 'Entity D rate-limit trigger',
    dedupeKey: 'pr4697-r4-d1',
  })
  const flushDRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-d`)
  assert.equal(flushDRes?.outcome, 'paused_rate_limit')
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')

  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(item => item.eventId))
  assert.ok(dlqIds.has(a1.event.id), 'folded event a1 from coalesceRetryMap must be preserved in DLQ')
  assert.ok(dlqIds.has(a2.event.id), 'leader event a2 from coalesceRetryMap must be preserved in DLQ')
  assert.ok(dlqIds.has(c1.event.id), 'buffered event c1 from coalesceMap must be preserved in DLQ')
  assert.ok(dlqIds.has(d1.event.id), 'trigger event d1 must be preserved in DLQ')
  assert.equal(dlqIds.has(b1.event.id), false, 'already targetAccepted event b1 must NOT be enqueued into DLQ')

  // b1's targetAccepted receipt must remain in pendingDeliveries for bookkeeping reconciliation!
  const pendingAfterCb = h.rt.events.router.listPendingDeliveries()
  assert.equal(pendingAfterCb.length, 1)
  assert.equal(pendingAfterCb[0].deliveryKey, kB1)
  assert.equal(pendingAfterCb[0].targetAccepted?.deliveryKey, kB1)

  // Clear ledger error and recover -> b1 reconciles without double-delivering!
  failB1Decision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const recB1 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recB1.deferred, 0)
  assert.equal(h.followups.length, 1, 'b1 bookkeeping recovery must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.ok(h.rt.events.ledger.readEvent(b1.event.id).decisions.some(d => d.deliveryKey === kB1 && d.outcome === 'delivered' && d.deduplicated === true))

  // --- Subcase B: saveWatches fails during circuit-break pauseWatch -> ZERO phantom DLQ or ledger decisions ---
  const w2 = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break saveWatches fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-cb-fail' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  const eBuf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb-fail', name: 'R4CBFail' },
    eventType: 'alert',
    entityKey: 'ent-fail',
    summary: 'Buffered before failed saveWatches',
    dedupeKey: 'pr4697-r4-fail-1',
  })
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  assert.throws(() => h.rt.events.router.pauseWatch(w2.id, 'rate_limit', { lastError: 'Rate limit' }))
  assert.equal(h.rt.events.router.getWatch(w2.id).status, 'active', 'watch must stay active when saveWatches fails')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.watchId === w2.id), false, 'failed saveWatches must NOT write phantom DLQ entries')
  assert.equal(h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'), false, 'failed saveWatches must NOT write phantom paused_rate_limit decisions')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'buffered coalesced item must stay intact when pauseWatch fails')

  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  // Clear w2's buffered item cleanly
  h.rt.events.router.deleteWatch(w2.id)

  // --- Subcase C: One-shot watch where recordDecision fails keeps targetAccepted receipt across completeWatch,
  //     and deliverNow DLQ persistence failure retains pending instead of writing terminal failed_dlq ---
  const wOnce = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot ledger fail watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r4-once-ledger' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  let failOnceLedger = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failOnceLedger && rec?.watchId === wOnce.id && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write error on one-shot')
    }
    return await origRecordDecision(rec, opts)
  }
  const onceEv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-once-ledger', name: 'R4OnceLedger' },
    eventType: 'ping',
    summary: 'One-shot event with ledger fail',
    dedupeKey: 'pr4697-r4-once-1',
  })
  const kOnce = h.rt.events.router.deliveryKeyOf(onceEv.event.id, wOnce.id, 'bot:b2')
  assert.equal(h.rt.events.router.getWatch(wOnce.id).status, 'completed')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOnce && p.targetAccepted?.deliveryKey === kOnce),
    'completeWatch must preserve targetAccepted pending receipt when recordDecision failed',
  )
  failOnceLedger = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'one-shot recovery must not double-deliver')
  assert.ok(h.rt.events.ledger.readEvent(onceEv.event.id).decisions.some(d => d.deliveryKey === kOnce && d.outcome === 'delivered' && d.deduplicated === true))

  // DLQ write failure on deliverToTarget error: must NOT record failed_dlq or remove pending!
  const wDlq = (await h.call('events-watch-save', {
    watch: {
      name: 'DLQ write failure watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r4-dlq-fail' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    if (opts?.toId === 'b2') throw new Error('Simulated delivery failure')
    return await origDeliver(opts)
  }
  const dlqEv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-dlq-fail', name: 'R4DlqFail' },
    eventType: 'ping',
    summary: 'Delivery + DLQ both fail',
    dedupeKey: 'pr4697-r4-dlq-1',
  })
  const kDlq = h.rt.events.router.deliveryKeyOf(dlqEv.event.id, wDlq.id, 'bot:b2')
  assert.equal(h.rt.events.ledger.readEvent(dlqEv.event.id).decisions.some(d => d.outcome === 'failed_dlq'), false, 'must NOT record terminal failed_dlq when DLQ write failed')
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDlq), 'pending entry must stay on disk when DLQ write failed')

  // Restore dead-letters.json + deliver -> recovery cleanly delivers or writes DLQ!
  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  h.rt.deliver = origDeliver
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDlq), false)
  assert.ok(h.rt.events.ledger.readEvent(dlqEv.event.id).decisions.some(d => d.deliveryKey === kDlq && d.outcome === 'delivered'))
})

// =============================================================================
// PR #4697 R5-1 (P1-1): drainDeferred preserves circuit-broken deferred events
// to DLQ (and retains them if DLQ write fails) instead of silently dropping them
// =============================================================================
test('PR4697-R5-1: drainDeferred preserves circuit-broken deferred events to DLQ and retains them on DLQ write failure while purging genuinely disabled/deleted watches', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wCb = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit-broken deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r5-defer-cb' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const e1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-cb', name: 'R5DeferCB' },
    eventType: 'alert',
    entityKey: 'ent-1',
    summary: 'Deferred circuit-break event #1',
    dedupeKey: 'pr4697-r5-cb-1',
  }, { nowMs: quietTs })
  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-cb', name: 'R5DeferCB' },
    eventType: 'alert',
    entityKey: 'ent-2',
    summary: 'Deferred circuit-break event #2',
    dedupeKey: 'pr4697-r5-cb-2',
  }, { nowMs: quietTs + 1_000 })
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2)

  // Block dead-letters.json so circuit-break pauseWatch persists watches.json (`paused`, `rate_limit`, v+1)
  // while preserveEventsOnCircuitBreak fails, leaving deferredQueue & pendingDeliveries intact!
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })

  h.rt.events.router.pauseWatch(wCb.id, 'rate_limit', { lastError: 'Rate limit exceeded', nowMs: quietTs + 2_000 })
  assert.equal(h.rt.events.router.getWatch(wCb.id).status, 'paused')
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2, 'pauseWatch must retain deferredQueue when DLQ write fails')

  // drainDeferred while dead-letters.json is STILL broken MUST retain both items instead of dropping them!
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2, 'drainDeferred must retain deferredQueue when DLQ preservation fails')
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCb.id).length, 2, 'drainDeferred must retain pendingDeliveries when DLQ preservation fails')

  // Restore dead-letters.json -> drainDeferred MUST now preserve both events to DLQ + record paused_rate_limit!
  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  const drainedCount = await h.rt.events.router.drainDeferred(morningTs + 1_000)
  assert.equal(drainedCount, 2)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCb.id).length, 0)
  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  assert.ok(dlqIds.has(e1.event.id), 'circuit-broken deferred event e1 must be preserved in DLQ by drainDeferred')
  assert.ok(dlqIds.has(e2.event.id), 'circuit-broken deferred event e2 must be preserved in DLQ by drainDeferred')
  assert.ok(h.rt.events.ledger.readEvent(e1.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'))
  assert.ok(h.rt.events.ledger.readEvent(e2.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'))

  // Subcase B: Genuinely disabled watch with deferred item (e.g. crash/reload before pending pruned)
  // is purged WITHOUT enqueuing into DLQ.
  const wDis = (await h.call('events-watch-save', {
    watch: {
      name: 'Manually disabled deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r5-defer-dis' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const e3 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-dis', name: 'R5DeferDis' },
    eventType: 'alert',
    entityKey: 'ent-3',
    summary: 'Deferred on manually disabled watch',
    dedupeKey: 'pr4697-r5-dis-1',
  }, { nowMs: quietTs })
  // Simulate persisted disabled watch while deferred pending remained on disk
  const watchesPath = join(h.home, 'events', 'watches.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const disRec = rawWatches.find(x => x.id === wDis.id)
  disRec.enabled = false
  disRec.status = 'disabled'
  disRec.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  await h.rt.events.router.drainDeferred(morningTs + 2_000)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wDis.id).length, 0)
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.eventId === e3.event.id), false, 'manually disabled watch must NOT enqueue into DLQ')
})

// =============================================================================
// PR #4697 R5-2 (P1-2): markContextHandedOff refuses injection when zero staged
// claims matched and only injects durably confirmed subset on partial match
// =============================================================================
test('PR4697-R5-2: markContextHandedOff returns false when zero staged claims match and eventsPreStep injects only durably confirmed items', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  await h.call('events-watch-save', {
    watch: {
      name: 'Silent context watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r5-ctx' }, fastPath: { coalesceMs: 0 } },
    },
  })

  // --- Subcase A: All staged claims released/purged during await next() ---
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-ctx', name: 'R5Ctx' },
    eventType: 'note',
    summary: 'Context note 1 (released mid-next)',
    dedupeKey: 'pr4697-r5-ctx-1',
  })
  const queuedBeforeA = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(queuedBeforeA.length, 1)
  const itemAId = queuedBeforeA[0].id
  // Direct API check: bogus claimId returns false
  assert.equal(h.rt.events.router.markContextHandedOff('b1', 'nonexistent-claim', [itemAId]), false)

  const userMsg = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
  const decA = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => {
    // Simulate concurrent claim release (e.g. reloadForLease -> reconcileContextClaims) during await next()!
    h.rt.events.router.releaseContextClaim('b1', null, [itemAId])
    return { kind: 'accept', messages: [userMsg] }
  })
  assert.equal(decA.messages.length, 1, 'eventsPreStep must NOT inject unconfirmed context item when claim was released during await next()')
  assert.equal(decA.messages[0], userMsg)

  // --- Subcase B: Partial match (1 of 2 staged items released during await next()) ---
  // itemA is still unclaimed in queue; enqueue itemB so both get staged in the same pre-step!
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-ctx', name: 'R5Ctx' },
    eventType: 'note',
    summary: 'Context note 2 (survives handoff)',
    dedupeKey: 'pr4697-r5-ctx-2',
  })
  const queuedBeforeB = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(queuedBeforeB.length, 2)
  const itemBId = queuedBeforeB.find(x => x.id !== itemAId).id

  const decB = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => {
    // Release ONLY itemA during await next(), leaving itemB staged under the current claimId!
    h.rt.events.router.releaseContextClaim('b1', null, [itemAId])
    return { kind: 'accept', messages: [userMsg] }
  })
  assert.equal(decB.messages.length, 2, 'eventsPreStep must inject ONLY the durably confirmed itemB, not released itemA')
  assert.equal(decB.messages[1].source?.contextId, itemBId)
  const afterB = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(afterB.find(x => x.id === itemBId)?.claims?.b1?.state, 'handed_off')
  assert.equal(afterB.find(x => x.id === itemAId)?.claims?.b1, undefined, 'released itemA must remain unclaimed (not falsely handed_off)')
})

// =============================================================================
// PR #4697 R5-3 (P2-3): deleteWatch, toggleWatch(false), saveWatch(disabled),
// and handleTargetRemoved preserve targetAccepted pending receipts
// =============================================================================
test('PR4697-R5-3: deleteWatch, toggleWatch, saveWatch(disabled), and handleTargetRemoved preserve targetAccepted pending receipts while pruning unaccepted entries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const origRecordDecision = h.rt.events.ledger.recordDecision
  const cases = [
    { label: 'deleteWatch', botId: 'b1', mutate: w => h.rt.events.router.deleteWatch(w.id) },
    { label: 'toggleWatch(false)', botId: 'b1', mutate: w => h.rt.events.router.toggleWatch(w.id, false) },
    { label: 'saveWatch(disabled)', botId: 'b1', mutate: w => h.rt.events.router.saveWatch({ ...w, enabled: false }, { isUser: true }) },
    { label: 'handleTargetRemoved', botId: 'b3', mutate: () => h.rt.events.router.handleTargetRemoved('bot', 'b3') },
  ]

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i]
    const sourceId = `r5-p23-${i}`
    const w = (await h.call('events-watch-save', {
      watch: {
        name: `P2-3 ${c.label} watch`,
        kind: 'push',
        target: { kind: 'bot', botId: c.botId },
        config: { match: { sourceId }, fastPath: { coalesceMs: 60_000 } },
      },
    })).value.watch

    // 1) Accepted event: flush delivers to target, stamps targetAccepted, then recordDecision fails!
    const accEv = await h.rt.events.acceptEvent({
      source: { kind: 'api', id: sourceId, name: c.label },
      eventType: 'ping',
      entityKey: `acc-${i}`,
      summary: `Accepted event for ${c.label}`,
      dedupeKey: `pr4697-r5-p23-acc-${i}`,
    })
    const kAcc = h.rt.events.router.deliveryKeyOf(accEv.event.id, w.id, `bot:${c.botId}`)
    let failAccDecision = true
    h.rt.events.ledger.recordDecision = async (rec, opts) => {
      if (failAccDecision && rec?.deliveryKey === kAcc && rec?.outcome === 'delivered') {
        throw new Error(`EIO: transient ledger failure for ${c.label}`)
      }
      return await origRecordDecision(rec, opts)
    }
    const flushRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000acc-${i}`)
    assert.equal(flushRes?.bookkeepingComplete, false)
    h.rt.events.ledger.recordDecision = origRecordDecision

    // 2) Unaccepted event: sits buffered in coalesceMap/pendingDeliveries with NO targetAccepted.
    const unaccEv = await h.rt.events.acceptEvent({
      source: { kind: 'api', id: sourceId, name: c.label },
      eventType: 'ping',
      entityKey: `unacc-${i}`,
      summary: `Unaccepted buffered event for ${c.label}`,
      dedupeKey: `pr4697-r5-p23-unacc-${i}`,
    })
    const kUnacc = h.rt.events.router.deliveryKeyOf(unaccEv.event.id, w.id, `bot:${c.botId}`)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAcc), true)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kUnacc), true)

    const followupsBefore = h.followups.length

    // Mutate watch lifecycle (delete / toggle off / save disabled / target removed)
    c.mutate(w)

    const afterMutate = h.rt.events.router.listPendingDeliveries()
    assert.equal(afterMutate.some(p => p.deliveryKey === kUnacc), false, `${c.label} must prune unaccepted pending entry`)
    const keptAcc = afterMutate.find(p => p.deliveryKey === kAcc)
    assert.ok(keptAcc, `${c.label} must preserve targetAccepted pending receipt`)
    assert.equal(keptAcc.kind, 'immediate')
    assert.equal(keptAcc.coalesceKey, undefined)
    assert.equal(keptAcc.targetAccepted?.deliveryKey, kAcc)

    // Recovery reconciles the confirmed receipt cleanly with ZERO duplicate delivery!
    failAccDecision = false
    const rec = await h.rt.events.router.recoverPendingDeliveries()
    assert.equal(rec.deferred, 0)
    assert.equal(h.followups.length, followupsBefore, `${c.label} recovery must NOT double-deliver`)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAcc), false)
    assert.ok(
      h.rt.events.ledger.readEvent(accEv.event.id).decisions.some(d => d.deliveryKey === kAcc && d.outcome === 'delivered' && d.deduplicated === true),
      `${c.label} must reconcile targetAccepted receipt as delivered (deduplicated: true)`,
    )
  }
})

// =============================================================================
// PR #4697 R6-1 (P1): turn/end does not strip causalChain before async
// agent/status='idle', preserving detectCausalLoop for session.idle watches
// =============================================================================
test('PR4697-R6-1: active session preserves causalChain across turn/end and async ticks until agent/status idle enforces detectCausalLoop then clears cleanly', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // Watch observes b2 becoming idle -> wakes b1
  const wIdle = (await h.call('events-watch-save', {
    watch: {
      name: 'Session idle b2->b1 loop watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['idle'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Start active turn on b2 triggered by causalChain containing b1
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] wake from b1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_upstream_idle',
      causalChain: { hopCount: 1, watchIds: ['w_upstream_idle'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])

  // 2) turn/end fires, followed by async microtask + macrotask ticks BEFORE agent/status='idle'
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await Promise.resolve()
  await new Promise(resolve => setImmediate(resolve))
  const midTeardownChain = h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' })
  assert.ok(midTeardownChain, 'causalChain must survive turn/end async teardown while session is still active')
  assert.ok(midTeardownChain.botIds.includes('b1'))

  // 3) Async teardown completes and emits agent/status='idle' -> session.idle MUST observe chain,
  //    enforce detectCausalLoop (pause wIdle, 0 wakes to b1), AND clear causalChain immediately!
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/status=idle must clear causalChain synchronously after reading it')

  const deadline = Date.now() + 2_000
  while (h.rt.events.router.getWatch(wIdle.id)?.status !== 'paused' && Date.now() < deadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.router.getWatch(wIdle.id).status, 'paused', 'session.idle watch must detect causal loop across async turn/end -> idle')
  assert.equal(h.rt.events.router.getWatch(wIdle.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0, 'looping session.idle must NOT wake b1')

  // 4) Resume wIdle and run a subsequent unrelated clean turn -> MUST NOT inherit prior causalChain!
  await h.call('events-watch-resume', { id: wIdle.id })
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: 'Fresh human turn' }],
    source: { kind: 'user' },
  }])
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await new Promise(resolve => setImmediate(resolve))
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })

  const wakeDeadline = Date.now() + 2_000
  while (h.followups.filter(f => f.sessionId === 'b1').length === 0 && Date.now() < wakeDeadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.router.getWatch(wIdle.id).status, 'active', 'unrelated clean turn must not inherit old causalChain')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 1, 'clean session.idle must deliver normally to b1')
})

// =============================================================================
// PR #4697 R6-2 (P2-1): drainDeferred records terminal skipped_stale_watch
// ledger decision before removing pending for inactive/deleted watches
// =============================================================================
test('PR4697-R6-2: drainDeferred records terminal skipped_stale_watch decision before removing pending for stale deferred items', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wStale = (await h.call('events-watch-save', {
    watch: {
      name: 'Stale deferred ledger watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r6-stale-defer' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const ev = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r6-stale-defer', name: 'R6StaleDefer' },
    eventType: 'alert',
    entityKey: 'ent-stale',
    summary: 'Deferred event on soon-disabled watch',
    dedupeKey: 'pr4697-r6-stale-1',
  }, { nowMs: quietTs })
  const dKey = h.rt.events.router.deliveryKeyOf(ev.event.id, wStale.id, 'bot:b1')

  // Simulate disabled watch on disk while deferred pending entry remained persisted
  const watchesPath = join(h.home, 'events', 'watches.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const rec = rawWatches.find(x => x.id === wStale.id)
  rec.enabled = false
  rec.status = 'disabled'
  rec.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // If recordDecision fails transiently, pending entry must be retained rather than silently dropped!
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failStaleDecision = true
  h.rt.events.ledger.recordDecision = async (d, opts) => {
    if (failStaleDecision && d?.deliveryKey === dKey && d?.outcome === 'skipped_stale_watch') {
      throw new Error('EIO: transient ledger failure on skipped_stale_watch')
    }
    return await origRecordDecision(d, opts)
  }
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), true, 'must retain pending entry when skipped_stale_watch decision write fails')
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1)

  // Clear ledger failure -> drainDeferred records skipped_stale_watch and removes pending!
  failStaleDecision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  await h.rt.events.router.drainDeferred(morningTs + 1_000)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), false)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.ok(
    h.rt.events.ledger.readEvent(ev.event.id).decisions.some(d => d.deliveryKey === dKey && d.outcome === 'skipped_stale_watch'),
    'drainDeferred must record terminal skipped_stale_watch ledger decision before removing pending',
  )
})

// =============================================================================
// PR #4697 R7-1 (P1-1): Circuit-broken watches preserve sibling immediate,
// planned, orphan, and concurrent in-flight deliveries to DLQ (never skipped_stale_watch)
// =============================================================================
test('PR4697-R7-1: circuit-break rate_limit preserves sibling immediate, planned, orphan, and concurrent in-flight deliveries to DLQ without skipped_stale_watch', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- Subcase A: Recovery with immediate + planned + orphan siblings when first hits rate_limit ---
  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Rate-limit sibling preservation watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-cb-sib' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch

  // Consume the 1/hour quota first
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-sib', name: 'R7CbSib' },
    eventType: 'alert',
    summary: 'Quota consumer #1',
    dedupeKey: 'pr4697-r7-e1',
  })
  assert.equal(h.followups.length, 1)

  const recordPlannedEv = async (label, dedupeKey) => {
    const id = h.rt.events.ledger.newEventId()
    const dKey = h.rt.events.router.deliveryKeyOf(id, w.id, 'bot:b1')
    const ev = await h.rt.events.ledger.recordEvent({
      id,
      source: { kind: 'api', id: 'r7-cb-sib', name: 'R7CbSib' },
      trust: 'external_untrusted',
      eventType: 'alert',
      summary: label,
      dedupeKey,
      deliveryPlan: [{
        deliveryKey: dKey,
        watchId: w.id,
        watchVersion: w.version,
        target: { kind: 'bot', botId: 'b1' },
        targetKey: 'bot:b1',
        mode: 'wake',
        isVirtual: false,
      }],
    })
    return { ev, dKey }
  }

  // e2 (immediate trigger), e3 (immediate sibling), e4 (planned sibling), e5 (ledger orphan with no pending row)
  const { ev: e2, dKey: k2 } = await recordPlannedEv('Immediate trigger E2', 'pr4697-r7-e2')
  const { ev: e3, dKey: k3 } = await recordPlannedEv('Immediate sibling E3', 'pr4697-r7-e3')
  const { ev: e4, dKey: k4 } = await recordPlannedEv('Planned sibling E4', 'pr4697-r7-e4')
  const { ev: e5, dKey: k5 } = await recordPlannedEv('Orphan planned E5', 'pr4697-r7-e5')

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const now = Date.now()
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: k2,
      kind: 'immediate',
      eventId: e2.id,
      event: e2,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: k3,
      kind: 'immediate',
      eventId: e3.id,
      event: e3,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: k4,
      kind: 'planned',
      eventId: e4.id,
      event: e4,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const rec = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec.deferred, 0)
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')
  assert.equal(h.rt.events.router.getWatch(w.id).pauseReason, 'rate_limit')
  assert.equal(h.followups.length, 1, 'rate-limited recovery must not deliver any extra events')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  for (const [label, evObj, dKey] of [
    ['E2 immediate trigger', e2, k2],
    ['E3 immediate sibling', e3, k3],
    ['E4 planned sibling', e4, k4],
    ['E5 orphan planned', e5, k5],
  ]) {
    assert.ok(dlqIds.has(evObj.id), `${label} must be preserved in DLQ`)
    const decisions = h.rt.events.ledger.readEvent(evObj.id).decisions
    assert.ok(
      decisions.some(d => d.deliveryKey === dKey && d.outcome === 'paused_rate_limit'),
      `${label} must record paused_rate_limit in ledger`,
    )
    assert.equal(
      decisions.some(d => d.deliveryKey === dKey && d.outcome === 'skipped_stale_watch'),
      false,
      `${label} must NEVER be dropped as skipped_stale_watch`,
    )
  }

  // --- Subcase B: Concurrent in-flight deliverNow protected during pauseWatch & preserved in Step 1 ---
  const wConc = (await h.call('events-watch-save', {
    watch: {
      name: 'Concurrent in-flight circuit-break watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r7-cb-conc' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent quota consumer',
    dedupeKey: 'pr4697-r7-conc-1',
  })

  const origQuery = h.rt.queryDeliveryStatus
  let concEntered = null
  const concReady = new Promise((resolve) => { concEntered = resolve })
  let releaseConc = null
  let gateArmed = true
  let gatedKey = null
  h.rt.queryDeliveryStatus = async (_sid, q) => {
    if (gateArmed && q?.idempotencyKey?.includes(wConc.id)) {
      gateArmed = false
      gatedKey = q.idempotencyKey
      concEntered()
      await new Promise((resolve) => { releaseConc = resolve })
    }
    return { status: 'not_found', consumed: false }
  }

  // Launch concurrent delivery (suspends inside deliverNow Step 0 before Step 1 while in inFlightDeliveries!)
  const concPromise = h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent in-flight event',
    dedupeKey: 'pr4697-r7-conc-2',
  })
  await concReady
  assert.ok(gatedKey)

  // Trigger rate_limit pause on the same watch while concPromise is still in-flight!
  const trigRes = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent rate-limit trigger',
    dedupeKey: 'pr4697-r7-conc-3',
  })
  assert.equal(h.rt.events.router.getWatch(wConc.id).status, 'paused')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedKey),
    'pauseWatch must preserve in-flight delivery pending record via effectiveKeepKeys',
  )

  // Unblock concPromise -> deliverNow Step 1 must preserve it to DLQ (`paused_rate_limit`) instead of skipped_stale_watch!
  releaseConc()
  const concRes = await concPromise
  h.rt.queryDeliveryStatus = origQuery

  const dlqIdsB = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  assert.ok(dlqIdsB.has(trigRes.event.id), 'trigger event must be in DLQ')
  assert.ok(dlqIdsB.has(concRes.event.id), 'concurrent in-flight event must be preserved in DLQ by deliverNow Step 1')
  const concDecisions = h.rt.events.ledger.readEvent(concRes.event.id).decisions
  assert.ok(concDecisions.some(d => d.deliveryKey === gatedKey && d.outcome === 'paused_rate_limit'))
  assert.equal(concDecisions.some(d => d.deliveryKey === gatedKey && d.outcome === 'skipped_stale_watch'), false)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedKey), false)
})

// =============================================================================
// PR #4697 R7-2 (P1-2): onAdopted while rt.hasLoaded() === false defers
// forceReload until onLoad so 1ms overdue coalesce timers never fire pre-load
// =============================================================================
test('PR4697-R7-2: onAdopted while rt.hasLoaded() is false does not arm overdue coalesce timers before onLoad completes', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r7-adopted-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r7-adopted-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + OVERDUE coalescing pending entry on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Overdue coalesced watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-adopted' }, fastPath: { coalesceMs: 50 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r7-adopted', name: 'R7Adopted' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-overdue',
    summary: 'Overdue coalesced event across cold start',
    dedupeKey: 'pr4697-r7-overdue-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  const pastMs = Date.now() - 60_000
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'coalescing',
    coalesceKey: `${w.id}\u0000ent-overdue`,
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    folded: [],
    foldedDeliveryKeys: [],
    dueAt: pastMs,
    createdAt: pastMs,
    updatedAt: pastMs,
  }], null, 2))
  await h1.dispose()

  // Boot a controlled cold host where onAdopted fires BEFORE state is loaded (`hasLoaded() === false`,
  // `botOf()` returns undefined until load completes!)
  const ctx = fakeContext()
  const delivered = []
  let loaded = false
  const adoptedListeners = []
  const loadListeners = []
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome },
    teamTools: [],
    warn: () => {},
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 1, serial: 1 }),
    hasLoaded: () => loaded,
    onAdopted: (fn) => { adoptedListeners.push(fn); return () => {} },
    onLoad: (fn) => { loadListeners.push(fn); return () => {} },
    botOf: id => (loaded ? team.bots[id] : undefined),
    chatOf: id => (loaded ? team.bots[id]?.sessionId : undefined),
    roomOf: id => (loaded ? team.rooms[id] : undefined),
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async () => ({ status: 'not_found', consumed: false }),
  }
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  // Fire onAdopted while hasLoaded() is STILL false and wait 60ms (far longer than 1ms overdue timer!)
  for (const fn of adoptedListeners) fn()
  await delay(60)
  assert.equal(rt.events.router.bufferStats().coalesceSize, 0, 'onAdopted pre-load must NOT arm 1ms coalesce timers before state loads')
  assert.equal(delivered.length, 0, 'must not attempt delivery before state is loaded')
  assert.equal(rt.events.router.listDeadLetters({ limit: 20 }).length, 0, 'overdue coalesced event must NOT fail into DLQ while botOf() is undefined')
  assert.equal(rt.events.router.listPendingDeliveries().length, 1, 'overdue coalesced pending entry must remain untouched until load')

  // Complete load -> onLoad triggers deferred forceReload + recovery and delivers cleanly!
  loaded = true
  for (const fn of loadListeners) fn()
  await rt.events.waitForRecovery()
  assert.equal(delivered.length, 1, 'overdue coalesced event must deliver cleanly once onLoad runs')
  assert.equal(rt.events.router.listDeadLetters({ limit: 20 }).length, 0)
  assert.equal(rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R7-3 (P1-3): Lease loss right before persistDeadLetters inside
// preserveEventsOnCircuitBreak writes ZERO phantom paused_* decisions & keeps buffers
// =============================================================================
test('PR4697-R7-3: lease loss before persistDeadLetters in preserveEventsOnCircuitBreak writes zero phantom ledger decisions and retains pending buffers', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break lease loss guard watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-cb-lease' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const eBuf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-lease', name: 'R7CbLease' },
    eventType: 'alert',
    entityKey: 'ent-lease-cb',
    summary: 'Buffered event during lease loss on DLQ write',
    dedupeKey: 'pr4697-r7-lease-cb-1',
  })
  const kBuf = h.rt.events.router.deliveryKeyOf(eBuf.event.id, w.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1)

  // Drop lease right AFTER saveWatches finishes (calls 1-4), so preserveEventsOnCircuitBreak
  // sees lease loss before/during persistDeadLetters (call 5)!
  const origTeamLease = h.rt.teamWriteLease
  const baseLease = origTeamLease()
  const liveToken = h.rt.events.leaseFence.sync({ forceReload: true })
  let leaseChecks = 0
  h.rt.teamWriteLease = () => {
    leaseChecks += 1
    if (leaseChecks >= 5) {
      return Object.freeze({ ...baseLease, serial: baseLease.serial + 77 })
    }
    return baseLease
  }

  h.rt.events.router.pauseWatch(w.id, 'rate_limit', { lastError: 'Rate limit exceeded', token: liveToken })
  h.rt.teamWriteLease = origTeamLease
  await delay(20)

  // ZERO DLQ entries, ZERO phantom paused_rate_limit decisions, AND pending/coalesce buffers stay intact!
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kBuf),
    false,
    'lost lease must NOT write DLQ entry',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'lost lease in preserveEventsOnCircuitBreak must NOT write phantom paused_rate_limit decision',
  )
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'coalesceMap must retain entry when DLQ preservation aborts on lease loss')
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kBuf),
    true,
    'pendingDeliveries must retain entry when DLQ preservation aborts on lease loss',
  )

  // Re-sync lease and recover -> now cleanly preserves to DLQ & records paused_rate_limit!
  h.rt.events.leaseFence.sync({ forceReload: true })
  await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-lease-cb`)
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kBuf),
    true,
    're-acquired lease must preserve buffered event to DLQ cleanly',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.deliveryKey === kBuf && d.outcome === 'paused_rate_limit'),
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kBuf), false)
})

// =============================================================================
// PR #4697 R8-1 (P1): pauseWatch enforces watchVersion fencing on in-memory
// coalesceMap / deferredQueue buffers so stale v1 events never enter v2 DLQ
// =============================================================================
test('PR4697-R8-1: pauseWatch fences stale watchVersion entries out of DLQ for edited active watches (coalesceMap & deferredQueue)', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: coalesceMap stale v1 (target b1) vs current v2 (target b2) ---
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'Edited coalesce watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-coal-ver' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  assert.equal(wCoal.version, 1)

  const eCoalV1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v1',
    summary: 'Stale v1 coalesced event targeting b1',
    dedupeKey: 'pr4697-r8-coal-v1',
  })
  // Edit active watch v1 -> v2 (retaining enabled: true, changing target b1 -> b2)
  const wCoalV2 = (await h.call('events-watch-save', {
    watch: {
      id: wCoal.id,
      name: 'Edited coalesce watch',
      kind: 'push',
      enabled: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r8-coal-ver' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  assert.equal(wCoalV2.version, 2)

  // Buffer a v2 event, consume the 1/hour quota with a v2 trigger, then trip rate_limit on a second v2 trigger
  const eCoalV2Buf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-buf',
    summary: 'Current v2 coalesced event targeting b2',
    dedupeKey: 'pr4697-r8-coal-v2-buf',
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-ok',
    summary: 'v2 quota consumer',
    dedupeKey: 'pr4697-r8-coal-v2-ok',
  })
  await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-v2-ok`)

  const eCoalV2Trip = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-trip',
    summary: 'v2 rate limit trigger',
    dedupeKey: 'pr4697-r8-coal-v2-trip',
  })
  const tripRes = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-v2-trip`)
  assert.equal(tripRes?.outcome, 'paused_rate_limit')

  const coalDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wCoal.id)
  assert.equal(
    coalDlq.some(d => d.eventId === eCoalV1.event.id),
    false,
    'stale v1 coalesced event targeting b1 MUST NOT be written into DLQ under edited v2 target b2',
  )
  const v2BufDlq = coalDlq.find(d => d.eventId === eCoalV2Buf.event.id)
  assert.ok(v2BufDlq, 'current v2 buffered coalesced event must be preserved in DLQ')
  assert.equal(v2BufDlq.target?.botId, 'b2')
  assert.ok(coalDlq.some(d => d.eventId === eCoalV2Trip.event.id), 'v2 trigger event must be preserved in DLQ')
  assert.ok(
    h.rt.events.ledger.readEvent(eCoalV1.event.id).decisions.some(d => d.outcome === 'skipped_stale_watch'),
    'stale v1 coalesced event must record terminal skipped_stale_watch',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCoal.id).length, 0)

  // --- Subcase B: deferredQueue stale v1 (target b1) vs current v2 (target b2) ---
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'Edited deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r8-def-ver' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const eDefV1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-def-ver', name: 'R8DefVer' },
    eventType: 'alert',
    entityKey: 'def-v1',
    summary: 'Stale v1 deferred event targeting b1',
    dedupeKey: 'pr4697-r8-def-v1',
  }, { nowMs: quietTs })
  await h.call('events-watch-save', {
    watch: {
      id: wDef.id,
      name: 'Edited deferred watch',
      kind: 'push',
      enabled: true,
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r8-def-ver' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })
  const eDefV2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-def-ver', name: 'R8DefVer' },
    eventType: 'alert',
    entityKey: 'def-v2',
    summary: 'Current v2 deferred event targeting b2',
    dedupeKey: 'pr4697-r8-def-v2',
  }, { nowMs: quietTs + 1_000 })

  h.rt.events.router.pauseWatch(wDef.id, 'rate_limit', { lastError: 'Rate limit exceeded', nowMs: quietTs + 2_000 })
  await delay(25)

  const defDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wDef.id)
  assert.equal(
    defDlq.some(d => d.eventId === eDefV1.event.id),
    false,
    'stale v1 deferred event targeting b1 MUST NOT be written into DLQ under edited v2 target b2',
  )
  const v2DefDlq = defDlq.find(d => d.eventId === eDefV2.event.id)
  assert.ok(v2DefDlq, 'current v2 deferred event must be preserved in DLQ')
  assert.equal(v2DefDlq.target?.botId, 'b2')
  assert.ok(
    h.rt.events.ledger.readEvent(eDefV1.event.id).decisions.some(d => d.outcome === 'skipped_stale_watch'),
    'stale v1 deferred event must record terminal skipped_stale_watch',
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wDef.id).length, 0)
})

// =============================================================================
// PR #4697 R8-2 (P2): deliverNow failed_dlq & delivery.overflow bookkeeping
// failures return bookkeepingComplete:false and retain pending without throwing
// =============================================================================
test('PR4697-R8-2: deliverNow failed_dlq ledger failure and delivery.overflow DLQ failure preserve pending with bookkeepingComplete:false', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const origDeliver = h.rt.deliver
  const origRecordDecision = h.rt.events.ledger.recordDecision

  // Subcase A: failed_dlq when recordDecision fails retains pending and returns bookkeepingComplete:false
  const wFail = (await h.call('events-watch-save', {
    watch: {
      name: 'Failed DLQ ledger fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-failed-dlq' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eFail = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-failed-dlq', name: 'R8FailDlq' },
    eventType: 'alert',
    entityKey: 'ent-fail-dlq',
    summary: 'Delivery error + failed_dlq ledger error',
    dedupeKey: 'pr4697-r8-fail-dlq-1',
  })
  const kFail = h.rt.events.router.deliveryKeyOf(eFail.event.id, wFail.id, 'bot:b1')

  h.rt.deliver = async () => { throw new Error('Simulated delivery failure') }
  let failFailedDlqDecision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failFailedDlqDecision && rec?.deliveryKey === kFail && rec?.outcome === 'failed_dlq') {
      throw new Error('EIO: ledger write failure on failed_dlq')
    }
    return await origRecordDecision(rec, opts)
  }
  const flushFailRes = await h.rt.events.router.flushCoalesced(`${wFail.id}\u0000ent-fail-dlq`)
  assert.equal(flushFailRes?.outcome, 'failed_dlq')
  assert.equal(flushFailRes?.bookkeepingComplete, false, 'failed_dlq ledger failure must return bookkeepingComplete:false')
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kFail),
    true,
    'pending entry must stay on disk when failed_dlq ledger write fails',
  )

  failFailedDlqDecision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  h.rt.deliver = origDeliver
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kFail), false)

  // Subcase B: delivery.overflow when dead-letters.json is blocked returns bookkeepingComplete:false
  // without throwing out of drainDeferred and without writing phantom paused_context_queue_full decision
  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'Overflow deferred context watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r8-ctx-overflow' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  await h.call('events-watch-save', {
    watch: {
      name: 'Context queue filler watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r8-ctx-fill' }, fastPath: { coalesceMs: 0, maxPerHour: 100 } },
    },
  })

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const eOv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-ctx-overflow', name: 'R8CtxOv' },
    eventType: 'note',
    entityKey: 'ov-1',
    summary: 'Deferred context event hitting overflow',
    dedupeKey: 'pr4697-r8-ov-1',
  }, { nowMs: quietTs })
  const kOv = h.rt.events.router.deliveryKeyOf(eOv.event.id, wCtx.id, 'bot:b2')

  // Fill bot:b2's contextQueue to its cap (default 50)
  for (let i = 0; i < 50; i += 1) {
    await h.rt.events.acceptEvent({
      source: { kind: 'api', id: 'r8-ctx-fill', name: 'R8CtxFill' },
      eventType: 'note',
      entityKey: `fill-${i}`,
      summary: `Fill context #${i}`,
      dedupeKey: `pr4697-r8-fill-${i}`,
    }, { nowMs: quietTs + 100 + i })
  }
  assert.equal(h.rt.events.router.listPendingContext('bot:b2').length, 50)

  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })

  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  // Must NOT throw out of drainDeferred!
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(
    h.rt.events.ledger.readEvent(eOv.event.id).decisions.some(d => d.outcome === 'paused_context_queue_full'),
    false,
    'failed DLQ persistence on context overflow must NOT record phantom paused_context_queue_full decision',
  )
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOv && p.kind === 'immediate'),
    true,
    'pending entry must be promoted to immediate and stay on disk when context overflow DLQ persistence fails',
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1, 'promoted overflow item must remain tracked as a deferred retry until DLQ write succeeds')

  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: morningTs + 1_000 })
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOv), false)
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kOv))
  assert.ok(h.rt.events.ledger.readEvent(eOv.event.id).decisions.some(d => d.deliveryKey === kOv && d.outcome === 'paused_context_queue_full'))
})

// =============================================================================
// PR #4697 R8-3 (P2): dispatchForWatch persists pending-deliveries BEFORE
// mutating deferredQueue or coalesceMap so disk errors leave zero phantom state
// =============================================================================
test('PR4697-R8-3: dispatchForWatch persists pending-deliveries before committing deferredQueue or coalesceMap state', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'Deferred persist-first watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r8-pf-def' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesce persist-first watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-pf-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  // Seed 1 valid coalescing window so we can ALSO verify fold-into-existing rollback safety
  const eExist = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-pf-coal', name: 'R8PfCoal' },
    eventType: 'alert',
    entityKey: 'ent-exist',
    summary: 'Existing valid coalescing event',
    dedupeKey: 'pr4697-r8-pf-exist',
  })
  const kExist = h.rt.events.router.deliveryKeyOf(eExist.event.id, wCoal.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1)

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const pendingBackup = readFileSync(pendingPath, 'utf8')
  rmSync(pendingPath, { recursive: true, force: true })
  mkdirSync(pendingPath, { recursive: true })

  // 1) Quiet-hours deferred upsertPending fails -> deferredQueue MUST stay empty!
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_def_fail', eventType: 'alert', entityKey: 'd1', summary: 'def fail', source: { kind: 'api', id: 'r8-pf-def' }, trust: 'external_untrusted' },
      wDef,
      { nowMs: quietTs },
    ),
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0, 'failed deferred upsertPending must not leave phantom deferredQueue entry')

  // 2) New coalesce window upsertPending fails -> coalesceMap MUST remain size 1 (no phantom new window or timer)!
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_coal_new_fail', eventType: 'alert', entityKey: 'ent-new', summary: 'coal new fail', source: { kind: 'api', id: 'r8-pf-coal' }, trust: 'external_untrusted' },
      wCoal,
    ),
  )
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'failed new coalescing upsertPending must not add phantom coalesceMap entry')

  // 3) Folding into existing coalesce window fails -> existing window MUST keep original deliveryKey & count === 1!
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_coal_fold_fail', eventType: 'alert', entityKey: 'ent-exist', summary: 'coal fold fail', source: { kind: 'api', id: 'r8-pf-coal' }, trust: 'external_untrusted' },
      wCoal,
    ),
  )

  rmSync(pendingPath, { recursive: true, force: true })
  writeFileSync(pendingPath, pendingBackup)
  // Flushing ent-exist must deliver ONLY eExist (count === 1, NOT the failed fold event!)
  const flushRes = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-exist`)
  assert.equal(flushRes?.outcome, 'delivered')
  assert.equal(h.followups.length, 1)
  assert.ok(h.rt.events.ledger.readEvent(eExist.event.id).decisions.some(d => d.deliveryKey === kExist && d.outcome === 'delivered'))
  assert.equal(JSON.stringify(h.followups[0].msg).includes('coal fold fail'), false, 'failed fold must not mutate existing coalesce window latestEvent')
})

// =============================================================================
// PR #4697 R8-4 (P2): recoverPendingDeliveries Phase 2 flushes a detached
// overdue coalescing entry directly without flushing an unrelated newer window
// =============================================================================
test('PR4697-R8-4: recoverPendingDeliveries flushes detached overdue coalescing entry without prematurely flushing newer window sharing coalesceKey', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Detached coalescing recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-detached' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-detached', name: 'R8Detached' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'shared-ent',
    summary: 'Older detached overdue event E1',
    dedupeKey: 'pr4697-r8-det-1',
  })
  const ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-detached', name: 'R8Detached' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'shared-ent',
    summary: 'Newer future open window event E2',
    dedupeKey: 'pr4697-r8-det-2',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(ev1.id, w.id, 'bot:b1')
  const k2 = h.rt.events.router.deliveryKeyOf(ev2.id, w.id, 'bot:b1')
  const cKey = `${w.id}\u0000shared-ent`
  const nowMs = Date.now()

  // Persist BOTH entries sharing coalesceKey: k1 is overdue, k2 is 60s in the future.
  // reloadForLease builds coalesceMap[cKey] -> k2, leaving k1 detached!
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([
    {
      deliveryKey: k1,
      kind: 'coalescing',
      coalesceKey: cKey,
      eventId: ev1.id,
      event: ev1,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      coalescedCount: 1,
      folded: [],
      foldedDeliveryKeys: [],
      dueAt: nowMs - 30_000,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    },
    {
      deliveryKey: k2,
      kind: 'coalescing',
      coalesceKey: cKey,
      eventId: ev2.id,
      event: ev2,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      coalescedCount: 1,
      folded: [],
      foldedDeliveryKeys: [],
      dueAt: nowMs + 60_000,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const rec = await h.rt.events.router.recoverPendingDeliveries({ nowMs })
  assert.equal(rec.recovered, 1)
  assert.equal(h.followups.length, 1, 'only detached overdue E1 must deliver; newer future E2 window must NOT be flushed early')
  assert.ok(JSON.stringify(h.followups[0].msg).includes('Older detached overdue event E1'))
  const remaining = h.rt.events.router.listPendingDeliveries()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].deliveryKey, k2, 'newer future coalescing window E2 must remain untouched in pendingDeliveries')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'newer future coalescing window E2 must remain armed in coalesceMap')
})

// =============================================================================
// PR #4697 R8-5 (P2 + hardening): part_switch try/finally cleanup, roomOwners
// watchdog pruning, GitHub non-array 200 & overflow trackedAt preservation,
// stuck gen-N recoveryInFlight unwind cap, and agent/disposed live-agent guard
// =============================================================================
test('PR4697-R8-5: internal part_switch try/finally, roomOwners pruning, GitHub overflow trackedAt/non-array guard, stuck recovery unwind cap, and agent/disposed live-agent guard', async (t) => {
  // --- 1) internal.js: part_switch try/finally cleanup + rt.roomOwners pruning ---
  const h = createHost(t)
  await h.rt.load()
  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'R8 internal watchdog',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b2' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Seed a session watch for part_switch so onSessionSignal tries to dispatch & throws
  await h.call('events-watch-save', {
    watch: {
      name: 'Part switch watcher',
      kind: 'session',
      target: { kind: 'bot', botId: 'b2' },
      config: { botId: 'b1', events: ['part_switch'], fastPath: { coalesceMs: 0 } },
    },
  })

  const t0 = Date.now()
  const oldChat = h.rt.chatOf('b1')
  // Baseline knownChatSessions before switching b1's chat session
  await h.rt.events.internal.onStateSaved({ nowMs: t0 })
  h.rt.events.internal.onSessionEvent({ session: { id: oldChat }, event: { type: 'turn/start' }, nowMs: t0 })
  await h.runPreStep(oldChat, [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] active turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_part_err',
      causalChain: { hopCount: 1, watchIds: ['w_part_err'], botIds: ['b2', 'b1'], roomIds: [] },
    },
  }])
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: oldChat, botId: 'b1' }))

  // Switch b1's chat session and force recordEvent to throw inside onSessionSignal('part_switch')
  const newChat = `${oldChat}_p2`
  h.rt.state.bots.b1.sessionId = newChat
  h.rt.chatOwners.set(newChat, 'b1')
  const origRecordEvent = h.rt.events.ledger.recordEvent
  h.rt.events.ledger.recordEvent = async () => { throw new Error('Simulated part_switch ledger error') }
  await assert.rejects(() => h.rt.events.internal.onStateSaved({ nowMs: t0 + 1_000 }))
  h.rt.events.ledger.recordEvent = origRecordEvent

  // Even after onSessionSignal threw, oldChat MUST be purged from causal chain AND activeSessions!
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: oldChat, botId: 'b1' }), null, 'part_switch finally must still clear old session causal chain')
  const wdAfterPartErr = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdAfterPartErr.emitted, 0, 'part_switch finally must still delete old session from activeSessions')

  // rt.roomOwners tracking + deleted-room pruning
  h.rt.roomOwners = new Map([['room_sess_r1', 'r1']])
  h.rt.events.internal.onSessionEvent({ session: { id: 'room_sess_r1' }, event: { type: 'turn/start' }, nowMs: t0 })
  delete h.rt.state.rooms.r1
  h.rt.roomOwners.delete('room_sess_r1')
  const wdAfterRoomDel = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdAfterRoomDel.emitted, 0, 'watchdog must prune activeSessions entry whose room was recorded via rt.roomOwners and later deleted')

  // --- 2) agent/disposed live-agent ownership check ---
  const liveAgentObj = { id: 'b2', tag: 'live-new' }
  const staleAgentObj = { id: 'b2', tag: 'stale-old' }
  const agentsMap = new Map([['b2', liveAgentObj]])
  const origCtxGet = h.ctx.get
  h.ctx.get = key => (key === 'agents' ? agentsMap : origCtxGet?.(key))
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] new live agent turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_live_agent',
      causalChain: { hopCount: 1, watchIds: ['w_live_agent'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  h.ctx.emit('agent/disposed', { agent: staleAgentObj })
  assert.ok(
    h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }),
    'agent/disposed for a stale replaced agent instance must NOT clear the new live agent causal chain',
  )
  h.ctx.emit('agent/disposed', { agent: liveAgentObj })
  assert.equal(
    h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }),
    null,
    'agent/disposed for the current live agent instance MUST clear causal chain',
  )
  h.ctx.get = origCtxGet

  // --- 3) probes.js: GitHub non-array 200 & overflow detail check must not bump trackedAt ahead of page-1 PRs ---
  let ghMode = '304-with-overflow-update'
  let detailHits = 0
  let nonArrayHits = 0
  const { baseUrl: ghR8Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      if (ghMode === 'non-array-200') {
        nonArrayHits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'unexpected object payload' }))
        return
      }
      res.writeHead(304, { ETag: '"etag-open-v1"' })
      res.end()
      return
    }
    if (s.includes('/pulls/3')) {
      detailHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"pr3-v2"' })
      res.end(JSON.stringify({
        number: 3,
        title: 'Overflow C updated title',
        state: 'open',
        merged: false,
        draft: false,
        head: { sha: 'c2' },
        html_url: 'https://github.com/acme/r8-repo/pull/3',
        user: { login: 'carol' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hGh = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hGh.rt.load()
  const ghWatch = (await hGh.call('events-watch-save', {
    watch: {
      name: 'GH R8 overflow & non-array watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r8-repo',
        apiBase: ghR8Url,
        watch: ['pr_state'],
        maxPrs: 2,
        tokenSecret: '',
        fastPath: { coalesceMs: 0 },
      },
    },
  })).value.watch
  // Seed legacy pre-openPageTracked runtime state: PR 1 & 2 on page 1 (trackedAt 2000/1900),
  // PR 3 as overflow (trackedAt 1000, onOpenPage: false).
  const rtStatePath = join(hGh.home, 'events', 'runtime', `${ghWatch.id}.json`)
  mkdirSync(join(hGh.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtStatePath, JSON.stringify({
    baselined: true,
    etags: { pulls: '"etag-open-v1"' },
    trackedPrs: {
      '1': { number: 1, title: 'Page1 A', state: 'open', merged: false, draft: false, headSha: 'a1', url: 'https://github.com/acme/r8-repo/pull/1', author: 'alice', actor: 'alice', trackedAt: 2000 },
      '2': { number: 2, title: 'Page1 B', state: 'open', merged: false, draft: false, headSha: 'b1', url: 'https://github.com/acme/r8-repo/pull/2', author: 'bob', actor: 'bob', trackedAt: 1900 },
      '3': { number: 3, title: 'Overflow C', state: 'open', merged: false, draft: false, headSha: 'c1', url: 'https://github.com/acme/r8-repo/pull/3', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: false },
    },
  }, null, 2))
  // Poll 1: 304 on open-list + 200 on overflow PR #3 -> PR #3 updates title & preserves trackedAt=1000!
  await hGh.rt.events.probes.pollWatch(ghWatch.id, { nowMs: 50_000 })
  assert.equal(detailHits, 1, 'overflow PR #3 detail endpoint must have been fetched on 304')
  const afterPoll1 = JSON.parse(readFileSync(rtStatePath, 'utf8'))
  assert.equal(afterPoll1.trackedPrs['3'].title, 'Overflow C updated title')
  assert.equal(afterPoll1.trackedPrs['3'].trackedAt, 1000, 'overflow detail check must preserve prior trackedAt instead of overtaking page-1 PRs')
  assert.equal(afterPoll1.trackedPrs['3'].onOpenPage, false)

  // Poll 2: unexpected non-array 200 payload -> MUST preserve all 3 trackedPrs without false-closing!
  ghMode = 'non-array-200'
  const resNonArr = await hGh.rt.events.probes.pollWatch(ghWatch.id, { nowMs: 60_000 })
  assert.equal(nonArrayHits, 1)
  assert.equal(resNonArr.emitted, 0, 'non-array 200 response must not emit false closed/merged events')
  const afterPoll2 = JSON.parse(readFileSync(rtStatePath, 'utf8'))
  assert.deepEqual(Object.keys(afterPoll2.trackedPrs).sort(), ['1', '2', '3'])

  // --- 4) index.js: stuck gen-N recoveryInFlight cannot permanently wedge gen N+1 takeover ---
  const h2 = createHost(t, { eventsConfig: { staleRecoveryUnwindMs: 30 } })
  await h2.rt.load()
  const wStuck = (await h2.call('events-watch-save', {
    watch: {
      name: 'Stuck gen recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-stuck-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evStuck = await h2.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-stuck-rec', name: 'R8Stuck' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Pending event across stuck gen-N recovery',
    dedupeKey: 'pr4697-r8-stuck-1',
  })
  const kStuck = h2.rt.events.router.deliveryKeyOf(evStuck.id, wStuck.id, 'bot:b1')
  writeFileSync(join(h2.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kStuck,
    kind: 'immediate',
    eventId: evStuck.id,
    event: evStuck,
    watchId: wStuck.id,
    watchVersion: wStuck.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))

  let queryCalls = 0
  let releaseNever = null
  const origQuery2 = h2.rt.queryDeliveryStatus
  h2.rt.queryDeliveryStatus = async () => {
    queryCalls += 1
    if (queryCalls === 1) {
      // Simulate permanently hung gen-1 recovery query
      return await new Promise((resolve) => { releaseNever = () => resolve({ status: 'not_found', consumed: false }) })
    }
    return { status: 'not_found', consumed: false }
  }
  t.after(() => { releaseNever?.() })

  // Trigger gen-1 takeover (starts hung recovery)
  const gen1 = h2.rt.events.leaseGeneration()
  h2.rt.events.syncLease({ forceReload: true })
  assert.equal(h2.rt.events.leaseGeneration(), gen1 + 1)
  await delay(15)
  assert.equal(queryCalls, 1, 'gen-1 recovery must have started and blocked on hung queryDeliveryStatus')

  // Trigger gen-2 takeover -> bounded staleRecoveryUnwindMs (30ms) MUST allow gen-2 to proceed and deliver!
  const tStart = Date.now()
  h2.rt.events.syncLease({ forceReload: true })
  assert.equal(h2.rt.events.leaseGeneration(), gen1 + 2)
  await h2.rt.events.waitForRecovery()
  const elapsed = Date.now() - tStart
  h2.rt.queryDeliveryStatus = origQuery2
  assert.ok(elapsed < 2_000, `gen-2 recovery must not hang behind stuck gen-1 (took ${elapsed}ms)`)
  assert.equal(h2.followups.length, 1, 'gen-2 recovery must deliver pending event despite stuck gen-1')
  assert.equal(h2.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R9-1 (P1): pauseWatch circuit-break keeps already-attempted and
// contextQueue/notifyAlerts deliveries out of DLQ so recovery reconciles them
// via Step 0 checkTargetAlreadyAccepted without double-delivery
// =============================================================================
test('PR4697-R9-1: pauseWatch circuit-break keeps attemptedSessionIds and contextQueue/notifyAlerts deliveries out of DLQ for idempotent Step 0 reconciliation', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: pending entry with attemptedSessionIds (unsettled wake attempt) ---
  const wWake = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 attempted wake watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r9-attempt' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch
  const evAttempt = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-attempt', name: 'R9Attempt' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-attempt',
    summary: 'Wake event already handed to target before crash',
    dedupeKey: 'pr4697-r9-attempt-1',
  })
  const kAttempt = h.rt.events.router.deliveryKeyOf(evAttempt.id, wWake.id, 'bot:b1')
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kAttempt,
    kind: 'immediate',
    eventId: evAttempt.id,
    event: evAttempt,
    watchId: wWake.id,
    watchVersion: wWake.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    attemptedSessionIds: ['b1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Circuit-break wWake via pauseWatch -> MUST keep kAttempt out of DLQ!
  h.rt.events.router.pauseWatch(wWake.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await delay(20)
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kAttempt),
    false,
    'pending entry with attemptedSessionIds must NOT be swept into DLQ on circuit-break pauseWatch',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(evAttempt.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'pending entry with attemptedSessionIds must NOT record paused_rate_limit before Step 0 reconciliation',
  )
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAttempt),
    true,
    'pending entry with attemptedSessionIds must remain in pendingDeliveries for Step 0 reconciliation',
  )

  // Recovery queries target status -> target confirms delivered -> reconciles without double-delivery!
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kAttempt
      ? { status: 'delivered', consumed: true }
      : { status: 'not_found', consumed: false }
  )
  const recWake = await h.rt.events.router.recoverPendingDeliveries()
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recWake.deferred, 0)
  assert.equal(h.followups.length, 0, 'Step 0 reconciliation must NOT double-deliver kAttempt')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kAttempt), false)
  assert.ok(
    h.rt.events.ledger.readEvent(evAttempt.id).decisions.some(d => d.deliveryKey === kAttempt && d.outcome === 'delivered' && d.deduplicated === true),
    'kAttempt must reconcile as delivered (deduplicated) instead of DLQ',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAttempt), false)

  // --- Subcase B: pending entries already durable in contextQueue or notifyAlerts (without targetAccepted) ---
  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 context queued watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r9-ctx-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wNotif = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 notify alert watch',
      kind: 'push',
      mode: 'notify',
      target: null,
      config: { match: { sourceId: 'r9-notif-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Fail recordDecision right after delivery to contextQueue / notifyAlerts so items are durable
  // in context-queue.json & notify-alerts.json, then clear targetAccepted on disk to simulate
  // a crash between target write and markPendingTargetAccepted!
  const origRecordDecision = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.outcome === 'context_queued' || rec?.outcome === 'notified') {
      throw new Error('Simulated crash before ledger decision')
    }
    return await origRecordDecision(rec, opts)
  }
  const eCtx = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r9-ctx-rec', name: 'R9CtxRec' },
    eventType: 'note',
    summary: 'Context event durable before markPendingTargetAccepted',
    dedupeKey: 'pr4697-r9-ctx-1',
  })
  const eNotif = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r9-notif-rec', name: 'R9NotifRec' },
    eventType: 'note',
    summary: 'Notify event durable before markPendingTargetAccepted',
    dedupeKey: 'pr4697-r9-notif-1',
  })
  h.rt.events.ledger.recordDecision = origRecordDecision

  const kCtx = h.rt.events.router.deliveryKeyOf(eCtx.event.id, wCtx.id, 'bot:b2')
  const kNotif = h.rt.events.router.deliveryKeyOf(eNotif.event.id, wNotif.id, 'user')
  // Strip targetAccepted from pending-deliveries.json to simulate crash BEFORE markPendingTargetAccepted
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const stripped = JSON.parse(readFileSync(pendingPath, 'utf8')).map((item) => {
    const copy = { ...item }
    delete copy.targetAccepted
    return copy
  })
  writeFileSync(pendingPath, JSON.stringify(stripped, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  h.rt.events.router.pauseWatch(wCtx.id, 'context_queue_full', { lastError: 'Context queue full' })
  h.rt.events.router.pauseWatch(wNotif.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await delay(20)

  const dlqKeys = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.deliveryKey))
  assert.equal(dlqKeys.has(kCtx), false, 'contextQueue-durable delivery must NOT be dead-lettered by pauseWatch')
  assert.equal(dlqKeys.has(kNotif), false, 'notifyAlerts-durable delivery must NOT be dead-lettered by pauseWatch')
  const keptPendingKeys = new Set(h.rt.events.router.listPendingDeliveries().map(p => p.deliveryKey))
  assert.ok(keptPendingKeys.has(kCtx), 'kCtx must stay pending for Step 0 reconciliation')
  assert.ok(keptPendingKeys.has(kNotif), 'kNotif must stay pending for Step 0 reconciliation')

  const recBoth = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recBoth.deferred, 0)
  assert.ok(h.rt.events.ledger.readEvent(eCtx.event.id).decisions.some(d => d.deliveryKey === kCtx && d.outcome === 'context_queued' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(eNotif.event.id).decisions.some(d => d.deliveryKey === kNotif && d.outcome === 'notified' && d.deduplicated === true))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R9-2 (P2s): dispatchPlanEntry principal-denial one-shot completion,
// claimed one-shot recovery sweep across private Bot shard, and
// onPausedTrailingEvent fan-out to non-paused matching push watches
// =============================================================================
test('PR4697-R9-2: dispatchPlanEntry principal-denial completes claimed one-shot, private-shard claimed one-shot sweep finalizes, and onPausedTrailingEvent fans out to matching push watches', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) dispatchPlanEntry principal-denial completes claimed one-shot watch ---
  const wOnceDenied = (await h.call('events-watch-save', {
    watch: {
      name: 'Claimed one-shot principal denied',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r9-once-deny' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evDeny = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-once-deny', name: 'R9OnceDeny' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Revoked principal planned event',
    dedupeKey: 'pr4697-r9-deny-1',
    meta: { principalScoped: true, keyId: 'revoked_key_r9' },
  })
  const kDeny = h.rt.events.router.deliveryKeyOf(evDeny.id, wOnceDenied.id, 'bot:b1')
  const watchesPath = join(h.home, 'events', 'watches.json')
  const wList1 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const denyRec = wList1.find(w => w.id === wOnceDenied.id)
  denyRec.enabled = false
  denyRec.status = 'claimed'
  denyRec.claimedDeliveryKey = kDeny
  writeFileSync(watchesPath, JSON.stringify(wList1, null, 2))
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kDeny,
    kind: 'planned',
    eventId: evDeny.id,
    event: evDeny,
    watchId: wOnceDenied.id,
    watchVersion: denyRec.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.apiPrincipalByKeyId = () => null
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.getWatch(wOnceDenied.id).status, 'completed', 'claimed one-shot denied by principal in dispatchPlanEntry must finalize to completed')
  assert.ok(h.rt.events.ledger.readEvent(evDeny.id).decisions.some(d => d.deliveryKey === kDeny && d.outcome === 'denied_source_scope'))
  delete h.rt.apiPrincipalByKeyId

  // --- 2) claimed one-shot recovery sweep finds terminal decision in private Bot shard when target=user & createdBy=user ---
  h.rt.state.bots.bPriv = {
    id: 'bPriv',
    name: 'PrivateBot',
    sessionId: 'bPriv',
    private: true,
    workspace: h.workRoot,
  }
  const wPrivSweep = (await h.call('events-watch-save', {
    watch: {
      name: 'User one-shot with private shard decision',
      kind: 'push',
      once: true,
      mode: 'notify',
      target: null,
      config: { match: { sourceId: 'r9-priv-sweep' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-priv-sweep', name: 'R9PrivSweep' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Private shard event for user one-shot watch',
    dedupeKey: 'pr4697-r9-priv-sweep-1',
    privateBotId: 'bPriv',
  }, { privateBotId: 'bPriv' })
  const kPriv = h.rt.events.router.deliveryKeyOf(evPriv.id, wPrivSweep.id, 'user')
  await h.rt.events.ledger.recordDecision({
    eventId: evPriv.id,
    deliveryKey: kPriv,
    watchId: wPrivSweep.id,
    subId: wPrivSweep.id,
    outcome: 'notified',
    target: { kind: 'user' },
  }, { privateBotId: 'bPriv' })
  const wList2 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const privRec = wList2.find(w => w.id === wPrivSweep.id)
  privRec.enabled = false
  privRec.status = 'claimed'
  privRec.claimedDeliveryKey = kPriv
  writeFileSync(watchesPath, JSON.stringify(wList2, null, 2))
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), '[]\n')
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.getWatch(wPrivSweep.id).status, 'completed', 'claimed one-shot recovery sweep must check private Bot shards when privId is undefined')

  // --- 3) onPausedTrailingEvent fans out trailing polled events to independent enabled push watches ---
  const { baseUrl: ghR9Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        merged_at: '2026-12-26T10:00:00Z',
        draft: false,
        head: { sha: `s${n}` },
        html_url: `https://github.com/acme/r9-fanout/pull/${n}`,
        user: { login: 'dev' },
        merged_by: { login: 'dev' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hFan = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hFan.rt.load()
  const wGhSrc = (await hFan.call('events-watch-save', {
    watch: {
      name: 'GH source watch (maxPerHour=1)',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r9-fanout',
        apiBase: ghR9Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await hFan.call('events-watch-save', {
    watch: {
      name: 'Independent push fan-out watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wGhSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })

  // Seed baseline with 3 open PRs; next poll closes all 3 in one batch!
  const rtStatePath = join(hFan.home, 'events', 'runtime', `${wGhSrc.id}.json`)
  mkdirSync(join(hFan.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtStatePath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '10': { number: 10, title: 'PR 10', state: 'open', merged: false, draft: false, headSha: 's10', url: 'https://github.com/acme/r9-fanout/pull/10', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '11': { number: 11, title: 'PR 11', state: 'open', merged: false, draft: false, headSha: 's11', url: 'https://github.com/acme/r9-fanout/pull/11', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '12': { number: 12, title: 'PR 12', state: 'open', merged: false, draft: false, headSha: 's12', url: 'https://github.com/acme/r9-fanout/pull/12', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  const b2Before = hFan.followups.filter(f => f.sessionId === 'b2').length
  await hFan.rt.events.probes.pollWatch(wGhSrc.id, { nowMs: Date.now() })
  assert.equal(hFan.rt.events.router.getWatch(wGhSrc.id).status, 'paused', 'source watch must pause on rate_limit after PR 10 & PR 11')
  const ghDlq = hFan.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wGhSrc.id)
  assert.equal(ghDlq.length, 2, 'PR 11 (trigger) and PR 12 (trailing) must both be in source watch DLQ')
  const b2After = hFan.followups.filter(f => f.sessionId === 'b2').length
  assert.equal(b2After - b2Before, 3, 'independent push watch must receive ALL 3 PR events including trailing PR 12 after source watch paused')
})

// =============================================================================
// PR #4697 R10-1 (Both P1s in flushCoalescedEntry):
//  (a) deleted watch with unaccepted attemptedSessionIds settles cleanly to
//      skipped_stale_watch without throwing on liveWatch.mode or looping
//  (b) revoked/narrowed API principal on coalesced retry with unaccepted
//      attemptedSessionIds rejects with denied_source_scope instead of delivering
// =============================================================================
test('PR4697-R10-1: flushCoalescedEntry with unaccepted attemptedSessionIds settles cleanly on deleted watch and enforces revoked principal recoveryAccess', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: deleted coalescing watch with unaccepted attemptedSessionIds ---
  const wDel = (await h.call('events-watch-save', {
    watch: {
      name: 'Deleted coalesced attempt watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r10-del-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eFold = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-del-coal', name: 'R10Del' },
    eventType: 'alert',
    entityKey: 'ent-del',
    summary: 'Folded event before watch delete',
    dedupeKey: 'pr4697-r10-del-1',
  })
  const eLead = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-del-coal', name: 'R10Del' },
    eventType: 'alert',
    entityKey: 'ent-del',
    summary: 'Leader event before watch delete',
    dedupeKey: 'pr4697-r10-del-2',
  })
  const kFold = h.rt.events.router.deliveryKeyOf(eFold.event.id, wDel.id, 'bot:b1')
  const kLead = h.rt.events.router.deliveryKeyOf(eLead.event.id, wDel.id, 'bot:b1')

  // Simulate an unsettled prior attempt (attemptedSessionIds set on disk, target status = claimed initially -> enters coalesceRetryMap)
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const rawPendingA = JSON.parse(readFileSync(pendingPath, 'utf8'))
  const recA = rawPendingA.find(p => p.deliveryKey === kLead)
  recA.attemptedSessionIds = ['b1']
  writeFileSync(pendingPath, JSON.stringify(rawPendingA, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const origQuery = h.rt.queryDeliveryStatus
  let queryMode = 'claimed'
  h.rt.queryDeliveryStatus = async () => (
    queryMode === 'claimed'
      ? { status: 'claimed', consumed: false }
      : { status: 'not_found', consumed: false }
  )
  const firstRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 120_000 })
  assert.ok(firstRec.deferred >= 1, 'claimed target status must defer and keep entry in coalesceRetryMap')

  // Now delete the watch while kLead is in coalesceRetryMap with attemptedSessionIds,
  // then target confirms not_found -> recoverPendingDeliveries MUST settle to skipped_stale_watch (NO throw, NO loop)!
  h.rt.events.router.deleteWatch(wDel.id)
  queryMode = 'not_found'
  const recDel = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 240_000 })
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recDel.deferred, 0, 'deleted watch with unaccepted attemptedSessionIds must not loop or remain deferred')
  assert.equal(h.followups.length, 0, 'deleted watch must not deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kLead), false)
  assert.ok(h.rt.events.ledger.readEvent(eLead.event.id).decisions.some(d => d.deliveryKey === kLead && d.outcome === 'skipped_stale_watch'))
  assert.ok(h.rt.events.ledger.readEvent(eFold.event.id).decisions.some(d => d.deliveryKey === kFold && d.outcome === 'skipped_stale_watch'))

  // --- Subcase B: revoked API principal on coalescing retry with unaccepted attemptedSessionIds ---
  const wPrin = (await h.call('events-watch-save', {
    watch: {
      name: 'Revoked principal coalesced retry watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r10-revoked-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  let principalActive = true
  h.rt.apiPrincipalByKeyId = keyId => (
    keyId === 'key_r10_revokable' && principalActive
      ? { keyId, hasScope: () => true, canAccessBot: () => true }
      : null
  )
  const ePrin = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-revoked-coal', name: 'R10Revoked' },
    eventType: 'alert',
    entityKey: 'ent-prin',
    summary: 'Principal-scoped coalesced event',
    dedupeKey: 'pr4697-r10-prin-1',
    meta: { principalScoped: true, keyId: 'key_r10_revokable' },
  })
  const kPrin = h.rt.events.router.deliveryKeyOf(ePrin.event.id, wPrin.id, 'bot:b2')
  // Stamp attemptedSessionIds (simulating unsettled prior attempt where target did NOT accept)
  const rawPendingB = JSON.parse(readFileSync(pendingPath, 'utf8'))
  const recB = rawPendingB.find(p => p.deliveryKey === kPrin)
  recB.attemptedSessionIds = ['b2']
  writeFileSync(pendingPath, JSON.stringify(rawPendingB, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Revoke principal BEFORE coalesced retry flushes; target reports not_found -> MUST reject with denied_source_scope!
  principalActive = false
  const recPrin = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 120_000 })
  delete h.rt.apiPrincipalByKeyId
  assert.equal(recPrin.deferred, 0, 'revoked API principal coalesced retry must settle cleanly without deferring')
  assert.equal(h.followups.length, 0, 'revoked API principal must NEVER deliver to target')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kPrin), false)
  assert.ok(h.rt.events.ledger.readEvent(ePrin.event.id).decisions.some(d => d.deliveryKey === kPrin && d.outcome === 'denied_source_scope'))
})

// =============================================================================
// PR #4697 R10-2 (P2s): pauseWatch preserves non-terminal folded items even when
// leader is terminal and preserves legacy private-Bot folded shard resolution;
// onPausedTrailingEvent persists primary plan entry so crash before DLQ recovers
// =============================================================================
test('PR4697-R10-2: pauseWatch preserves non-terminal folded items on terminal leader with private shard fallback, and onPausedTrailingEvent persists primary deliveryPlan for crash recovery', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) pauseWatch: leader already terminal, folded legacy private item non-terminal -> still preserved to DLQ ---
  h.rt.state.bots.bPriv10 = {
    id: 'bPriv10',
    name: 'PrivateBot10',
    sessionId: 'bPriv10',
    private: true,
    workspace: h.workRoot,
  }
  const wFoldTerm = (await h.call('events-watch-save', {
    watch: {
      name: 'Private folded watch on terminal leader',
      kind: 'push',
      target: { kind: 'bot', botId: 'bPriv10' },
      config: { match: { sourceId: 'r10-fold-term' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evFoldPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r10-fold-term', name: 'R10FoldTerm' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Legacy private folded event',
    dedupeKey: 'pr4697-r10-fold-priv-1',
    privateBotId: 'bPriv10',
  }, { privateBotId: 'bPriv10' })
  const evLeadPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r10-fold-term', name: 'R10FoldTerm' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Terminal leader private event',
    dedupeKey: 'pr4697-r10-fold-priv-2',
    privateBotId: 'bPriv10',
  }, { privateBotId: 'bPriv10' })
  const kFoldPriv = h.rt.events.router.deliveryKeyOf(evFoldPriv.id, wFoldTerm.id, 'bot:bPriv10')
  const kLeadPriv = h.rt.events.router.deliveryKeyOf(evLeadPriv.id, wFoldTerm.id, 'bot:bPriv10')
  await h.rt.events.ledger.recordDecision({
    eventId: evLeadPriv.id,
    deliveryKey: kLeadPriv,
    watchId: wFoldTerm.id,
    subId: wFoldTerm.id,
    outcome: 'delivered',
    target: { kind: 'bot', botId: 'bPriv10' },
  }, { privateBotId: 'bPriv10' })
  // Seed pending entry with terminal leader and legacy folded item (omitting eventPrivateBotId!)
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kLeadPriv,
    kind: 'immediate',
    eventId: evLeadPriv.id,
    event: evLeadPriv,
    watchId: wFoldTerm.id,
    watchVersion: wFoldTerm.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'bPriv10' },
    targetKey: 'bot:bPriv10',
    privateBotId: 'bPriv10',
    isVirtual: false,
    coalescedCount: 2,
    folded: [{ eventId: evFoldPriv.id, deliveryKey: kFoldPriv, privateBotId: 'bPriv10' }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  h.rt.events.router.pauseWatch(wFoldTerm.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await delay(25)
  const dlqItems = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wFoldTerm.id)
  assert.equal(dlqItems.some(d => d.deliveryKey === kLeadPriv), false, 'already terminal leader must not be duplicated into DLQ')
  const foldedDlq = dlqItems.find(d => d.deliveryKey === kFoldPriv)
  assert.ok(foldedDlq, 'non-terminal folded item on a terminal leader pending entry must be preserved into DLQ')
  assert.equal(foldedDlq.summary, 'Legacy private folded event', 'legacy private folded entry without eventPrivateBotId must still resolve its private shard')

  // --- 2) onPausedTrailingEvent persists primary plan entry in record.deliveryPlan for crash recovery ---
  const { baseUrl: ghR10Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        merged_at: '2026-12-26T12:00:00Z',
        draft: false,
        head: { sha: `r10s${n}` },
        html_url: `https://github.com/acme/r10-crash/pull/${n}`,
        user: { login: 'dev' },
        merged_by: { login: 'dev' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hCrash = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hCrash.rt.load()
  const wCrashSrc = (await hCrash.call('events-watch-save', {
    watch: {
      name: 'GH trailing crash-recovery watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r10-crash',
        apiBase: ghR10Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  const rtCrashPath = join(hCrash.home, 'events', 'runtime', `${wCrashSrc.id}.json`)
  mkdirSync(join(hCrash.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtCrashPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '20': { number: 20, title: 'PR 20', state: 'open', merged: false, draft: false, headSha: 'r10s20', url: 'https://github.com/acme/r10-crash/pull/20', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '21': { number: 21, title: 'PR 21', state: 'open', merged: false, draft: false, headSha: 'r10s21', url: 'https://github.com/acme/r10-crash/pull/21', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '22': { number: 22, title: 'PR 22', state: 'open', merged: false, draft: false, headSha: 'r10s22', url: 'https://github.com/acme/r10-crash/pull/22', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  // Simulate crash right AFTER recordEvent on trailing PR 22 by throwing in recordDeadLetter!
  const origRecordDlq = hCrash.rt.events.router.recordDeadLetter
  let trailingFailOnce = true
  hCrash.rt.events.router.recordDeadLetter = (...args) => {
    if (trailingFailOnce && args[0]?.summary?.includes('PR #22')) {
      trailingFailOnce = false
      throw new Error('Simulated crash between recordEvent and recordDeadLetter on trailing PR 22')
    }
    return origRecordDlq(...args)
  }
  await hCrash.rt.events.probes.pollWatch(wCrashSrc.id, { nowMs: Date.now() })
  hCrash.rt.events.router.recordDeadLetter = origRecordDlq

  // Before recovery, PR 22 is recorded in ledger with deliveryPlan containing wCrashSrc, NOT in DLQ yet
  assert.equal(
    hCrash.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.summary?.includes('PR #22')),
    false,
    'simulated crash must have aborted before recordDeadLetter for PR #22',
  )
  // Cold-start / orphan recovery MUST recover PR #22 via its persisted primary deliveryPlan entry into DLQ!
  await hCrash.rt.events.router.recoverPendingDeliveries()
  assert.equal(
    hCrash.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.summary?.includes('PR #22') && d.pauseReason === 'rate_limit'),
    true,
    'orphan recovery must recover crashed trailing event into DLQ via persisted primary deliveryPlan entry',
  )
})

// =============================================================================
// PR #4697 R11-1 (P1 Path A + Path B):
//  - Path A: drainDeferred promotes deferred batch to kind:'immediate' BEFORE
//    deliverNow, AND rebuildPendingIndexes promotes legacy kind:'deferred' entries
//    with attemptedSessionIds/targetAccepted so inactive-watch restarts reconcile
//    via Phase 2 instead of permanently stranding in pending-deliveries.json.
//  - Path B: bookkeepingComplete:false after targetAccepted does NOT re-push E1
//    into deferredQueue, so a subsequent same-entity E2 never folds delivered E1.
// =============================================================================
test('PR4697-R11-1: drainDeferred promotes to immediate before delivery (Path A inactive-watch restart + Path B no same-entity re-folding after bookkeepingComplete:false)', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000, statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Path A: legacy kind:'deferred' with attemptedSessionIds/targetAccepted on an inactive watch across reload/restart ---
  const wInactive = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 Path A deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r11-path-a' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const evA1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r11-path-a', name: 'R11PathA' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-path-a',
    summary: 'Legacy deferred entry attempted before crash while watch paused',
    dedupeKey: 'pr4697-r11-path-a-1',
  })
  const kA1 = h.rt.events.router.deliveryKeyOf(evA1.id, wInactive.id, 'bot:b1')

  // Simulate persisted paused watch + legacy kind:'deferred' entry that already recorded attemptedSessionIds
  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const recW = rawWatches.find(x => x.id === wInactive.id)
  recW.enabled = false
  recW.status = 'paused'
  recW.pauseReason = 'rate_limit'
  recW.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: kA1,
    kind: 'deferred',
    eventId: evA1.id,
    event: evA1,
    watchId: wInactive.id,
    watchVersion: wInactive.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    attemptedSessionIds: ['b1'],
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  }], null, 2))

  // Reload for lease (triggers rebuildPendingIndexes) -> must promote kA1 out of deferredQueue!
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0, 'rebuildPendingIndexes must NOT load attempted deferred entry into deferredQueue')
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === kA1)?.kind, 'immediate')

  // Target confirms delivered -> Phase 2 reconciles cleanly (not stranded, no duplicate delivery)!
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kA1
      ? { status: 'delivered', consumed: true }
      : { status: 'not_found', consumed: false }
  )
  const recA = await h.rt.events.router.recoverPendingDeliveries()
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recA.deferred, 0)
  assert.equal(recA.remaining, 0)
  assert.equal(h.followups.length, 0, 'Path A recovery must reconcile without double-delivering')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kA1), false, 'Path A pending entry must not be stranded')
  assert.ok(h.rt.events.ledger.readEvent(evA1.id).decisions.some(d => d.deliveryKey === kA1 && d.outcome === 'delivered' && d.deduplicated === true))

  // --- Path B: drainDeferred bookkeepingComplete:false followed by same-entity E2 ---
  const wB = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 Path B deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r11-path-b' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)

  const eB1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-path-b', name: 'R11PathB' },
    eventType: 'alert',
    entityKey: 'shared-b',
    summary: 'Deferred E1 delivered before transient ledger failure',
    dedupeKey: 'pr4697-r11-path-b-1',
  }, { nowMs: quietTs })
  const kB1 = h.rt.events.router.deliveryKeyOf(eB1.event.id, wB.id, 'bot:b2')

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failB1Ledger = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failB1Ledger && rec?.deliveryKey === kB1 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger failure on E1')
    }
    return await origRecordDecision(rec, opts)
  }
  await h.rt.events.router.drainDeferred(morningTs)
  const pendingB1 = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === kB1)
  assert.equal(pendingB1?.kind, 'immediate', 'drainDeferred must promote E1 to kind:immediate BEFORE deliverNow')
  assert.equal(pendingB1?.targetAccepted?.deliveryKey, kB1)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1, 'promoted E1 is isolated in deferred retry tracking (not re-foldable in deferredQueue)')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1)

  // Before E1 reconciles, same-entity E2 arrives during next quiet hours and drains -> MUST NOT fold E1!
  failB1Ledger = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const eB2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-path-b', name: 'R11PathB' },
    eventType: 'alert',
    entityKey: 'shared-b',
    summary: 'Second deferred E2 on same entityKey',
    dedupeKey: 'pr4697-r11-path-b-2',
  }, { nowMs: Date.UTC(2026, 11, 15, 23, 30) })
  const kB2 = h.rt.events.router.deliveryKeyOf(eB2.event.id, wB.id, 'bot:b2')
  await h.rt.events.router.drainDeferred(Date.UTC(2026, 11, 16, 10, 0))
  await h.rt.events.router.recoverPendingDeliveries()

  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 2, 'E1 and E2 must each deliver exactly once')
  const dB1 = h.rt.events.ledger.readEvent(eB1.event.id).decisions
  assert.equal(dB1.some(d => d.outcome === 'coalesced_into'), false, 'already-delivered E1 must NEVER be recorded as coalesced_into E2')
  assert.ok(dB1.some(d => d.deliveryKey === kB1 && d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(eB2.event.id).decisions.some(d => d.deliveryKey === kB2 && d.outcome === 'delivered'))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R11-2 (P2): Steady-state immediate delivery returning
// bookkeepingComplete:false or deferred_status_unknown auto-retries in-process
// on the SAME lease generation without restart or lease takeover
// =============================================================================
test('PR4697-R11-2: steady-state immediate delivery returning bookkeepingComplete:false or deferred_status_unknown retries in-process on the same lease generation', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 30 } })
  await h.rt.load()
  // Confirm initial startup recovery already settled on this generation
  await h.rt.events.waitForRecovery()
  const genStart = h.rt.events.leaseGeneration()

  const wImm = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 steady-state immediate retry watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r11-steady-imm' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failOnce = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failOnce && rec?.watchId === wImm.id && rec?.outcome === 'delivered') {
      failOnce = false
      throw new Error('EIO: transient steady-state ledger write error')
    }
    return await origRecordDecision(rec, opts)
  }

  const ev = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-steady-imm', name: 'R11SteadyImm' },
    eventType: 'ping',
    summary: 'Steady-state immediate delivery with transient ledger error',
    dedupeKey: 'pr4697-r11-steady-1',
  })
  const dKey = h.rt.events.router.deliveryKeyOf(ev.event.id, wImm.id, 'bot:b1')
  assert.equal(h.followups.length, 1)
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey),
    true,
    'pending receipt must remain right after transient ledger failure',
  )

  // Wait for automatic in-process backoff retry (NO manual recoverPendingDeliveries, NO lease change!)
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey)) {
    await delay(25)
  }
  h.rt.events.ledger.recordDecision = origRecordDecision

  assert.equal(h.rt.events.leaseGeneration(), genStart, 'must reconcile on the SAME lease generation without takeover')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), false, 'automatic in-process retry must reconcile and remove pending entry')
  assert.equal(h.followups.length, 1, 'automatic retry must NOT double-deliver')
  assert.equal(h.rt.events.router.getWatch(wImm.id).status, 'completed')
  assert.ok(h.rt.events.ledger.readEvent(ev.event.id).decisions.some(d => d.deliveryKey === dKey && d.outcome === 'delivered' && d.deduplicated === true))
})

// =============================================================================
// PR #4697 R11-3 & R11-4 (P2s):
//  - reconcilingContextClaims token-guarded Map prevents slow stale-generation
//    reconciliation from deleting a new generation's active in-flight guard
//  - internal.onAgentStatus & onAssistantStream support agent.session.id fallback
// =============================================================================
test('PR4697-R11-3: reconcilingContextClaims token-guarded Map isolates lease generations and internal.onAgentStatus/onAssistantStream honor agent.session.id fallback', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) reconcilingContextClaims token-guarded Map ---
  await h.call('events-watch-save', {
    watch: {
      name: 'R11 context reconcile guard watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r11-ctx-guard' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-ctx-guard', name: 'R11CtxGuard' },
    eventType: 'note',
    summary: 'Context item for claim reconciliation guard',
    dedupeKey: 'pr4697-r11-ctx-1',
  })
  const userMsg = { role: 'user', content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }
  await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))

  const origQuery = h.rt.queryDeliveryStatus
  let queryCalls = 0
  let releaseGen1 = null
  let releaseGen2 = null
  const gen1Entered = new Promise((r) => { releaseGen1 = { entered: r } })
  const gen2Entered = new Promise((r) => { releaseGen2 = { entered: r } })
  h.rt.queryDeliveryStatus = async () => {
    queryCalls += 1
    const idx = queryCalls
    if (idx === 1) {
      releaseGen1.entered()
      return await new Promise((resolve) => { releaseGen1.resolve = resolve })
    }
    if (idx === 2) {
      releaseGen2.entered()
      return await new Promise((resolve) => { releaseGen2.resolve = resolve })
    }
    return { status: 'not_found', consumed: false }
  }

  // Gen 1 starts reconcileContextClaims and blocks in queryDeliveryStatus
  const token1 = h.rt.events.leaseFence.sync()
  const run1 = h.rt.events.router.reconcileContextClaims({ token: token1, sessionId: 'b1' })
  await gen1Entered

  // Takeover to Gen 2 (clears reconcilingContextClaims) -> Gen 2 starts reconcileContextClaims and blocks
  const token2 = h.rt.events.syncLease({ forceReload: true })
  const run2 = h.rt.events.router.reconcileContextClaims({ token: token2, sessionId: 'b1' })
  await gen2Entered
  assert.equal(queryCalls, 2)

  // Now Gen 1's slow promise settles and runs its finally block!
  releaseGen1.resolve({ status: 'not_found', consumed: false })
  await run1

  // Gen 2 is STILL in flight -> calling reconcileContextClaims again on Gen 2 MUST NOT launch a 3rd overlapping query!
  const overlapRun = await h.rt.events.router.reconcileContextClaims({ token: token2, sessionId: 'b1' })
  assert.equal(queryCalls, 2, 'slow stale Gen 1 finally block must NOT delete Gen 2 active reconcilingContextClaims guard')
  assert.equal(overlapRun.confirmed, 0)
  assert.equal(overlapRun.released, 0)

  releaseGen2.resolve({ status: 'delivered', consumed: true })
  const res2 = await run2
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(res2.confirmed, 1)

  // --- 2) internal.onAgentStatus & onAssistantStream agent.session.id fallback ---
  const idleWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 session idle fallback watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['idle'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.ok(idleWatch.id)
  const wdWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 watchdog session.id fallback',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = Date.now()
  const b1Before = h.followups.filter(f => f.sessionId === 'b1').length
  // Use ONLY agent.session.id (no top-level agent.id!)
  h.rt.events.internal.onAgentStatus({ agent: { session: { id: 'b2' } }, status: 'running', nowMs: t0 })
  h.rt.events.internal.onAssistantStream({ agent: { session: { id: 'b2' } }, nowMs: t0 + 10_000 })
  // Not stale at t0 + 35s because onAssistantStream refreshed lastActivityAt to t0 + 10s!
  const wdMid = await h.rt.events.internal.pollWatch(wdWatch.id, { nowMs: t0 + 35_000 })
  assert.equal(wdMid.emitted, 0, 'onAssistantStream with agent.session.id must refresh lastActivityAt')

  // Transition to idle with ONLY agent.session.id -> must clear activeSessions AND emit session.idle!
  h.rt.events.internal.onAgentStatus({ agent: { session: { id: 'b2' } }, status: 'idle', nowMs: t0 + 36_000 })
  await delay(30)
  const wdAfterIdle = await h.rt.events.internal.pollWatch(wdWatch.id, { nowMs: t0 + 180_000 })
  assert.equal(wdAfterIdle.emitted, 0, 'onAgentStatus idle with agent.session.id must delete activeSessions')
  assert.equal(
    h.followups.filter(f => f.sessionId === 'b1').length - b1Before,
    1,
    'onAgentStatus idle with agent.session.id must emit session.idle watch event',
  )
})
