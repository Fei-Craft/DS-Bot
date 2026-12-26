import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateBubbleSize, lazyFallbackText, plainSearchText, rowSearchText } from '../src/client/lazy-render.js'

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

test('lazyFallbackText keeps code, lists and identifiers intact while dropping markdown noise', () => {
  assert.equal(lazyFallbackText('def f(__init__, *args, **kwargs):'), 'def f(__init__, *args, **kwargs):')
  assert.equal(lazyFallbackText('a * b * c'), 'a * b * c')
  assert.equal(lazyFallbackText('1. first\n2. second'), '1. first\n2. second')
  assert.equal(lazyFallbackText('## Title\n\n[text](https://x)'), 'Title\n\ntext')
  assert.equal(
    lazyFallbackText('before\n```python\n# comment\ndef __init__(self, *args, **kwargs):\n\n    pass\n```\nafter'),
    'before\n# comment\ndef __init__(self, *args, **kwargs):\n\n    pass\nafter',
  )
})

test('estimateBubbleSize reserves folded code preview height and clamps at 12000', () => {
  assert.equal(estimateBubbleSize('', { folded: true }).height, 68)
  assert.equal(estimateBubbleSize('', { folded: true, codeHead: 'a\nb\nc' }).height, 68 + 3 * 20 + 20)
  const prose = estimateBubbleSize('prose', { folded: true }).height
  assert.equal(estimateBubbleSize('prose', { folded: true, codeHead: 'a\nb' }).height, prose + 2 * 20 + 20 + 6)
  const huge = estimateBubbleSize('x', { folded: true, codeHead: 'line\n'.repeat(5000) })
  assert.equal(huge.height, 12000)
})
