import assert from 'node:assert/strict'
import test from 'node:test'
import { NEW_PART_ARGS_REFUSAL, NEW_PART_ATTACHMENT_REFUSAL, NEW_PART_BROWSER_REFUSAL, newPartCommand } from './new-part.ts'

const dm = { direct: true, attachments: 0, allowed: true }

test('bare /new-part and its aliases in a Bot chat start a new part', () => {
  assert.deepEqual(newPartCommand('/new-part', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('  /NEW-PART  ', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换段', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换到新的一段', dm), { kind: 'run' })
})

test('ordinary text, look-alikes and non-direct chats are sent as messages', () => {
  assert.deepEqual(newPartCommand('hello', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-partner', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('please /new-part', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, direct: false }), { kind: 'none' })
})

test('/new-part with arguments, attachments or from a browser is refused and kept', () => {
  assert.deepEqual(newPartCommand('/new-part now', dm), { kind: 'refuse', message: NEW_PART_ARGS_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, attachments: 1 }), { kind: 'refuse', message: NEW_PART_ATTACHMENT_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, allowed: false }), { kind: 'refuse', message: NEW_PART_BROWSER_REFUSAL })
})
