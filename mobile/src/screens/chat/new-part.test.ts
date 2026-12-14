import assert from 'node:assert/strict'
import test from 'node:test'
import { NEW_PART_ARGS_REFUSAL, NEW_PART_ATTACHMENT_REFUSAL, NEW_PART_BROWSER_REFUSAL, NEW_PART_GROUP_REFUSAL, newPartCommand } from './new-part.ts'
import { setLang, t } from '../../ui/i18n.ts'

const dm = { chat: 'bot' as const, attachments: 0, allowed: true }

test('bare /new-part and its aliases in a Bot chat start a new part', () => {
  assert.deepEqual(newPartCommand('/new-part', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('  /NEW-PART  ', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换段', dm), { kind: 'run' })
  assert.deepEqual(newPartCommand('/换到新的一段', dm), { kind: 'run' })
})

test('ordinary text, look-alikes and DSH Agent chats are sent as messages', () => {
  assert.deepEqual(newPartCommand('hello', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-partner', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('please /new-part', dm), { kind: 'none' })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, chat: 'agent' }), { kind: 'none' })
  assert.deepEqual(newPartCommand('hello', { ...dm, chat: 'group' }), { kind: 'none' })
})

test('/new-part in a group chat is refused and never sent to the group', () => {
  assert.deepEqual(newPartCommand('/new-part', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part @Coder', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
  assert.deepEqual(newPartCommand('/换段', { ...dm, chat: 'group' }), { kind: 'refuse', message: NEW_PART_GROUP_REFUSAL })
})

test('/new-part with arguments, attachments or from a browser is refused and kept', () => {
  assert.deepEqual(newPartCommand('/new-part now', dm), { kind: 'refuse', message: NEW_PART_ARGS_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, attachments: 1 }), { kind: 'refuse', message: NEW_PART_ATTACHMENT_REFUSAL })
  assert.deepEqual(newPartCommand('/new-part', { ...dm, allowed: false }), { kind: 'refuse', message: NEW_PART_BROWSER_REFUSAL })
})

test('every refusal has a Chinese translation', () => {
  setLang('zh')
  try {
    for (const message of [NEW_PART_ARGS_REFUSAL, NEW_PART_ATTACHMENT_REFUSAL, NEW_PART_BROWSER_REFUSAL, NEW_PART_GROUP_REFUSAL]) {
      assert.notEqual(t(message), message)
    }
  } finally {
    setLang('system')
  }
})
