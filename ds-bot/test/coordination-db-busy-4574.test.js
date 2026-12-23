import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import * as coordDbMod from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const { CoordinationError, isSqliteBusyError, openCoordinationDb } = coordDbMod

function makeTempDir(t, prefix = 'dsb-coord-busy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore temp cleanup failure */ }
  })
  return dir
}

// Spawns a real OS-thread SQLite connection holding either a RESERVED write lock
// (`BEGIN IMMEDIATE`) or a SHARED read lock (`BEGIN DEFERRED; SELECT ...`) for `holdMs`
// (or until `release()` is explicitly called), synchronized with the main thread via
// SharedArrayBuffer so tests never rely on fragile startup sleeps.
async function startLockHolder(t, { dbPath, mode, holdMs = 0 }) {
  const ctrl = new Int32Array(new SharedArrayBuffer(16))
  // ctrl[0]: 0=starting, 1=locked, 2=released, -1=error
  // ctrl[1]: 0=hold, 1=release-now
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    const { dbPath, mode, holdMs, ctrlBuf } = workerData
    const ctrl = new Int32Array(ctrlBuf)
    let db
    try {
      db = mode === 'read'
        ? new DatabaseSync(dbPath, { readOnly: true })
        : new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 5000;')
      if (mode === 'read') {
        db.exec('BEGIN DEFERRED;')
        db.prepare('SELECT COUNT(*) AS n FROM works').get()
      } else {
        db.exec('BEGIN IMMEDIATE;')
      }
      Atomics.store(ctrl, 0, 1)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'locked' })
      if (holdMs > 0) {
        Atomics.wait(ctrl, 1, 0, holdMs)
      } else {
        while (Atomics.load(ctrl, 1) === 0) {
          Atomics.wait(ctrl, 1, 0, 100)
        }
      }
      if (mode === 'read') {
        db.exec('ROLLBACK;')
      } else {
        db.exec('COMMIT;')
      }
      db.close()
      Atomics.store(ctrl, 0, 2)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'released' })
    } catch (error) {
      try { if (db && db.isTransaction) db.exec('ROLLBACK;') } catch {}
      try { db?.close() } catch {}
      Atomics.store(ctrl, 0, -1)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'error', message: error?.message ?? String(error) })
    }
  `
  const worker = new Worker(workerScript, {
    eval: true,
    workerData: { dbPath, mode, holdMs, ctrlBuf: ctrl.buffer },
  })
  let settledReleased
  const released = new Promise((resolve) => { settledReleased = resolve })
  const locked = new Promise((resolve, reject) => {
    worker.on('message', (msg) => {
      if (msg?.type === 'locked') resolve()
      else if (msg?.type === 'released') settledReleased()
      else if (msg?.type === 'error') {
        settledReleased()
        reject(new Error(`lock holder worker failed: ${msg.message}`))
      }
    })
    worker.on('error', (err) => {
      settledReleased()
      reject(err)
    })
  })
  const release = async () => {
    Atomics.store(ctrl, 1, 1)
    Atomics.notify(ctrl, 1)
    await released
    await worker.terminate().catch(() => {})
  }
  t.after(async () => {
    await release()
  })
  await locked
  return { release, released }
}

function makeFakeAdapterEnv(t, coordDb, { schedulerRetryInitialMs = 30, schedulerRetryMaxMs = 80, schedulerReconcileIntervalMs = 0 } = {}) {
  const dir = makeTempDir(t, 'dsb-adapter-busy-')
  const followups = []
  const cleanups = []
  const warnings = []
  const agent = {
    id: 'sess-worker',
    status: 'idle',
    session: { id: 'sess-worker', snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts }) },
    cancel() {},
  }
  const agentsMap = new Map([['sess-worker', agent]])
  const ctx = {
    sessionController: {
      capabilities: {},
      async resolveAgent(sessionId) {
        const found = agentsMap.get(sessionId)
        return found ? { agent: found } : { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
      },
    },
    sessions: { async flush() {} },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
  }
  const rt = {
    ctx,
    home: dir,
    coordDb,
    existingCoordDb: () => coordDb,
    readOnly: () => undefined,
    schedulerRetryInitialMs,
    schedulerRetryMaxMs,
    schedulerReconcileIntervalMs,
    resolveAgent: async (sessionId) => agentsMap.get(sessionId),
    chatOf: () => 'sess-worker',
    botOf: () => ({ id: 'bot-worker', name: 'Worker', sessionId: 'sess-worker' }),
    warn: (...args) => warnings.push(args.map(a => String(a)).join(' ')),
  }
  installAdapter(rt)
  t.after(() => {
    while (cleanups.length > 0) cleanups.pop()()
  })
  return { rt, agent, followups, warnings }
}

test('isSqliteBusyError classifies SQLITE_BUSY / SQLITE_LOCKED accurately without catching corrupt, disk, constraint, or lease-loss errors', () => {
  // True positives: primary and extended SQLITE_BUSY (5) / SQLITE_LOCKED (6)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 261 })), true) // SQLITE_BUSY_RECOVERY
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 })), true) // SQLITE_BUSY_SNAPSHOT
  assert.equal(isSqliteBusyError(Object.assign(new Error('database table is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 6 })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database table is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 262 })), true) // SQLITE_LOCKED_SHAREDCACHE
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('locked'), { code: 'SQLITE_LOCKED' })), true)
  assert.equal(
    isSqliteBusyError(new CoordinationError('coordination/open_failed', 'open failed', {
      cause: Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    })),
    true,
  )

  // True negatives: non-lock SQLite errors, corrupt recovery failures, disk I/O, write lease loss
  assert.equal(isSqliteBusyError(Object.assign(new Error('database disk image is malformed'), { code: 'ERR_SQLITE_ERROR', errcode: 11 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('UNIQUE constraint failed'), { code: 'ERR_SQLITE_ERROR', errcode: 19 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('attempt to write a readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 })), false)
  assert.equal(
    isSqliteBusyError(new CoordinationError('coordination/corrupt_backup_failed', 'backup failed', {
      cause: Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    })),
    false,
  )
  assert.equal(isSqliteBusyError(Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('readonly'), { code: 'coordination/readonly' })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('disk error'), { code: 'EIO' })), false)
  assert.equal(isSqliteBusyError(new Error('database is locked')), false)
  assert.equal(isSqliteBusyError(null), false)
  assert.equal(isSqliteBusyError(undefined), false)
})

test('real dual-connection write lock contention on BEGIN IMMEDIATE recovers via bounded backoff retry', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-begin-')
  const dbPath = join(dir, 'coordination.sqlite')
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 4,
    busyRetryBaseMs: 20,
    busyRetryBudgetMs: 600,
  })
  t.after(() => db.close())

  const { work: created } = db.createWork({
    workId: 'w-busy-begin',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-busy-begin',
    sessionId: 'sess-worker',
    title: 'Busy BEGIN test',
  })
  db.receiveMessage({
    workId: created.workId,
    kind: 'request',
    dedupKey: 'req-busy-begin',
    senderAddress: 'user',
    bodyPreview: 'run task',
    payload: { text: 'run task' },
    wake: true,
  })

  // Hold a real cross-thread BEGIN IMMEDIATE write lock longer than busyTimeoutMs (15ms)
  // so the first attempt hits SQLITE_BUSY and bounded backoff retries acquire the lock cleanly.
  const holder = await startLockHolder(t, { dbPath, mode: 'write', holdMs: 80 })
  const claimed = db.claimReady({ workId: created.workId, owner: 'test-runner' })
  await holder.released

  assert.ok(claimed, 'claimReady must succeed after transient write lock clears')
  assert.equal(claimed.work.workId, created.workId)
  assert.equal(claimed.work.status, 'running')
})

test('real dual-connection reader lock under DELETE journal mode retries COMMIT on SQLITE_BUSY without re-executing transaction body', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-commit-')
  const dbPath = join(dir, 'coordination.sqlite')
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 4,
    busyRetryBaseMs: 20,
    busyRetryBudgetMs: 600,
  })
  t.after(() => db.close())

  // Seed initial row so the readonly worker holds a real SHARED lock on the DB pages.
  db.createWork({
    workId: 'w-seed',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-seed',
    sessionId: 'sess-worker',
    title: 'Seed work',
  })

  // Under DELETE journal mode, BEGIN IMMEDIATE acquires RESERVED (compatible with SHARED),
  // fn() runs once, and COMMIT hits SQLITE_BUSY upgrading RESERVED -> EXCLUSIVE until the
  // concurrent reader releases its SHARED lock.
  const holder = await startLockHolder(t, { dbPath, mode: 'read', holdMs: 80 })
  let bodyExecutions = 0
  const result = db.transaction(() => {
    bodyExecutions += 1
    return db.createWork({
      workId: 'w-commit-retry',
      botId: 'bot-worker',
      kind: 'task',
      logicalAddress: 'task:w-commit-retry',
      sessionId: 'sess-worker',
      title: 'Committed after SHARED lock released',
    })
  })
  await holder.released

  assert.equal(bodyExecutions, 1, 'transaction body must execute strictly once when COMMIT retries on SQLITE_BUSY')
  assert.equal(result.work.workId, 'w-commit-retry')
  assert.equal(db.getWork('w-commit-retry')?.title, 'Committed after SHARED lock released')
})

test('non-lock errors (SQLITE_CONSTRAINT, ELOCKLOST writeFence, domain throw) are never retried by transaction()', (t) => {
  const dir = makeTempDir(t, 'dsb-busy-nonlock-')
  const dbPath = join(dir, 'coordination.sqlite')
  let leaseLost = false
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 20,
    busyRetries: 5,
    busyRetryBaseMs: 50,
    writeFence: () => {
      if (leaseLost) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
  })
  t.after(() => db.close())

  db.createWork({
    workId: 'w-dup',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-dup',
    sessionId: 'sess-worker',
    title: 'Original',
  })

  // 1. Real SQLite constraint failure (ERR_SQLITE_ERROR errcode 19) inside transaction -> 0 retries, immediate throw.
  let realConstraintErr
  const rawProbe = new DatabaseSync(dbPath)
  try {
    rawProbe.prepare(
      "INSERT INTO works (work_id, bot_id, kind, logical_address, status, priority, revision, root_work_id, created_at, updated_at) VALUES ('w-dup', 'bot-worker', 'task', 'task:w-dup', 'idle', 'background', 1, 'w-dup', 1, 1)",
    ).run()
  } catch (err) {
    realConstraintErr = err
  } finally {
    rawProbe.close()
  }
  assert.equal(realConstraintErr?.code, 'ERR_SQLITE_ERROR')
  assert.equal((realConstraintErr?.errcode ?? 0) & 0xff, 19, 'must capture real SQLITE_CONSTRAINT error')
  assert.equal(isSqliteBusyError(realConstraintErr), false)

  let constraintAttempts = 0
  const t0 = performance.now()
  assert.throws(
    () => {
      db.transaction(() => {
        constraintAttempts += 1
        throw realConstraintErr
      })
    },
    err => err === realConstraintErr,
  )
  assert.equal(constraintAttempts, 1, 'constraint error must not retry transaction body')
  assert.ok(performance.now() - t0 < 200, 'non-lock error must fail immediately without retry backoff')

  // 2. Write fence loss (ELOCKLOST) -> 0 retries, immediate throw.
  leaseLost = true
  let fenceBodyRuns = 0
  const t1 = performance.now()
  assert.throws(
    () => db.transaction(() => { fenceBodyRuns += 1 }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(fenceBodyRuns, 0)
  assert.ok(performance.now() - t1 < 100, 'write lease loss must fail immediately without retry backoff')
})

test('sustained SQLITE_BUSY past sync budget does not crash host via void kickScheduler/reconcileScheduler, logs warning, and recovers automatically via scheduler backoff', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-sustained-')
  const dbPath = join(dir, 'coordination.sqlite')
  const dbWarnings = []
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 2,
    busyRetryBaseMs: 10,
    busyRetryBudgetMs: 70,
    onWarn: (...args) => dbWarnings.push(args.map(a => String(a)).join(' ')),
  })
  t.after(() => db.close())

  const { work: created } = db.createWork({
    workId: 'w-sustained-busy',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-sustained-busy',
    sessionId: 'sess-worker',
    title: 'Recover after sustained lock',
  })
  db.receiveMessage({
    workId: created.workId,
    kind: 'request',
    dedupKey: 'req-sustained-busy',
    senderAddress: 'user',
    bodyPreview: 'execute after lock clears',
    payload: { text: 'execute after lock clears' },
    wake: true,
  })

  const { rt, followups, warnings } = makeFakeAdapterEnv(t, db, {
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 80,
    schedulerReconcileIntervalMs: 0,
  })

  const unhandledRejections = []
  const onUnhandled = (reason) => unhandledRejections.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  // Hold the write lock manually well beyond syncBusyBudgetMs (70ms) so BOTH
  // reconcileRuntimeInvariants and claimReady fail with real ERR_SQLITE_ERROR (code 5).
  const holder = await startLockHolder(t, { dbPath, mode: 'write', holdMs: 0 })

  // Exact Issue #4574 crash trigger: reconcile hits SQLITE_BUSY and fire-and-forget
  // `void rt.kickScheduler()` hits claimReady -> SQLITE_BUSY without an attached `.catch()`.
  const reconcileRes = rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  assert.equal(reconcileRes.busy, true, 'reconcileScheduler must report busy state when SQLITE_BUSY occurs')

  void rt.kickScheduler()
  await delay(130)

  assert.equal(unhandledRejections.length, 0, 'transient SQLITE_BUSY must never escape as an unhandledRejection')
  assert.ok(
    warnings.some(msg => /database is locked/i.test(msg)),
    `adapter must log visible database-is-locked warning (got: ${JSON.stringify(warnings)})`,
  )
  assert.ok(
    dbWarnings.some(msg => /lock contention/i.test(msg)),
    `coordination-db must log lock contention when sync retries exhaust (got: ${JSON.stringify(dbWarnings)})`,
  )
  assert.equal(followups.length, 0, 'work must not have dispatched while lock was held')

  // Release the external lock and verify the scheduler backoff timer automatically
  // claims and dispatches the durable ready work with zero manual intervention.
  await holder.release()
  const deadline = Date.now() + 2000
  while (followups.length === 0 && Date.now() < deadline) {
    await delay(25)
  }

  assert.equal(unhandledRejections.length, 0, 'recovery path must not emit unhandledRejections')
  assert.equal(followups.length, 1, 'work must automatically claim and dispatch once SQLITE_BUSY clears')
  assert.equal(db.getWork(created.workId)?.status, 'running')
})

test('non-lock fatal SQLite errors (SQLITE_CORRUPT / SQLITE_FULL) still propagate to explicit kickScheduler callers while periodic reconcile logs without killing the timer', async (t) => {
  const corruptError = Object.assign(new Error('database disk image is malformed'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 11,
  })
  let reconcileCalls = 0
  const fakeDb = {
    readonly: false,
    isClosed: () => false,
    claimReady() { throw corruptError },
    listWorks: () => [],
    peekReady: () => [],
    reconcileRuntimeInvariants() {
      reconcileCalls += 1
      throw corruptError
    },
  }
  const { rt, warnings } = makeFakeAdapterEnv(t, fakeDb, {
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 80,
    schedulerReconcileIntervalMs: 50,
  })

  // Explicit awaiter MUST receive the non-lock fatal SQLite error (never swallowed as busy).
  await assert.rejects(
    () => rt.kickScheduler(),
    err => err === corruptError && err.errcode === 11,
  )
  assert.ok(
    warnings.some(msg => /malformed/i.test(msg)),
    `non-lock fatal error must still be logged visibly (got: ${JSON.stringify(warnings)})`,
  )

  // Periodic reconcile timer keeps running across non-lock errors instead of crashing or dying.
  const deadline = Date.now() + 1000
  while (reconcileCalls < 2 && Date.now() < deadline) {
    await delay(25)
  }
  assert.ok(reconcileCalls >= 2, `periodic reconcile timer must stay alive after errors (got ${reconcileCalls} calls)`)
})
