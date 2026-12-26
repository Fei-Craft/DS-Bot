import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plainSearchText, rowSearchText } from '../src/client/lazy-render.js'

test('plainSearchText preserves identifier and URL underscores while stripping boundary emphasis', () => {
  assert.equal(plainSearchText('foo_bar_baz'), 'foo_bar_baz')
  assert.equal(plainSearchText('https://example.com/a_b_c?x=y_z'), 'https://example.com/a_b_c?x=y_z')
  assert.equal(plainSearchText('_em_'), 'em')
  assert.equal(plainSearchText('__strong__'), 'strong')
  assert.equal(plainSearchText('a _em_ b __strong__ c'), 'a em b strong c')
  assert.equal(plainSearchText('**bold** and *em*'), 'bold and em')
  assert.equal(plainSearchText('foo*bar*baz'), 'foobarbaz')
})

test('rowSearchText separates multiple bubbles so snippets cannot match across them', () => {
  const bubble = text => ({ textContent: text })
  const row = { querySelectorAll: () => [bubble('alpha'), bubble('beta')] }
  const joined = rowSearchText(row)
  assert.equal(joined, 'alpha\u0000beta')
  assert.ok(!joined.replace(/\s+/g, '').includes('alphabeta'))
})
