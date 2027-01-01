import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redactor } from '../src/host/secrets.js'
import { searchWordsOf } from '../src/host/memory-entries.js'
import { entryWords, pickRecalled, rankEntries } from '../src/host/memory-search.js'
import { historicalMentionSpans } from '../src/shared/mentions.js'

function makeRng(seed = 0x7f4a7c15) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s >>> 0
  }
}

// Reference implementation matching pre-Aho-Corasick linear `text.includes()` matching.
function referenceRedactor(entries, { anonymous = false, metadata = [] } = {}) {
  const minLength = anonymous ? 1 : 4
  const pairs = []
  const encodeUrl = v => encodeURIComponent(v).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const envName = name => `DSH_SECRET_${name}`
  const envFileName = name => `DSH_SECRET_FILE_${name}`
  const add = (seen, variant, label, short, priority) => {
    if (variant.length < minLength || seen.has(variant)) return
    seen.add(variant)
    pairs.push([variant, label, !anonymous && short, priority])
  }
  const addEncoded = (seen, raw, label, short, priority) => {
    add(seen, raw, label, short, priority)
    const escaped = JSON.stringify(raw).slice(1, -1)
    if (escaped !== raw) add(seen, escaped, label, short, priority)
    const encoded = raw.isWellFormed() ? encodeUrl(raw) : raw
    if (encoded !== raw && encoded !== escaped) add(seen, encoded, label, short, priority)
  }
  for (const { name, value } of entries) {
    if (typeof value !== 'string' || value.length < minLength) continue
    const label = anonymous ? '[secret]' : `[secret:${name}]`
    const multiline = /[\r\n]/.test(value)
    const lf = multiline ? value.replace(/\r\n?/g, '\n') : value
    const short = lf.length < 8
    const seen = new Set()
    addEncoded(seen, value, label, short, 0)
    const withoutTrailingNewlines = lf.replace(/\n+$/, '')
    if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.length >= 4) {
      addEncoded(seen, withoutTrailingNewlines, label, withoutTrailingNewlines.length < 8, 0)
    }
    const trimmed = lf.trim()
    if (trimmed !== lf && trimmed.length >= 4) {
      addEncoded(seen, trimmed, label, trimmed.length < 8, 0)
    }
    if (multiline) {
      const crlf = lf.replace(/\n/g, '\r\n')
      addEncoded(seen, lf, label, short, 0)
      addEncoded(seen, crlf, label, short, 0)
      if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.includes('\n') && withoutTrailingNewlines.length >= 4) {
        addEncoded(seen, withoutTrailingNewlines.replace(/\n/g, '\r\n'), label, withoutTrailingNewlines.length < 8, 0)
      }
      const spaced = lf.replace(/\n/g, ' ')
      if (spaced.length >= 8) addEncoded(seen, spaced, label, false, 1)
      const collapsed = lf.replace(/\s+/g, ' ').trim()
      if (collapsed.length >= 8) addEncoded(seen, collapsed, label, false, 1)
    }
  }
  for (const { name, purpose } of metadata) {
    if (name) {
      for (const token of [name, envName(name), envFileName(name)]) pairs.push([token, '[secret]', 'name', 0])
    }
    if (purpose) addEncoded(new Set(), purpose, '[secret]', false, 0)
  }
  pairs.sort((a, b) => b[0].length - a[0].length || a[3] - b[3])
  const seenNeedles = new Set()
  const unique = []
  for (const [needle, label, short] of pairs) {
    if (seenNeedles.has(needle)) continue
    seenNeedles.add(needle)
    unique.push([needle, label, short])
  }
  const WORD_CHAR = /^[\p{L}\p{N}]$/u
  const isWordChar = ch => ch !== '' && WORD_CHAR.test(ch)
  const prevCp = (text, idx) => {
    if (idx <= 0) return ''
    const code = text.codePointAt(idx - 1)
    if (code >= 0xDC00 && code <= 0xDFFF && idx >= 2) {
      const pair = text.codePointAt(idx - 2)
      if (pair >= 0x10000) return String.fromCodePoint(pair)
    }
    return String.fromCodePoint(code)
  }
  const nextCp = (text, idx) => (idx >= text.length ? '' : String.fromCodePoint(text.codePointAt(idx)))
  const findNext = (text, [needle, , short], from) => {
    let at = from
    while (at <= text.length - needle.length) {
      const pos = text.indexOf(needle, at)
      if (pos === -1) return -1
      const before = prevCp(text, pos)
      const after = nextCp(text, pos + needle.length)
      if (!short || (!isWordChar(before) && !isWordChar(after) && (short !== 'name' || (before !== '_' && after !== '_')))) {
        return pos
      }
      at = pos + 1
    }
    return -1
  }
  return (text) => {
    if (typeof text !== 'string') return text
    const hits = unique.filter(entry => entry[0].length <= text.length && text.includes(entry[0]))
    if (hits.length === 0) return text
    const positions = hits.map(entry => findNext(text, entry, 0))
    let out = ''
    let cursor = 0
    while (true) {
      let bestIndex = -1
      let bestPos = Infinity
      for (let i = 0; i < hits.length; i += 1) {
        if (positions[i] !== -1 && positions[i] < bestPos) {
          bestPos = positions[i]
          bestIndex = i
        }
      }
      if (bestIndex === -1) break
      const [needle, label] = hits[bestIndex]
      out += text.slice(cursor, bestPos) + label
      cursor = bestPos + needle.length
      for (let i = 0; i < hits.length; i += 1) {
        if (positions[i] !== -1 && positions[i] < cursor) positions[i] = findNext(text, hits[i], cursor)
      }
    }
    return cursor === 0 ? text : out + text.slice(cursor)
  }
}

test('secrets.js Aho-Corasick prefilter matches reference across 50+ secrets, overlaps, CJK, emoji, and word boundaries', () => {
  const entries = [
    { name: 'OVER_A', value: 'abcd' },
    { name: 'OVER_B', value: 'bcde' },
    { name: 'OVER_C', value: 'abcdefg' },
    { name: 'OVER_D', value: 'cdef' },
    { name: 'CJK_1', value: '秘密令牌' },
    { name: 'CJK_2', value: '密令' },
    { name: 'EMOJI_1', value: 'key-😀-tok' },
    { name: 'SHORT_PIN', value: '9876' },
    { name: 'SHORT_CODE', value: 'abcd' },
  ]
  for (let i = 0; i < 45; i += 1) {
    entries.push({ name: `TOK_${i}`, value: `tok_${String(i).padStart(2, '0')}_val${i % 7}` })
  }
  const metadata = [
    { name: 'META_KEY', purpose: 'prod deploy token' },
    { name: 'OTHER_KEY', purpose: 'CI key' },
  ]
  const actual = redactor(entries, { metadata })
  const expected = referenceRedactor(entries, { metadata })

  const chunks = [
    'abcdefg', 'xabcdefgx', 'a9876b', ' 9876 ', 'xMETA_KEYy', 'META_KEY', '_META_KEY_',
    '秘密令牌', '秘密', 'key-😀-tok', '😀key-😀-tok😀', 'tok_00_val0', 'tok_01_val1',
    'DSH_SECRET_META_KEY', 'prod deploy token', 'CI key', '_', '-', ' ', '', 'a', 'b', 'c', 'd', 'e', 'f', 'g',
  ]
  const rng = makeRng(0xcafe1234)
  for (let t = 0; t < 1600; t += 1) {
    const parts = []
    const count = 1 + (rng() % 8)
    for (let k = 0; k < count; k += 1) parts.push(chunks[rng() % chunks.length])
    const text = parts.join('')
    assert.equal(actual(text), expected(text), `mismatch at case ${t}: ${JSON.stringify(text)}`)
  }
})

test('secrets.js hybrid AC + fallback handles 50 normal secrets alongside giant 12 KiB multiline secrets', () => {
  const entries = []
  for (let i = 0; i < 50; i += 1) {
    entries.push({ name: `NORM_${i}`, value: `secret_val_${String(i).padStart(2, '0')}_xyz` })
  }
  const giantA = Array.from({ length: 220 }, (_, i) => `LINE_A_${String(i).padStart(3, '0')}_${'a'.repeat(48)}`).join('\n')
  const giantB = Array.from({ length: 220 }, (_, i) => `LINE_B_${String(i).padStart(3, '0')}_${'b'.repeat(48)}`).join('\n')
  assert.ok(giantA.length > 12_000 && giantB.length > 12_000)
  entries.push({ name: 'GIANT_A', value: giantA })
  entries.push({ name: 'GIANT_B', value: giantB })

  const actual = redactor(entries)
  const expected = referenceRedactor(entries)

  const samples = [
    'clean log line with no secrets at all',
    `hit normal ${entries[3].value} and giant\n${giantA}\ntail`,
    `hit spaced ${giantB.replace(/\n/g, ' ')} and ${entries[49].value}`,
    `hit both ${giantA.replace(/\n/g, '\r\n')}\n---\n${giantB}`,
  ]
  for (const sample of samples) {
    assert.equal(actual(sample), expected(sample))
  }
})

test('mentions.js historicalMentionSpans fast path preserves exact renamed: false shape and matches slow path', () => {
  const plainBots = [
    { id: 'b1', name: 'Alpha', createdAt: 100 },
    { id: 'b2', name: 'Alpha Pro', createdAt: 200 },
    { id: 'b3', name: '工程师', createdAt: 300 },
  ]
  assert.deepEqual(historicalMentionSpans('no mentions here', plainBots, 500), [])
  const plainSpans = historicalMentionSpans('hi @Alpha Pro and @Alpha and @工程师', plainBots, 500)
  assert.deepEqual(plainSpans.map(s => s.bot.id), ['b2', 'b1', 'b3'])
  for (const s of plainSpans) {
    assert.equal('renamed' in s, true)
    assert.equal(s.renamed, false)
  }
  // Future-created bot is excluded (space before "Pro" means "@Alpha" matches both positions).
  assert.deepEqual(
    historicalMentionSpans('hi @Alpha Pro and @Alpha', plainBots, 150).map(s => [s.bot.id, s.renamed]),
    [['b1', false], ['b1', false]],
  )
  // Renamed bot resolves historical name and preserves exact boolean renamed flag.
  const renamedBots = [
    { id: 'b1', name: 'NewAlpha', createdAt: 100, mentionNames: [{ name: 'OldAlpha', until: 400 }] },
    { id: 'b2', name: 'Beta', createdAt: 100 },
  ]
  const early = historicalMentionSpans('ping @OldAlpha and @Beta', renamedBots, 200)
  assert.deepEqual(early.map(s => [s.bot.id, s.renamed]), [['b1', true], ['b2', false]])
  const late = historicalMentionSpans('ping @NewAlpha and @OldAlpha', renamedBots, 500)
  assert.deepEqual(late.map(s => [s.bot.id, s.renamed]), [['b1', false]])
})

test('memory-entries.js searchWordsOf ASCII fast path and memory-search.js rankEntries/pickRecalled stay exact', () => {
  const en = searchWordsOf('Optimize SQLite WAL checkpoint in camelCaseHandler v2')
  assert.ok(en.has('optim') || en.has('optimize'))
  assert.ok(en.has('sqlite'))
  assert.ok(en.has('wal'))
  assert.ok(en.has('camel'))
  assert.ok(en.has('case'))
  assert.ok(en.has('handler'))
  const mixed = searchWordsOf('优化 Redis 缓存策略 with camelCaseHandler')
  assert.ok(mixed.has('redis'))
  assert.ok(mixed.has('缓存'))
  assert.ok(mixed.has('handler'))

  const entries = [
    { text: 'Use WAL mode for SQLite concurrency and fast checkpoints', file: { topic: 'db' } },
    { text: '优化 Redis 缓存策略以降低响应延迟', file: { topic: 'cache' } },
    { text: 'Configure deploy retry backoff policy', file: { topic: 'deploy' } },
  ].map(e => ({ ...e, words: entryWords(e) }))
  const ranked = rankEntries(entries, 'SQLite WAL checkpoint')
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].entry.file.topic, 'db')
  assert.deepEqual(Object.keys(ranked[0]).sort(), ['covers', 'entry', 'hits', 'score'])
  const picked = pickRecalled(ranked, 5, 'SQLite WAL checkpoint')
  assert.equal(picked.length, 1)
})
