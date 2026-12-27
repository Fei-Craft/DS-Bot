import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { appendInbox, appendInboxItems, canAppendInbox, canPrependInbox, prependInbox } from '../src/host/inbox-ops.js'
import { install as installSteer } from '../src/host/steer.js'
import { fakeContext } from './fake-ctx.js'

function makeSpliceOnlyInbox(initialTurn = [], initialStep = []) {
  const nextTurn = [...initialTurn]
  const nextStep = [...initialStep]
  const splices = []
  return {
    nextTurn,
    nextStep,
    splices,
    remove(id) {
      for (const list of [nextStep, nextTurn]) {
        const idx = list.findIndex(item => item?.id === id)
        if (idx >= 0) {
          list.splice(idx, 1)
          return true
        }
      }
      return false
    },
    splice(lane, start, deleteCount, inserted = []) {
      splices.push({ lane, start, deleteCount, ids: inserted.map(m => m?.id) })
      const list = lane === 'next-step' ? nextStep : nextTurn
      return list.splice(start, deleteCount, ...inserted)
    },
  }
}

test('inbox-ops prefers splice, falls back to prepend/append, and degrades cleanly without mutators', () => {
  const spliceInbox = makeSpliceOnlyInbox([{ id: 't1' }], [{ id: 's1' }])
  assert.equal(canPrependInbox(spliceInbox), true)
  assert.equal(canAppendInbox(spliceInbox), true)
  assert.equal(prependInbox(spliceInbox, 'next-turn', { id: 't0' }), true)
  assert.equal(appendInbox(spliceInbox, 'next-step', { id: 's2' }), true)
  assert.equal(appendInboxItems(spliceInbox, 'next-turn', [{ id: 't2' }, { id: 't3' }]), true)
  assert.deepEqual(spliceInbox.nextTurn.map(m => m.id), ['t0', 't1', 't2', 't3'])
  assert.deepEqual(spliceInbox.nextStep.map(m => m.id), ['s1', 's2'])

  const legacyInbox = {
    nextTurn: [{ id: 't1' }],
    nextStep: [],
    prepend(lane, msg) { (lane === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
    append(lane, msg) { (lane === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
  }
  assert.equal(canPrependInbox(legacyInbox), true)
  assert.equal(canAppendInbox(legacyInbox), true)
  assert.equal(prependInbox(legacyInbox, 'next-turn', { id: 't0' }), true)
  assert.equal(appendInboxItems(legacyInbox, 'next-step', [{ id: 's1' }, { id: 's2' }]), true)
  assert.deepEqual(legacyInbox.nextTurn.map(m => m.id), ['t0', 't1'])
  assert.deepEqual(legacyInbox.nextStep.map(m => m.id), ['s1', 's2'])

  const readOnlyInbox = { nextTurn: [], nextStep: [] }
  assert.equal(canPrependInbox(readOnlyInbox), false)
  assert.equal(canAppendInbox(readOnlyInbox), false)
  assert.equal(prependInbox(readOnlyInbox, 'next-turn', { id: 'x' }), false)
  assert.equal(appendInbox(readOnlyInbox, 'next-turn', { id: 'x' }), false)
})

test('steerQueued and cut-batch folding work on splice-only inboxes without prepend/append and never drop messages when mutators are absent', () => {
  const ctx = fakeContext()
  const inbox = makeSpliceOnlyInbox([
    { id: 'u1', source: { kind: 'user' } },
    { id: 'u2', source: { kind: 'user' } },
    { id: 'u3', source: { kind: 'user' } },
  ])
  const agent = {
    id: 'dm-1',
    status: 'running',
    inbox,
    cancel() {},
    send(msg, lane) {
      inbox.splice(lane, (lane === 'next-step' ? inbox.nextStep : inbox.nextTurn).length, 0, [msg])
    },
    steer(msg) {
      // Simulate wakingAfterAbort landing the steered tail at the end of next-turn.
      inbox.splice('next-turn', inbox.nextTurn.length, 0, [msg])
    },
  }
  ctx.get = name => (name === 'agents' ? new Map([['dm-1', agent]]) : undefined)
  const rt = {
    ctx,
    chatOwners: new Map([['dm-1', 'b1']]),
    groupOwners: new Map(),
    botOf: () => ({ id: 'b1' }),
    markSteerCut() {},
    warn() {},
  }
  installSteer(rt)

  // Promote u1 + u2 via splice-only inbox; tail u2 lands at end of next-turn and must be hoisted to index 0 via splice.
  const res = rt.steerQueued('dm-1', ['u1', 'u2'])
  assert.deepEqual(res, { steered: 2 })
  assert.deepEqual(inbox.nextStep.map(m => m.id), ['u1'])
  assert.deepEqual(inbox.nextTurn.map(m => m.id), ['u2', 'u3'])

  // Without splice or append, steerQueued must refuse cleanly without removing messages.
  const noMutateInbox = {
    nextStep: [],
    nextTurn: [{ id: 'k1', source: { kind: 'user' } }, { id: 'k2', source: { kind: 'user' } }],
    remove(id) {
      const idx = this.nextTurn.findIndex(m => m.id === id)
      if (idx < 0) return false
      this.nextTurn.splice(idx, 1)
      return true
    },
  }
  agent.inbox = noMutateInbox
  const blocked = rt.steerQueued('dm-1', ['k1', 'k2'])
  assert.deepEqual(blocked, { steered: 0 })
  assert.deepEqual(noMutateInbox.nextTurn.map(m => m.id), ['k1', 'k2'])
})

test('groups recoverPendingRoomLedgerDispatches restores stopped-aborted claims on a splice-only inbox', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-splice-room-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', createdAt: 1 } },
    rooms: { r1: { id: 'r1', sessionId: 'room-s1', name: 'Desk', members: ['chief'], admin: 'chief', mode: 'everyone' } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    revision: 1,
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's-new' }), resolveAgent: async () => ({ agent: undefined }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const message = {
    id: 'msg-splice-owed',
    source: { kind: 'user', rpcId: 'rpc-splice-owed' },
    content: [{ type: 'text', text: 'Restore via splice' }],
  }
  const events = [
    { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [message] } },
    { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { seq: 3, type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } } },
  ]
  const inbox = makeSpliceOnlyInbox()
  const agent = {
    id: 'room-s1',
    status: 'idle',
    session: { id: 'room-s1', snapshotEvents: () => [...events] },
    inbox,
  }
  await rt.recoverPendingRoomLedgerDispatches('r1', agent)
  assert.equal(inbox.nextTurn.length, 1)
  assert.equal(inbox.nextTurn[0].id, 'msg-splice-owed')
  assert.equal(inbox.splices.length, 1)
})
