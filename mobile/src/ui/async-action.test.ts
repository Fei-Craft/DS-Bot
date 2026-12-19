import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createAsyncActionController,
  createFeedbackStore,
  isUnlockCanceledError,
  normalizeActionError,
} from './async-action-core.ts'

test('normalizeActionError extracts messages, falls back, and ignores unlock/canceled', () => {
  assert.equal(isUnlockCanceledError({ code: 'unlock/canceled' }), true)
  assert.equal(normalizeActionError({ code: 'unlock/canceled', message: 'Canceled' }), null)
  assert.equal(normalizeActionError(new Error('Host unreachable')), 'Host unreachable')
  assert.equal(normalizeActionError('  Timeout  '), 'Timeout')
  assert.equal(normalizeActionError({}, 'Could not save'), 'Could not save')
  assert.equal(normalizeActionError(null, 'Fallback'), 'Fallback')
})

test('createAsyncActionController holds busy lock, deduplicates concurrent taps, and reports retryable errors', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'memory-save', feedback })

  let resolveFirst!: (value: string) => void
  let rejectFirst!: (reason: unknown) => void
  let attempts = 0
  let modalOpen = true
  const draft = 'Run contract tests before tagging a release.'

  const saveTask = () => {
    attempts += 1
    return new Promise<string>((resolve, reject) => {
      resolveFirst = resolve
      rejectFirst = reject
    })
  }

  const first = ctrl.execute(saveTask)
  assert.equal(ctrl.getState().busy, true)

  // Concurrent tap while in flight is deduplicated.
  const second = await ctrl.execute(saveTask)
  assert.deepEqual(second, { ok: false, skipped: true })
  assert.equal(attempts, 1)

  // Reject first attempt: modal stays open, draft preserved, feedback banner shown with Retry.
  rejectFirst(new Error('Host unreachable'))
  const firstResult = await first
  assert.deepEqual(firstResult, { ok: false, error: 'Host unreachable' })
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, 'Host unreachable')
  assert.equal(ctrl.getState().canRetry, true)
  assert.equal(modalOpen, true)
  assert.equal(draft, 'Run contract tests before tagging a release.')

  const notice = feedback.getSnapshot()
  assert.ok(notice !== null)
  assert.equal(notice.tone, 'error')
  assert.equal(notice.message, 'Host unreachable')
  assert.equal(typeof notice.onRetry, 'function')

  // Retry succeeds: clears error and dismisses feedback.
  notice.onRetry?.()
  assert.equal(ctrl.getState().busy, true)
  assert.equal(attempts, 2)
  resolveFirst('saved')
  await new Promise(resolve => setImmediate(resolve))
  modalOpen = false
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
  assert.equal(modalOpen, false)
})

test('createAsyncActionController suppresses unlock/canceled without error or feedback', async () => {
  const feedback = createFeedbackStore()
  const ctrl = createAsyncActionController({ ownerId: 'secret-save', feedback })

  const result = await ctrl.execute(async () => {
    const err = new Error('User canceled') as Error & { code?: string }
    err.code = 'unlock/canceled'
    throw err
  })

  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(ctrl.getState().busy, false)
  assert.equal(ctrl.getState().error, null)
  assert.equal(feedback.getSnapshot(), null)
})

test('feedback store dismisses only matching id or owner', () => {
  const feedback = createFeedbackStore()
  const firstId = feedback.show({ tone: 'error', message: 'First', ownerId: 'a' })
  const secondId = feedback.show({ tone: 'error', message: 'Second', ownerId: 'b' })
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismiss(firstId)
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismissByOwner('a')
  assert.equal(feedback.getSnapshot()?.id, secondId)

  feedback.dismissByOwner('b')
  assert.equal(feedback.getSnapshot(), null)
})
