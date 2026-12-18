import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseBadgeLabel } from '../src/shared/agent-routes.js'

test('badge labels drop invisible format characters and keep emoji joiners', () => {
  assert.deepEqual(parseBadgeLabel('\u200b'), { label: '', fits: true, reason: null })
  assert.deepEqual(parseBadgeLabel('\u0301'), { label: '', fits: true, reason: null })
  assert.deepEqual(parseBadgeLabel('A\u200bB'), { label: 'AB', fits: true, reason: null })
  assert.deepEqual(parseBadgeLabel('👨‍👩‍👧'), { label: '👨‍👩‍👧', fits: true, reason: null })
})

test('badge labels report grapheme and storage limits separately', () => {
  assert.deepEqual(parseBadgeLabel('代码🛠️Z'), { label: '代码🛠️', fits: false, reason: 'graphemes' })
  const tooLong = parseBadgeLabel('A' + 'B' + 'C' + '\u0301'.repeat(63))
  assert.equal(tooLong.label, 'AB')
  assert.equal(tooLong.fits, false)
  assert.equal(tooLong.reason, 'length')
})
