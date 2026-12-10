import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  approvalCallKey,
  approvalCardKey,
  approvalNoteKeys,
  approvalViewOf,
  foregroundApprovalsOf,
  interactionApprovalOf,
  interactionQuestionOf,
  isApprovalDrawnInAny,
  isApprovalDrawnInSession,
} from '../src/client/approval-match.js'

test('approvalViewOf normalizes host `tool` and DSH `toolName` payloads into one canonical shape', () => {
  const fromHost = approvalViewOf({
    id: 'apv-1',
    callId: 'call-1',
    tool: 'bash',
    reason: 'Run build',
    detail: { code: 'npm run build' },
    alwaysAllow: { scope: 'session', label: 'bash' },
  })
  assert.equal(fromHost.tool, 'bash')
  assert.equal(fromHost.callId, 'call-1')
  assert.equal(fromHost.detail.code, 'npm run build')
  assert.equal(fromHost.answerable, true)

  const fromDsh = approvalViewOf({
    key: 'approval:7',
    toolName: 'write_file',
    toolCallId: 'call-7',
    message: 'Write config',
    command: 'echo ok > cfg',
  })
  assert.equal(fromDsh.id, 'approval:7')
  assert.equal(fromDsh.tool, 'write_file')
  assert.equal(fromDsh.callId, 'call-7')
  assert.equal(fromDsh.reason, 'Write config')
  assert.equal(fromDsh.detail.code, 'echo ok > cfg')
  assert.equal(approvalViewOf(null), null)
})

test('interactionApprovalOf adapts real DSH PendingApproval class (private fields + decision mapping)', async () => {
  const recorded = []
  class FakePendingApproval {
    #settled = false
    constructor() {
      this.kind = 'approval'
      this.key = 'approval:42'
      this.toolName = 'exec_shell'
      this.callId = 'call-42'
      this.reason = 'Execute shell command'
      this.displayReason = { en: 'Execute shell command' }
    }
    get answerable() { return !this.#settled }
    async answer(decision) {
      if (this.#settled) throw new Error('already settled')
      this.#settled = true
      recorded.push(decision)
    }
  }

  const pi = new FakePendingApproval()
  const adapted = interactionApprovalOf(pi)
  assert.ok(adapted)
  assert.equal(adapted.tool, 'exec_shell')
  assert.equal(adapted.callId, 'call-42')
  assert.equal(adapted.approval.tool, 'exec_shell')
  assert.equal(adapted.approval.callId, 'call-42')
  assert.equal(adapted.approval.answerable, true)

  // Calling adapted.answer('allow') must bind `this` to `pi` (accessing `#settled`) and map to 'allowed-once'.
  await adapted.answer('allow')
  assert.deepEqual(recorded, ['allowed-once'])
  assert.equal(pi.answerable, false)

  // Verify 'reject' maps to 'rejected' on a fresh PendingApproval instance.
  const pi2 = new FakePendingApproval()
  const adapted2 = interactionApprovalOf(pi2)
  await adapted2.answer('reject')
  assert.deepEqual(recorded, ['allowed-once', 'rejected'])

  // Non-approval interactions return null; questions match interactionQuestionOf.
  const q = { kind: 'question', key: 'q1', questions: [{ id: '1', prompt: 'Pick one' }] }
  assert.equal(interactionApprovalOf(q), null)
  assert.equal(interactionQuestionOf(q), q)
  assert.equal(interactionQuestionOf(pi), null)
})

test('inline approval dedup matches both callId and id, and fails open when callId is absent', () => {
  const entryWithCall = { id: 'apv-10', callId: 'call-10', tool: 'bash' }
  assert.deepEqual(approvalNoteKeys(entryWithCall), [
    approvalCallKey('call-10'),
    approvalCardKey('apv-10'),
  ])

  const cardsByCall = { s1: { [approvalCallKey('call-10')]: 1 } }
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: 'other-id', callId: 'call-10' }), true)
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's2', { id: 'other-id', callId: 'call-10' }), false)

  const cardsById = { s1: { [approvalCardKey('apv-10')]: 1 } }
  assert.equal(isApprovalDrawnInSession(cardsById, 's1', { id: 'apv-10' }), true)

  // Fail-open safety invariant: when callId is missing and id does not match, NEVER suppress!
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: 'apv-missing-call' }), false)
  assert.equal(isApprovalDrawnInSession(cardsByCall, 's1', { id: '', callId: '' }), false)

  // DynamicIsland dedup checks across active session + part IDs.
  assert.equal(isApprovalDrawnInAny(cardsByCall, ['s0', 's1'], entryWithCall), true)
  assert.equal(isApprovalDrawnInAny(cardsByCall, ['s0', 's2'], entryWithCall), false)
})

test('foregroundApprovalsOf isolates foreground DM / Classic / subagent approvals from group and background tasks', () => {
  const approvals = [
    { id: 'dm-fg', botId: 'b1', answerable: true },
    { id: 'dm-bg', botId: 'b1', taskId: 'task-1', answerable: true },
    { id: 'room-apv', botId: 'b1', roomId: 'r1', answerable: true },
    { id: 'classic-fg', sessionId: 'c1', answerable: true },
    { id: 'classic-sub', sessionId: 'sub-1', answerable: true },
    { id: 'unanswerable', botId: 'b1', answerable: false },
  ]
  assert.deepEqual(foregroundApprovalsOf(approvals, 'b1', 's1').map(a => a.id), ['dm-fg'])
  assert.deepEqual(foregroundApprovalsOf(approvals, undefined, 'c1', null).map(a => a.id), ['classic-fg'])
  assert.deepEqual(foregroundApprovalsOf(approvals, undefined, 'c1', 'sub-1').map(a => a.id), ['classic-fg', 'classic-sub'])
})
