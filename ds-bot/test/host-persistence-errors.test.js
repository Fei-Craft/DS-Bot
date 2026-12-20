import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { format } from 'node:util'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { isWriteLeaseLossError, warnPersistenceError, WRITE_LEASE_LOSS_CODES } from '../src/host/errors.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installMemory } from '../src/host/memory.js'
import { install as installStore } from '../src/host/store.js'

const tempDirs = []
function makeHome(prefix = 'dsb-persist-err-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeMinimalCtx({ agentsMap = new Map(), flushImpl = async () => {} } = {}) {
  const listeners = new Map()
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async prompt(request) { return { accepted: true, sessionId: request.sessionId } },
      async resolveAgent(sessionId) {
        const agent = agentsMap.get(sessionId)
        if (!agent) return { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
        return { agent }
      },
    },
    sessions: {
      flush: flushImpl,
    },
    systemPrompt: {
      section() { return () => {} },
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        if (!arr) return
        const idx = arr.indexOf(handler)
        if (idx !== -1) arr.splice(idx, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => agentsMap.get(id),
          list: () => [...agentsMap.values()],
        }
      }
      return undefined
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    },
    async disposeAll() {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    },
  }
}

describe('host persistence error helper (errors.js)', () => {
  it('suppresses expected write-lease loss codes and disposed state, and logs unexpected errors via rt.warn', () => {
    const warnings = []
    const rt = { warn: (...args) => warnings.push(format(...args)) }

    for (const code of ['ELOCKLOST', 'bot/read-only', 'coordination/readonly', 'coordination/closed', 'plugin/disposed']) {
      assert.equal(WRITE_LEASE_LOSS_CODES.has(code), true)
      const err = Object.assign(new Error(`expected ${code}`), { code })
      assert.equal(isWriteLeaseLossError(err), true)
      assert.equal(warnPersistenceError(rt, 'saving state', err), false)
    }
    assert.equal(warnings.length, 0, 'expected write-lease loss errors must not emit warnings')

    const unexpected = new Error('SQLITE_IOERR: disk I/O error')
    assert.equal(isWriteLeaseLossError(unexpected), false)
    assert.equal(warnPersistenceError(rt, 'acknowledging inbox', unexpected, { disposed: true }), false)
    assert.equal(warnings.length, 0, 'disposed host must not emit warnings')

    assert.equal(warnPersistenceError(rt, 'acknowledging inbox', unexpected), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /ds-bot: acknowledging inbox failed: SQLITE_IOERR: disk I\/O error/)

    // Internal programming and errno errors retain their stack trace for debugging.
    warnings.length = 0
    const bug = new TypeError('cannot read properties of undefined')
    assert.equal(warnPersistenceError(rt, 'flushing state', bug), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /ds-bot: flushing state failed: TypeError: cannot read properties of undefined/)
    assert.match(warnings[0], /\n\s+at /)

    warnings.length = 0
    const fsErr = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    assert.equal(warnPersistenceError(rt, 'writing snapshot', fsErr), true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /ds-bot: writing snapshot failed: Error: disk full/)
    assert.match(warnings[0], /\n\s+at /)
  })
})

describe('dsh-adapter.js ack-before-mark gating', () => {
  it('skips markWorkDeliveredPairs and warns when coordDb.ackInboxSeq or coordDb.ackInbox throws unexpectedly, stays quiet on write-lease loss, and marks on success', async () => {
    const home = makeHome('dsb-ack-guard-')
    const ctx = makeMinimalCtx()
    const warnings = []
    const deliveredPairs = []
    const rt = {
      ctx,
      home,
      config: {},
      statePath: join(home, 'state.json'),
      warn: (...args) => warnings.push(format(...args)),
      readOnly: () => undefined,
      markPairExchangeDelivered: entry => deliveredPairs.push(entry),
    }

    installCoordDb(rt)
    installAdapter(rt)
    try {
      const { work } = rt.coordDb.ensureForegroundWork({
        botId: 'bot-a',
        sessionId: 'sess-a',
      })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        senderBotId: 'bot-b',
        bodyPreview: 'first',
        payload: { pairExchange: { id: 'ex-1', from: 'bot-b', to: 'bot-a' } },
        wake: true,
      })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        senderBotId: 'bot-b',
        bodyPreview: 'second',
        payload: { pairExchange: { id: 'ex-2', from: 'bot-b', to: 'bot-a' } },
        wake: true,
      })
      const [row1, row2] = rt.coordDb.listInbox(work.workId)
      assert.equal(Number.isInteger(row1?.seq), true)
      assert.equal(Number.isInteger(row2?.seq), true)

      const realAckInboxSeq = rt.coordDb.ackInboxSeq.bind(rt.coordDb)
      const realAckInbox = rt.coordDb.ackInbox.bind(rt.coordDb)

      // 1) Unexpected ackInboxSeq failure -> warns and does NOT advance deliveredPairs.
      rt.coordDb.ackInboxSeq = () => { throw new Error('SQLITE_BUSY: database is locked') }
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 1,
        source: { coordWorkId: work.workId, coordExactSeq: row1.seq },
      })
      assert.equal(deliveredPairs.length, 0, 'failed ackInboxSeq must not mark delivered pairs')
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /acknowledging exact inbox seq .* failed: SQLITE_BUSY/)

      // 2) Expected write-lease loss on ackInboxSeq -> stays quiet and does NOT advance deliveredPairs.
      warnings.length = 0
      rt.coordDb.ackInboxSeq = () => {
        throw Object.assign(new Error('read-only'), { code: 'coordination/readonly' })
      }
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 1,
        source: { coordWorkId: work.workId, coordExactSeq: row1.seq },
      })
      assert.equal(deliveredPairs.length, 0, 'read-only ackInboxSeq must not mark delivered pairs')
      assert.equal(warnings.length, 0, 'expected write-lease loss must stay silent')

      // 3) Unexpected ackInbox failure -> warns and does NOT advance deliveredPairs.
      rt.coordDb.ackInboxSeq = realAckInboxSeq
      rt.coordDb.ackInbox = () => { throw new Error('SQLITE_CORRUPT: malformed') }
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 2,
        source: { coordWorkId: work.workId, coordThroughSeq: row2.seq },
      })
      assert.equal(deliveredPairs.length, 0, 'failed ackInbox must not mark delivered pairs')
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /acknowledging inbox through seq .* failed: SQLITE_CORRUPT/)

      // 4) Expected write-lease loss on ackInbox -> stays quiet and does NOT advance deliveredPairs.
      warnings.length = 0
      rt.coordDb.ackInbox = () => {
        throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      }
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 2,
        source: { coordWorkId: work.workId, coordThroughSeq: row2.seq },
      })
      assert.equal(deliveredPairs.length, 0, 'lock-lost ackInbox must not mark delivered pairs')
      assert.equal(warnings.length, 0, 'expected ELOCKLOST must stay silent')

      // 5) Successful ackInboxSeq and ackInbox -> advances deliveredPairs.
      rt.coordDb.ackInbox = realAckInbox
      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 3,
        source: { coordWorkId: work.workId, coordExactSeq: row1.seq },
      })
      assert.equal(deliveredPairs.some(d => d.id === 'ex-1' && d.sessionId === 'sess-a'), true)

      rt.notifyTurnLifecycle({
        type: 'turn/user-message',
        sessionId: 'sess-a',
        turn: 4,
        source: { coordWorkId: work.workId, coordThroughSeq: row2.seq },
      })
      assert.equal(deliveredPairs.some(d => d.id === 'ex-2' && d.sessionId === 'sess-a'), true)
      assert.equal(warnings.length, 0)

      // 6) Unexpected coordDb.listInbox failure inside markWorkDeliveredPairs emits a warning.
      const realListInbox = rt.coordDb.listInbox.bind(rt.coordDb)
      rt.coordDb.listInbox = () => { throw new Error('SQLITE_IOERR: listInbox read failed') }
      try {
        rt.notifyTurnLifecycle({
          type: 'turn/user-message',
          sessionId: 'sess-a',
          turn: 5,
          source: { coordWorkId: work.workId, coordExactSeq: row1.seq },
        })
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /marking exact delivered pairs for .* failed: SQLITE_IOERR: listInbox read failed/)

        warnings.length = 0
        rt.notifyTurnLifecycle({
          type: 'turn/user-message',
          sessionId: 'sess-a',
          turn: 6,
          source: { coordWorkId: work.workId, coordThroughSeq: row2.seq },
        })
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /marking delivered pairs for .* failed: SQLITE_IOERR: listInbox read failed/)
      } finally {
        rt.coordDb.listInbox = realListInbox
      }
    } finally {
      await ctx.disposeAll()
    }
  })
})

describe('store.js adoptAfterReclaim rejection logging', () => {
  it('logs unexpected adoptAfterReclaim failures via rt.warn while still throwing ELOCKLOST', async () => {
    const home = makeHome('dsb-store-reclaim-')
    const statePath = join(home, 'state.json')
    const baseState = {
      version: 1,
      mainBotIds: [],
      bots: {},
      rooms: {},
      agents: {},
      sections: [],
      exchanges: [],
      exchangeTurns: {},
      revision: 1,
    }
    writeFileSync(statePath, JSON.stringify(baseState))
    const ctx = makeMinimalCtx()
    const warnings = []
    const rt = {
      ctx,
      home,
      statePath,
      config: {},
      warn: (...args) => warnings.push(format(...args)),
    }

    installStore(rt)
    try {
      await rt.load()
      // Force adoptAfterReclaim() to reject with an unexpected error when notifyStoreSync runs,
      // after an external edit to state.json under this host's lock triggers ensureLock.
      rt.onStoreSync = () => { throw new Error('unexpected sync adoption failure') }
      writeFileSync(statePath, JSON.stringify({ ...baseState, revision: 2, prefs: { external: true } }))
      rt.state.prefs.triggered = true

      let saveErr
      try {
        await rt.save({ required: true })
      } catch (error) {
        saveErr = error
      }
      assert.ok(saveErr, 'required save must reject when state.json changed under lock')
      assert.equal(saveErr.code, 'ELOCKLOST')

      // Allow the background adoptAfterReclaim().catch(...) to settle.
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(
        warnings.some(msg => msg.includes('adopting state after lock reclaim failed: unexpected sync adoption failure')),
        true,
        `expected adoptAfterReclaim warning, got: ${JSON.stringify(warnings)}`,
      )
    } finally {
      await ctx.disposeAll()
    }
  })
})

describe('groups.js ledger.written and session flush rejection logging', () => {
  it('logs unexpected session flush and ledger.written rejections via rt.warn without unhandled rejections and suppresses write-lease loss errors', async () => {
    const home = makeHome('dsb-groups-flush-')
    const warnings = []
    const flushErrors = [
      new Error('ENOSPC: no space left on device'),
      Object.assign(new Error('read only'), { code: 'bot/read-only' }),
    ]
    const removedIds = []
    const memberAgent = {
      id: 'sess-member-1',
      session: { id: 'sess-member-1' },
      inbox: {
        nextStep: [],
        nextTurn: [
          { id: 'msg-1', source: { kind: SOURCE_KIND, role: 'room', roomId: 'room-1', ledgerDispatchSeqs: [1] } },
        ],
        remove(id) {
          removedIds.push(id)
          const idx = this.nextTurn.findIndex(m => m.id === id)
          if (idx !== -1) {
            this.nextTurn.splice(idx, 1)
            return true
          }
          return false
        },
      },
    }
    const ctx = makeMinimalCtx({
      agentsMap: new Map([[memberAgent.id, memberAgent]]),
      flushImpl: async () => {
        const next = flushErrors.shift()
        if (next) throw next
      },
    })
    const room = {
      id: 'room-1',
      name: 'Test Room',
      members: ['bot-1'],
      sessions: { 'bot-1': memberAgent.id },
      log: [],
      seq: 1,
    }
    const ledgerRecords = [
      { event: 'dispatched', targetSeq: 1, all: true, cancelled: true },
    ]
    let writtenImpl = async () => {}
    const rt = {
      ctx,
      home,
      config: {},
      teamTools: [],
      state: { bots: { 'bot-1': { id: 'bot-1', name: 'Bot1' } }, rooms: { 'room-1': room } },
      warn: (...args) => warnings.push(format(...args)),
      readOnly: () => undefined,
      roomOf: id => (id === 'room-1' ? room : undefined),
      botOf: id => (id === 'bot-1' ? { id: 'bot-1', name: 'Bot1' } : undefined),
      own: (t, k) => (t != null && Object.hasOwn(t, k) ? t[k] : undefined),
      groupOwners: new Map([[memberAgent.id, { roomId: 'room-1', botId: 'bot-1' }]]),
      pastOwners: new Map(),
      roomInbox: new Map(),
      roomProgress: new Map(),
      live: new Map(),
      deletingRooms: new Set(),
      sessionOfRoom: () => 'sess-room-1',
      load: async () => {},
      resolveAgent: async () => undefined,
      ledger: {
        importer: () => {},
        hasBook: () => true,
        records: () => ledgerRecords,
        persistedGen: () => 1,
        append: (_book, record) => { ledgerRecords.push(record) },
        written: (...args) => writtenImpl(...args),
      },
    }

    installGroups(rt)
    try {
      // 1) Trigger agent/created for the member session: prunes cancelled room inbox item and calls ctx.sessions.flush.
      ctx.emit('agent/created', { agent: memberAgent })
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(removedIds, ['msg-1'])
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /flushing member session sess-member-1 after pruning cancelled room inbox failed: ENOSPC/)

      // 2) Re-add item and trigger again with expected bot/read-only error: must stay quiet.
      warnings.length = 0
      memberAgent.inbox.nextTurn.push({ id: 'msg-2', source: { kind: SOURCE_KIND, role: 'room', roomId: 'room-1', ledgerDispatchSeqs: [1] } })
      ctx.emit('agent/created', { agent: memberAgent })
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(removedIds, ['msg-1', 'msg-2'])
      assert.equal(warnings.length, 0, 'expected bot/read-only flush error must stay silent')

      // 3) Unexpected rt.ledger.written rejection during stopOtherRoomWork emits rt.warn without throwing.
      rt.roomProgress.set('round-1', {
        roomId: 'room-1',
        status: 'running',
        slots: [{ id: 'bot-1', status: 'waiting', ledgerDispatchSeqs: new Set([2]) }],
      })
      writtenImpl = async () => { throw new Error('EIO: ledger fsync failed') }
      await rt.stopOtherRoomWork('room-1')
      assert.equal(
        warnings.some(msg => msg.includes('persisting room ledger group-room-1 failed: EIO: ledger fsync failed')),
        true,
        `expected ledger.written warning, got: ${JSON.stringify(warnings)}`,
      )

      // 4) Expected write-lease loss on rt.ledger.written stays silent.
      warnings.length = 0
      rt.roomProgress.set('round-1', {
        roomId: 'room-1',
        status: 'running',
        slots: [{ id: 'bot-1', status: 'waiting', ledgerDispatchSeqs: new Set([3]) }],
      })
      writtenImpl = async () => { throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' }) }
      await rt.stopOtherRoomWork('room-1')
      assert.equal(warnings.length, 0, 'expected ELOCKLOST on ledger.written must stay silent')
    } finally {
      await ctx.disposeAll()
    }
  })
})

describe('memory.js async writeText rejection logging', () => {
  it('logs unexpected async writeText failures via rt.warn without unhandled rejections and stays silent on write-lease loss', async () => {
    const home = makeHome('dsb-memory-warn-')
    const ctx = makeMinimalCtx()
    const warnings = []
    let leaseBehavior = 'ok'
    const bot = { id: 'bot-1', sessionId: 'sess-other', name: 'MemBot' }
    const snapshotsDir = join(home, 'memory', 'snapshots')
    mkdirSync(snapshotsDir, { recursive: true })
    writeFileSync(join(snapshotsDir, 'sess-mem-1.md'), 'stale')
    writeFileSync(join(snapshotsDir, 'sess-mem-2.md'), 'stale')
    const rt = {
      ctx,
      home,
      config: {},
      teamTools: [],
      state: { bots: { 'bot-1': bot }, rooms: {}, prefs: {} },
      warn: (...args) => warnings.push(format(...args)),
      readOnly: () => undefined,
      load: async () => {},
      save: async () => {},
      botOf: id => (id === 'bot-1' ? bot : undefined),
      botBySession: sid => (sid === 'sess-mem-1' || sid === 'sess-mem-2' ? bot : undefined),
      selfOf: sid => (sid === 'sess-mem-1' || sid === 'sess-mem-2' ? bot.id : undefined),
      isMain: () => false,
      isPrivate: () => false,
      chatOf: () => 'sess-other',
      groupSessionsOf: () => [],
      groupOwners: new Map(),
      pastOwners: new Map(),
      roomOf: () => undefined,
      teamWriteLease: () => ({ id: 'lease-1' }),
      assertTeamWriteLease: () => {
        if (leaseBehavior === 'ioerr') throw new Error('EIO: simulated async disk write failure')
        if (leaseBehavior === 'locklost') throw Object.assign(new Error('lost lease'), { code: 'ELOCKLOST' })
      },
    }

    installMemory(rt)
    try {
      // Queue a pruneMemorySnapshots op so `snapshotOps.has('sess-mem-1')` is true when freshMemoryView -> markSeen
      // runs, exercising the queued async `writeText(seenPath(sessionId), time).catch(...)` path.
      const pruneRun = rt.pruneMemorySnapshots()
      await new Promise(resolve => setImmediate(resolve))
      leaseBehavior = 'ioerr'
      rt.freshMemoryView('sess-mem-1')
      await pruneRun
      await new Promise(resolve => setTimeout(resolve, 100))

      assert.equal(
        warnings.some(msg => msg.includes('saving memory place for sess-mem-1 failed: EIO: simulated async disk write failure')),
        true,
        `expected async writeText warning, got: ${JSON.stringify(warnings)}`,
      )

      // Now verify expected ELOCKLOST stays silent on the async writeText path.
      warnings.length = 0
      leaseBehavior = 'ok'
      writeFileSync(join(snapshotsDir, 'sess-mem-2.md'), 'stale')
      const pruneRun2 = rt.pruneMemorySnapshots()
      await new Promise(resolve => setImmediate(resolve))
      leaseBehavior = 'locklost'
      rt.freshMemoryView('sess-mem-2')
      await pruneRun2
      await new Promise(resolve => setTimeout(resolve, 100))

      assert.equal(
        warnings.some(msg => msg.includes('saving memory place for sess-mem-2 failed')),
        false,
        `expected ELOCKLOST on async writeText to stay silent, got: ${JSON.stringify(warnings)}`,
      )

      // Verify teardown window suppresses async writeText warnings once disposed.
      warnings.length = 0
      leaseBehavior = 'ok'
      writeFileSync(join(snapshotsDir, 'sess-mem-1.md'), 'stale')
      const pruneRun3 = rt.pruneMemorySnapshots()
      await new Promise(resolve => setImmediate(resolve))
      leaseBehavior = 'ioerr'
      rt.freshMemoryView('sess-mem-1')
      const disposeRun = ctx.disposeAll()
      await Promise.all([pruneRun3, disposeRun])
      await new Promise(resolve => setTimeout(resolve, 100))

      assert.equal(
        warnings.some(msg => msg.includes('saving memory place for sess-mem-1 failed')),
        false,
        `expected disposed async writeText failure to stay silent, got: ${JSON.stringify(warnings)}`,
      )
    } finally {
      await ctx.disposeAll()
    }
  })
})
