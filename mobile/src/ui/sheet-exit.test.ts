import assert from 'node:assert/strict'
import { test } from 'node:test'
import { afterSheets, sheetUp } from './sheet-exit.ts'

test('what a sheet leads to waits until every sheet window is gone, and runs once', () => {
  const ran: string[] = []
  afterSheets(() => ran.push('none up'))
  assert.deepEqual(ran, ['none up'])
  const first = sheetUp()
  const second = sheetUp()
  afterSheets(() => ran.push('page'))
  first(); first()
  assert.deepEqual(ran, ['none up'], 'a second call for the same window does not count for the other')
  second()
  assert.deepEqual(ran, ['none up', 'page'])
  sheetUp()()
  assert.deepEqual(ran, ['none up', 'page'])
})
