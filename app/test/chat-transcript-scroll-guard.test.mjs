import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const src = readFileSync(fileURLToPath(new URL('../ui/src/chat-transcript.js', import.meta.url)), 'utf8')

test('PR #3859 R11b: programmatic scrollTop writes sync tracked refs and ignore synchronous scroll events', () => {
  // Every programmatic write flows through the one guarded helper.
  const writes = [...src.matchAll(/[A-Za-z_$][\w$]*\.scrollTop\s*=/g)].map(match => match[0])
  assert.ok(writes.length > 0, 'expected at least one scrollTop write')
  assert.deepEqual([...new Set(writes)], ['node.scrollTop ='], `unexpected raw scrollTop writes: ${[...new Set(writes)]}`)

  const helper = src.slice(src.indexOf('const writeScrollTop'), src.indexOf('const pinTail'))
  assert.match(helper, /programmaticScrollRef\.current = true[\s\S]*node\.scrollTop = top[\s\S]*finally \{\s*programmaticScrollRef\.current = false/)
  assert.match(helper, /lastScrollTopRef\.current = top/, 'tracked scrollTop must be synced before the write')
  assert.match(helper, /lastScrollEndRef\.current = scrollEnd\(node\)/, 'tracked scroll end must be synced before the write')
  assert.match(src, /if \(programmaticScrollRef\.current\) return/, 'onScroll must ignore synchronous events from programmatic writes')
})
