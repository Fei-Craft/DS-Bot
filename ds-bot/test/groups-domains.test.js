import test from 'node:test'
import assert from 'node:assert/strict'

import {
  alignGroupSessionLines,
  extractGroupSessionLines,
  isPass,
  lineText,
  lineWriteKeyOf,
  mentionsIn,
  referenceNote,
  stripOwnName,
} from '../src/host/groups/helpers.js'
import { createGroupsState } from '../src/host/groups/state.js'
import { createGroupLedgerContext } from '../src/host/groups/ledger-context.js'
import { createGroupDelegation } from '../src/host/groups/delegation.js'
import { createGroupPosting } from '../src/host/groups/posting.js'
import { createGroupRounds } from '../src/host/groups/rounds.js'
import { createGroupStopping } from '../src/host/groups/stopping.js'
import { createGroupRecovery } from '../src/host/groups/recovery.js'

function mockRt(overrides = {}) {
  return {
    ctx: {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get() { return undefined },
      on() { return () => {} },
      effect() {},
    },
    config: {},
    state: {
      bots: new Map(),
      rooms: new Map(),
      rounds: {},
      laterPosts: {},
    },
    live: new Map(),
    roomProgress: new Map(),
    groupOwners: new Map(),
    roomWaiters: new Map(),
    ledger: {
      importer() {},
      read: () => [],
      isPersisted: () => true,
    },
    own: (obj, key) => (obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined),
    readOnly: () => undefined,
    warn() {},
    load: async () => {},
    save: async () => {},
    botOf: () => undefined,
    roomOf: () => undefined,
    rooms: () => [],
    ...overrides,
  }
}

test('groups/helpers pure utilities parse mentions, pass markers, write keys, and session alignment', () => {
  assert.equal(isPass('[pass]'), true)
  assert.equal(isPass('  [PASS]  '), true)
  assert.equal(isPass('I will handle it'), false)

  assert.equal(stripOwnName('Alice', 'Alice: hello world'), 'hello world')
  assert.equal(stripOwnName('Alice', 'Bob: hello world'), 'Bob: hello world')

  const bots = [
    { id: 'bot-a', name: 'Alice' },
    { id: 'bot-b', name: 'Bob' },
  ]
  const mentioned = mentionsIn('Hey @Alice and @everyone, please check this', bots)
  assert.equal(mentioned.all, true)
  assert.deepEqual(mentioned.found.map(b => b.id), ['bot-a'])

  assert.equal(lineText({ who: 'User', text: 'hello' }), 'User: hello')
  assert.equal(lineWriteKeyOf('room-1', 42), 'group-room-1:42')
  assert.equal(typeof referenceNote([{ kind: 'session', title: 'Spec' }]), 'string')

  const extracted = extractGroupSessionLines([
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'Hi room' }], source: { kind: 'user' } } },
  ])
  assert.ok(Array.isArray(extracted))

  const aligned = alignGroupSessionLines([], extracted)
  assert.ok(aligned && typeof aligned === 'object')
})

test('groups/state initializes roomReports and respects read-only / db guards', () => {
  const deps = {}
  const rt = mockRt({ readOnly: () => 'readonly-mode' })
  const gs = createGroupsState(rt, deps)

  assert.equal(gs.bookOf('room-1'), 'group-room-1')
  assert.equal(gs.writes(), false)
  assert.equal(gs.writableDb(), null)
  assert.ok(gs.roomReports && typeof gs.roomReports.enterLate === 'function')
  assert.ok(gs.laterPosts instanceof Map)
  assert.ok(gs.roomStopGen instanceof Map)
})

test('groups/ledger-context tracks room activity contexts and line listeners without booting host', () => {
  const rt = mockRt()
  const deps = {}
  const gs = createGroupsState(rt, deps)
  const ledgerContext = createGroupLedgerContext({ rt, gs, deps })
  Object.assign(deps, ledgerContext)

  const room = { id: 'room-1', name: 'Alpha', members: ['bot-a'], sessions: {} }
  rt.roomOf = id => (id === 'room-1' ? room : undefined)

  const seen = []
  const off = ledgerContext.rt_onRoomLine(entry => seen.push(entry))
  assert.equal(typeof off, 'function')
  assert.equal(gs.roomLineListeners.size, 1)
  off()
  assert.equal(gs.roomLineListeners.size, 0)

  const ctxObj = ledgerContext.rt_groupActivityContext('room-1')
  assert.deepEqual(ctxObj, {})
  assert.equal(ledgerContext.rt_isRoomIdentityCancelled('room-1', 'nonexistent'), false)
})

test('groups/posting tracks held room steps and retry echo filtering using lightweight mocks', async () => {
  const rt = mockRt()
  const deps = {}
  const gs = createGroupsState(rt, deps)
  const posting = createGroupPosting({ rt, gs, deps })

  assert.equal(await posting.rt_roomStepText('s-1'), undefined)
  assert.equal(posting.rt_takeRoomSteps('s-1'), '')
  posting.forgetHeldSteps('s-1')

  const filtered = posting.rt_withoutLocalRoomRetryEchoes('s-1', { retried: false }, ['hello'])
  assert.deepEqual(filtered, ['hello'])
})

test('groups/rounds, groups/stopping, and groups/recovery handle idle and empty room states cleanly', async () => {
  const rt = mockRt()
  const deps = {}
  const gs = createGroupsState(rt, deps)
  const ledgerContext = createGroupLedgerContext({ rt, gs, deps })
  const delegation = createGroupDelegation({ rt, gs, deps })
  const rounds = createGroupRounds({ rt, gs, deps })
  const stopping = createGroupStopping({ rt, gs, deps })
  const recovery = createGroupRecovery({ rt, gs, deps })
  Object.assign(deps, ledgerContext, delegation, rounds, stopping, recovery)

  assert.equal(rounds.rt_roomActive('room-missing'), false)
  assert.deepEqual(rounds.rt_roomRounds('room-missing'), [])
  rounds.rt_clearRoomIdleStreak('room-missing')

  assert.equal(stopping.rt_roomBatchPending('room-missing'), false)
  const stoppedMissing = await stopping.stopRoomWork('room-missing')
  assert.equal(stoppedMissing, false)

  const recovered = await recovery.recoverPendingRoomLedgerDispatches()
  assert.equal(recovered, 0)
})
