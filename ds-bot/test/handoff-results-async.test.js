import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { busyRename } from './busy-rename.js'
import { fakeContext } from './fake-ctx.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installResume } from '../src/host/resume.js'

const LONG_BODY = 'A'.repeat(2500) + '\n--END--'

function makeTempHome(label) {
  return mkdtempSync(join(tmpdir(), `ds-bot-async-result-${label}-`))
}

async function waitUntil(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await delay(10)
  }
}

function keptIn(home) {
  const dir = join(home, 'handoff-results')
  return existsSync(dir) ? readdirSync(dir) : []
}

function makeFakeAgent(sessionId) {
  const calls = []
  return {
    id: sessionId,
    session: { id: sessionId, snapshotEvents: () => [] },
    status: 'idle',
    calls,
    followup(msg) { calls.push(['followup', msg]) },
    steer(msg) { calls.push(['steer', msg]) },
    inject(msg) { calls.push(['inject', msg]) },
    cancel() {},
  }
}

function makeAdapterHost(t, label) {
  const home = makeTempHome(label)
  const bots = {
    main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
    mid: { id: 'mid', name: 'Lead', role: 'member', sessionId: 'sess-mid' },
    worker: { id: 'worker', name: 'Worker', role: 'member', sessionId: 'sess-worker' },
  }
  const agentsMap = new Map(Object.values(bots).map(b => [b.sessionId, makeFakeAgent(b.sessionId)]))
  const sessionController = {
    deliveryStatus: async () => ({ status: 'not_found', consumed: false }),
  }
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      sessionController,
      sessions: { flush: async () => {} },
    },
  })
  ctx.sessionController = sessionController
  const state = { bots, rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0 }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId, b.id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 100,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.id === sid)?.id,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: () => {},
    markPairExchangeDelivered: () => {},
    resolveAgent: async id => agentsMap.get(id),
    assertWriteLease: () => {},
    writeLeaseEpoch: () => 1,
    hasWriteLease: () => true,
  }
  installLedger(rt)
  installCoordDb(rt)
  installAdapter(rt)
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { rt, ctx, home, agentsMap, sessionController }
}

function seedNestedDelegation(rt, { parentId = 'w-parent-task', childId = 'w-child-task', workRef = 'W2' } = {}) {
  const fgMain = rt.coordDb.ensureForegroundWork({
    botId: 'main', workId: 'fg:main', logicalAddress: 'foreground:main', sessionId: 'sess-main',
  }).work
  const parentTask = rt.coordDb.createWork({
    workId: parentId,
    workRef: 'W1',
    botId: 'mid',
    kind: 'task',
    logicalAddress: `task:${parentId}`,
    sessionId: 'sess-mid',
    parentWorkId: fgMain.workId,
    status: 'waiting',
  }).work
  const childWork = rt.coordDb.createWork({
    workId: childId,
    workRef,
    botId: 'worker',
    kind: 'task',
    logicalAddress: `task:${childId}`,
    sessionId: 'sess-worker',
    parentWorkId: parentTask.workId,
    goal: 'Produce detailed report',
  }).work
  rt.coordDb.createCall({
    callId: `c-${childId}`,
    parentWorkId: parentTask.workId,
    childWorkId: childWork.workId,
    callerBotId: 'mid',
    calleeBotId: 'worker',
    returnAddress: parentTask.logicalAddress,
  })
  rt.coordDb.receiveMessage({
    workId: childWork.workId,
    kind: 'request',
    bodyPreview: 'Produce detailed report',
    payload: { role: 'request', text: 'Produce detailed report', from: 'mid' },
  })
  return { fgMain, parentTask, childWork }
}

test('keepResultAsync preserves 0o600 mode, skips short text, and protects staged files from concurrent pruneOrphanResultFiles', async (t) => {
  const home = makeTempHome('mode-prune')
  const db = openCoordinationDb({ home })
  let settledListener
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
    onWorkSettled: (fn) => {
      settledListener = fn
      return () => { settledListener = undefined }
    },
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  // Short text (<= TEXT_KEPT) must not write a result file.
  assert.equal(await rt.keepResultAsync('w-short', 'short reply', { stage: true }), undefined)
  assert.deepEqual(keptIn(home), [])

  // Long text stages asynchronously with 0o600 permissions.
  const staged = await rt.keepResultAsync('w-staged', LONG_BODY, { stage: true })
  assert.equal(staged, 'w-staged.txt')
  const fullPath = join(home, 'handoff-results', staged)
  assert.equal(readFileSync(fullPath, 'utf8'), LONG_BODY)
  if (process.platform !== 'win32') {
    assert.equal(statSync(fullPath).mode & 0o777, 0o600, 'staged result file must have 0o600 permissions')
  }

  // Concurrent orphan pruning (triggered by another work settling) must NOT delete an in-flight staged file.
  settledListener?.({ work: { workId: 'w-other', status: 'done' }, outcome: 'done', settledCalls: [] })
  await rt.waitForResultPrunes()
  assert.equal(existsSync(fullPath), true, 'pruneOrphanResultFiles must protect in-flight staged result files')

  // Discarding removes protection and unlinks the staged file asynchronously.
  const removed = await rt.discardStagedResultFile('w-staged', staged)
  assert.equal(removed, true)
  assert.equal(existsSync(fullPath), false, 'discardStagedResultFile must remove unused staged file')
})

test('primary turn settlement runs keepResultAsync before rt.coordDb.transaction with zero sync disk I/O inside transaction', async (t) => {
  const { rt, home, agentsMap } = makeAdapterHost(t, 'primary-settle')
  const { parentTask, childWork } = seedNestedDelegation(rt)
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const events = []
  let insideTx = false
  const syncOpsInsideTx = []

  const origWriteSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['writeFileSync', String(args[0])])
    return origWriteSync(...args)
  })
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['renameSync', String(args[0])])
    return origRenameSync(...args)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['fsyncSync'])
    return origFsyncSync(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchRename.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    events.push(`keepResultAsync:start:${id}`)
    const res = await origKeepAsync(id, text, opts)
    events.push(`keepResultAsync:end:${id}`)
    return res
  }

  const origTx = rt.coordDb.transaction
  rt.coordDb.transaction = (fn) => {
    events.push('tx:start')
    insideTx = true
    try {
      return origTx(fn)
    } finally {
      insideTx = false
      events.push('tx:end')
    }
  }

  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })

  // Wait for async pre-staging + transaction commit to complete.
  await waitUntil(() => rt.coordDb.getWork(childWork.workId).status === 'done')

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  assert.deepEqual(syncOpsInsideTx, [], 'no sync file writes, renames, or fsyncs may run inside SQLite transaction')

  const keepEndIdx = events.indexOf(`keepResultAsync:end:${childWork.workId}`)
  const txStartAfterKeep = events.findIndex((e, idx) => e === 'tx:start' && idx > keepEndIdx)
  assert.ok(keepEndIdx !== -1, 'keepResultAsync must run for long delegated response')
  assert.ok(txStartAfterKeep > keepEndIdx, `coordDb.transaction must run after keepResultAsync finishes (events: ${events.join(', ')})`)

  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('primary turn settlement cleans up staged file and does not poison cache on stale-claim rejection', async (t) => {
  const { rt, home, agentsMap } = makeAdapterHost(t, 'stale-claim')
  const { childWork } = seedNestedDelegation(rt, { parentId: 'w-stale-parent', childId: 'w-stale-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const gate = Promise.withResolvers()
  const staged = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    const ref = await origKeepAsync(id, text, opts)
    staged.resolve(ref)
    await gate.promise
    return ref
  }

  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })

  const ref = await staged.promise
  const stagedPath = join(home, 'handoff-results', ref)
  assert.equal(existsSync(stagedPath), true, 'staged file should exist on disk while awaiting commit')

  // Invalidate the claim while keepResultAsync is in flight (e.g. pauseWork changes status & clears claim).
  rt.coordDb.pauseWork(childWork.workId, { status: 'paused', reason: 'user_paused' })
  gate.resolve()

  // Wait for async settlement rejection and staged file cleanup.
  await waitUntil(() => !existsSync(stagedPath) && rt.isPendingAttachWork?.(childWork.workId) !== true)
  await rt.waitForResultPrunes()

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'paused', 'stale claim must not settle paused work')
  assert.equal(existsSync(stagedPath), false, 'rejected settlement must clean up staged result file asynchronously')
  assert.deepEqual(keptIn(home), [])
})

test('delivery reconciliation pre-stages via keepResultAsync before latestDb.transaction with zero sync disk I/O inside transaction', async (t) => {
  const { rt, home, sessionController } = makeAdapterHost(t, 'reconcile-settle')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-rec-parent', childId: 'w-rec-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')

  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LONG_BODY,
  })

  const events = []
  let insideTx = false
  const syncOpsInsideTx = []

  const origWriteSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['writeFileSync', String(args[0])])
    return origWriteSync(...args)
  })
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['renameSync', String(args[0])])
    return origRenameSync(...args)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['fsyncSync'])
    return origFsyncSync(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchRename.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    events.push(`keepResultAsync:start:${id}`)
    const res = await origKeepAsync(id, text, opts)
    events.push(`keepResultAsync:end:${id}`)
    return res
  }

  const origTx = rt.coordDb.transaction
  rt.coordDb.transaction = (fn) => {
    events.push('tx:start')
    insideTx = true
    try {
      return origTx(fn)
    } finally {
      insideTx = false
      events.push('tx:end')
    }
  }

  const res = await rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
  assert.equal(res.settled, true)
  assert.deepEqual(syncOpsInsideTx, [], 'reconciliation must not perform sync file I/O inside SQLite transaction')

  const keepEndIdx = events.indexOf(`keepResultAsync:end:${childWork.workId}`)
  const txStartAfterKeep = events.findIndex((e, idx) => e === 'tx:start' && idx > keepEndIdx)
  assert.ok(keepEndIdx !== -1, 'keepResultAsync must run before reconciliation transaction')
  assert.ok(txStartAfterKeep > keepEndIdx, `reconciliation transaction must run after keepResultAsync (events: ${events.join(', ')})`)

  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('closeWorkAsync and settleSubWork pre-stage result files before SQLite commit (#2238)', async (t) => {
  const home = makeTempHome('close-work-async')
  const db = openCoordinationDb({ home })
  const rt = { home, coordDb: db, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  // 1) closeWorkAsync pre-stages before settleWork
  rt.openWork('parent1', { from: 'a', to: 'b' })
  rt.openWork('child1', { from: 'b', to: 'c', parent: 'parent1' })
  await rt.closeWorkAsync('child1', 'Tester', LONG_BODY)
  const child1Work = db.getWork('child1')
  assert.equal(child1Work.resultRef, 'child1.txt')
  assert.equal(readFileSync(join(home, 'handoff-results', child1Work.resultRef), 'utf8'), LONG_BODY)
  assert.ok(rt.answerText('parent1', 'done', 'Writer').includes(LONG_BODY))

  // 2) settleSubWork uses closeWorkAsync (write-before-commit) for long subagent results
  rt.openWork('parent2', { from: 'a', to: 'b' })
  rt.openWork('sub-run-2', { from: 'b', parent: 'parent2', name: 'subagent', child: 'sub-child-2' })
  await rt.settleSubWork('sub-run-2', LONG_BODY, 'sub-child-2')
  const subWork = db.getWork('sub-run-2')
  assert.equal(subWork.status, 'done')
  assert.equal(subWork.resultRef, 'sub-run-2.txt')
  assert.equal(readFileSync(join(home, 'handoff-results', subWork.resultRef), 'utf8'), LONG_BODY)
  assert.ok(rt.answerText('parent2', 'done', 'Writer').includes(LONG_BODY))
})

test('recoverStrandedRunningWorkAsync retains full answerText via unbackedWhole when keepResultAsync fails', async (t) => {
  const { rt, home, sessionController } = makeAdapterHost(t, 'reconcile-unbacked-fallback')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-rec-fail-parent', childId: 'w-rec-fail-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')

  // Exhaust replaceFile retries so keepResultAsync({ stage: true }) fails and returns undefined.
  busyRename(t, join(home, 'handoff-results'), 20)
  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LONG_BODY,
  })

  const res = await rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
  assert.equal(res.settled, true)
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  assert.deepEqual(keptIn(home), [], 'disk write failed so no result file should exist on disk')
  assert.ok(
    rt.answerText(parentTask.workId, 'done', 'Writer').includes(LONG_BODY),
    'full recovered answer must remain readable via unbackedWhole when pre-staging fails',
  )
})

test('closeWorkAsync does not fall back to synchronous keepResult when keepResultAsync fails, leaves no dangling resultRef, and retains unbackedWhole', async (t) => {
  const home = makeTempHome('close-work-async-fail')
  const db = openCoordinationDb({ home })
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  busyRename(t, join(home, 'handoff-results'), 20)

  const syncOps = []
  const origWriteSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    syncOps.push(['writeFileSync', String(args[0])])
    return origWriteSync(...args)
  })
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    syncOps.push(['renameSync', String(args[0])])
    return origRenameSync(...args)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    syncOps.push(['fsyncSync'])
    return origFsyncSync(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchRename.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  rt.openWork('parent-fail', { from: 'a', to: 'b' })
  rt.openWork('child-fail', { from: 'b', to: 'c', parent: 'parent-fail' })
  await rt.closeWorkAsync('child-fail', 'Tester', LONG_BODY)

  assert.deepEqual(syncOps, [], 'closeWorkAsync must not fall back to synchronous keepResult on async disk failure')
  const settledChild = db.getWork('child-fail')
  assert.equal(settledChild.status, 'done')
  assert.equal(settledChild.resultRef ?? null, null, 'failed async stage must not commit a dangling resultRef to SQLite')
  assert.deepEqual(keptIn(home), [], 'failed async stage must not leave any result file behind')
  assert.ok(
    rt.answerText('parent-fail', 'done', 'Writer').includes(LONG_BODY),
    'unbackedWhole must retain full body when closeWorkAsync staging fails',
  )
})

test('pendingAttachWorks protects in-flight async pre-staging from adoptQueuedDelivery and resume.js reconciliation', async (t) => {
  const { rt, home, agentsMap, sessionController } = makeAdapterHost(t, 'pending-attach-race')
  installResume(rt)
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-race-parent', childId: 'w-race-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  const runningWork = rt.coordDb.getWork(childWork.workId)
  assert.equal(runningWork.status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    entered.resolve()
    await gate.promise
    return origKeepAsync(id, text, opts)
  }

  // Trigger primary turn settlement, which enters pendingAttachWorks while awaiting keepResultAsync.
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })
  await entered.promise
  assert.equal(rt.isPendingAttachWork(childWork.workId), true, 'work must be tracked in pendingAttachWorks during pre-staging')

  // Simulate D2 reporting completed while pre-staging is still in flight.
  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: 'truncated or competing summary',
  })

  // 1) adoptQueuedDelivery must back off with stale_snapshot rather than racing settlement.
  const adoptRes = await rt.adoptQueuedDelivery(runningWork, 'sess-worker')
  assert.equal(adoptRes.adopted, false)
  assert.equal(adoptRes.reconciled?.action, 'stale_snapshot')
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running', 'adoptQueuedDelivery must not settle while pendingAttachWorks holds work')

  // 2) resume.js startup reconciliation (adoptLiveWork) must also see isPendingAttachWork and back off.
  await rt.adoptLiveWork()
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running', 'resume.js reconciliation must not settle while pendingAttachWorks holds work')

  // Unblock primary pre-staging and verify normal settlement with full result file.
  gate.resolve()
  await waitUntil(() => rt.coordDb.getWork(childWork.workId).status === 'done' && !rt.isPendingAttachWork(childWork.workId))

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('concurrent pre-staging on the same workId keeps pendingAttachWorks refcounted and loser discardStagedResultFile never deletes winner file', async (t) => {
  const { rt, home, agentsMap, sessionController } = makeAdapterHost(t, 'concurrent-same-workid')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-conc-parent', childId: 'w-conc-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const WINNER_BODY = 'W'.repeat(2500) + '\n--WINNER--'
  const LOSER_BODY = 'L'.repeat(2500) + '\n--LOSER--'

  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LOSER_BODY,
  })

  const gates = []
  const stagedRefs = []
  const bothStaged = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    const ref = await origKeepAsync(id, text, opts)
    const gate = Promise.withResolvers()
    gates.push(gate)
    stagedRefs.push(ref)
    if (stagedRefs.length === 2) bothStaged.resolve()
    await gate.promise
    return ref
  }

  // Start reconciliation first (enters keepResultAsync and holds pendingAttachWorks refcount = 1).
  const reconcilePromise = rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
  await waitUntil(() => stagedRefs.length === 1)
  assert.equal(rt.isPendingAttachWork(childWork.workId), true)

  // Concurrently fire primary turn settlement for the SAME workId (holds pendingAttachWorks refcount = 2).
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: WINNER_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })
  await bothStaged.promise

  const [loserRef, winnerRef] = stagedRefs
  assert.equal(loserRef, `${childWork.workId}.txt`)
  assert.equal(winnerRef, `${childWork.workId}.txt`)

  // Unblock winner (finalizeDone) first: it releases its refcount (2 -> 1) and commits winnerRef.
  gates[1].resolve()
  await waitUntil(() => rt.coordDb.getWork(childWork.workId).status === 'done')
  // pendingAttachWorks must STILL be true because reconcilePromise has not released its refcount yet!
  assert.equal(rt.isPendingAttachWork(childWork.workId), true, 'ref-counted pendingAttachWorks must stay active until all concurrent pre-stages release')

  // Now unblock loser (reconcilePromise): it releases refcount (1 -> 0), sees work already settled, and calls discardStagedResultFile.
  gates[0].resolve()
  await reconcilePromise
  await rt.waitForResultPrunes()

  assert.equal(rt.isPendingAttachWork(childWork.workId), false, 'pendingAttachWorks must clear once all concurrent pre-stages finish')
  assert.equal(existsSync(join(home, 'handoff-results', winnerRef)), true, 'loser discardStagedResultFile must NEVER delete winner committed file')
  assert.equal(readFileSync(join(home, 'handoff-results', winnerRef), 'utf8'), WINNER_BODY)

  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, winnerRef)
  assert.ok(rt.answerText(parentTask.workId, 'done', 'Writer').includes(WINNER_BODY))
})

test('queued discardStagedResultFile is fenced by generation counter and per-name queue when a newer keepResultAsync starts', async (t) => {
  const home = makeTempHome('discard-gen-fence')
  const db = openCoordinationDb({ home })
  const rt = { home, coordDb: db, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  const FIRST_BODY = '1'.repeat(2500) + '\n--FIRST--'
  const SECOND_BODY = '2'.repeat(2500) + '\n--SECOND--'

  const ref1 = await rt.keepResultAsync('w-fence', FIRST_BODY, { stage: true })
  assert.equal(ref1, 'w-fence.txt')

  // Enqueue discard of ref1 and immediately start a second keepResultAsync for the same workId
  // in the same tick; the synchronous retainStagedResult + per-name queue serialization must
  // prevent the stale discard from deleting the newer file.
  const discardPromise = rt.discardStagedResultFile('w-fence', ref1)
  const write2Promise = rt.keepResultAsync('w-fence', SECOND_BODY, { stage: true })

  const [discarded, ref2] = await Promise.all([discardPromise, write2Promise])
  assert.equal(discarded, false, 'stale discard must abort when a newer keepResultAsync retains the same filename')
  assert.equal(ref2, 'w-fence.txt')
  assert.equal(readFileSync(join(home, 'handoff-results', ref2), 'utf8'), SECOND_BODY)

  rt.commitStagedResultFile('w-fence', ref2, SECOND_BODY)
  await rt.waitForResultPrunes()
  assert.equal(readFileSync(join(home, 'handoff-results', ref2), 'utf8'), SECOND_BODY)
})
