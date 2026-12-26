import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { lexer } from 'marked'
import {
  LEXED_KEPT,
  STREAMING_BLOCKS_KEPT,
  blockTokensOf,
  clearLexedCache,
  hasBlockContent,
  lexedCacheHas,
  lexedCacheSize,
  splitMarkdownBlocks,
  streamingBlocksCacheSize,
} from './markdown-blocks.ts'

const normalizeTokens = (tokens: unknown) => JSON.parse(JSON.stringify(tokens))

test('splitMarkdownBlocks preserves exact text and produces identical tokens to whole-document lexing', () => {
  const samples = [
    '# Title\n\nFirst paragraph.\n\nSecond paragraph.',
    'Intro paragraph.\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nTrailing paragraph.',
    'Intro\n\n- item one\n\n- item two\n\nAfter list.',
    'Intro\n\n1. step one\n\n2. step two\n\nDone.',
    '> quote one\n\n> quote two\n\nNormal text.',
    '> quote one\n>\n> same quote\n\nAfter quote.',
    'Summary:\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\nFootnote text.',
    'First\n\n---\n\nSecond',
    'Before math\n\n$$\nx^2 + y^2 = z^2\n\n$$\n\nAfter math.',
  ]

  for (const sample of samples) {
    clearLexedCache()
    const pieces = splitMarkdownBlocks(sample)
    assert.ok(pieces !== null && pieces.length >= 2, `expected multi-block split for: ${JSON.stringify(sample)}`)
    assert.equal(pieces.join(''), sample)

    const streamingTokens = blockTokensOf(sample, true)
    const wholeTokens = lexer(sample).filter(token => token.type !== 'space')
    assert.deepEqual(normalizeTokens(streamingTokens), normalizeTokens(wholeTokens))
  }
})

test('splitMarkdownBlocks bails cleanly on document-wide constructs and keeps pending list markers unsplit', () => {
  // Link reference definitions (top-level and inside containers) must bail to whole-doc parse.
  assert.equal(splitMarkdownBlocks('See [guide].\n\n[guide]: https://example.com'), null)
  assert.equal(splitMarkdownBlocks('See [guide].\n\n> [guide]: https://example.com'), null)
  assert.equal(splitMarkdownBlocks('See [guide].\n\n- [guide]: https://example.com'), null)

  // Footnotes, raw HTML blocks, container directives, Setext headings, and CRLF bail cleanly.
  assert.equal(splitMarkdownBlocks('Hello[^1]\n\n[^1]: note'), null)
  assert.equal(splitMarkdownBlocks('Intro\n\n<div>html</div>'), null)
  assert.equal(splitMarkdownBlocks('Intro\n\n:::note\nhi\n:::'), null)
  assert.equal(splitMarkdownBlocks('Heading\n---\n\nBody'), null)
  assert.equal(splitMarkdownBlocks('Heading\n===\n\nBody'), null)
  assert.equal(splitMarkdownBlocks('a\r\n\r\nb'), null)

  // Loose list items across blank lines and a trailing bare digit prefix that may become `2.` stay together.
  const looseList = '1. first\n\n2. second'
  assert.deepEqual(splitMarkdownBlocks(looseList), [looseList])
  const pendingDigit = '1. first\n\n2'
  assert.deepEqual(splitMarkdownBlocks(pendingDigit), [pendingDigit])
})

test('streaming preserves strict Token object identity on committed blocks across trailing appends', () => {
  clearLexedCache()
  const prefix = '# Heading\n\nFirst committed paragraph.\n\n```js\nconsole.log(1)\n```\n\n'
  const firstFrame = blockTokensOf(`${prefix}Streaming tail`, true)
  const secondFrame = blockTokensOf(`${prefix}Streaming tail with more words`, true)
  const thirdFrame = blockTokensOf(`${prefix}Streaming tail with more words and **bold**`, true)

  assert.equal(firstFrame.length, 4)
  assert.equal(secondFrame.length, 4)
  assert.equal(thirdFrame.length, 4)

  // Leading committed blocks (heading, paragraph, code block) keep exact === references
  // so React.memo(Block) skips re-rendering them on every streamed token.
  for (let i = 0; i < 3; i += 1) {
    assert.strictEqual(secondFrame[i], firstFrame[i], `committed block ${i} token ref changed on frame 2`)
    assert.strictEqual(thirdFrame[i], firstFrame[i], `committed block ${i} token ref changed on frame 3`)
  }
  assert.notStrictEqual(secondFrame[3], firstFrame[3])
  assert.notStrictEqual(thirdFrame[3], secondFrame[3])
})

test('streaming never writes to or evicts settled history from the 400-entry lexed cache', () => {
  clearLexedCache()
  const settledMessages: string[] = []
  for (let i = 0; i < LEXED_KEPT; i += 1) {
    const msg = `Settled message #${i} with **markdown**`
    settledMessages.push(msg)
    blockTokensOf(msg, false)
  }
  assert.equal(lexedCacheSize(), LEXED_KEPT)

  // Stream a long multi-block reply across 500 incremental token frames.
  let streamed = ''
  for (let block = 0; block < 20; block += 1) {
    if (block > 0) streamed += '\n\n'
    streamed += `## Section ${block}\n\n`
    for (let step = 0; step < 25; step += 1) {
      streamed += `word${step} `
      hasBlockContent(streamed, true)
      blockTokensOf(streamed, true)
    }
  }

  // Every single settled history message must still be hot in `lexed` — zero evictions.
  assert.equal(lexedCacheSize(), LEXED_KEPT)
  for (const msg of settledMessages) {
    assert.equal(lexedCacheHas(msg), true, `streaming evicted settled message: ${msg}`)
  }
  assert.ok(streamingBlocksCacheSize() <= STREAMING_BLOCKS_KEPT)
})

test('hasBlockContent shares the streaming 1-slot doc memo and matches settled results', () => {
  clearLexedCache()
  const plain = 'Just a simple streaming sentence'
  assert.equal(hasBlockContent(plain, true), false)
  assert.equal(hasBlockContent(plain, false), false)

  const withCode = 'Intro paragraph.\n\n```ts\nconst x = 1\n```'
  assert.equal(hasBlockContent(withCode, true), true)
  const first = blockTokensOf(withCode, true)
  const second = blockTokensOf(withCode, true)
  assert.strictEqual(first, second, 'same streaming snapshot returns cached token array reference')
  assert.equal(lexedCacheSize(), 1) // only `plain` (settled) entered `lexed`
})

test('settled lexed cache enforces true LRU eviction at LEXED_KEPT', () => {
  clearLexedCache()
  for (let i = 0; i < LEXED_KEPT; i += 1) {
    blockTokensOf(`msg-${i}`, false)
  }
  // Touch msg-0 to make it most-recently-used before overflowing by 1.
  blockTokensOf('msg-0', false)
  blockTokensOf('msg-overflow', false)

  assert.equal(lexedCacheSize(), LEXED_KEPT)
  assert.equal(lexedCacheHas('msg-0'), true, 'LRU hit must keep msg-0 hot')
  assert.equal(lexedCacheHas('msg-1'), false, 'least-recently-used msg-1 must be evicted')
  assert.equal(lexedCacheHas('msg-overflow'), true)
})

test('markdown.tsx, items.tsx, and Chat.tsx wire incremental streaming, React.memo(Block), and memoized ink', () => {
  const markdownSrc = readFileSync(new URL('./markdown.tsx', import.meta.url), 'utf8')
  const itemsSrc = readFileSync(new URL('./items.tsx', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')

  assert.match(markdownSrc, /const blocks = useMemo\(\(\) => blockTokensOf\(text, streaming\), \[text, streaming\]\)/)
  assert.match(markdownSrc, /const ink = useMemo<Ink>\(/)
  assert.match(markdownSrc, /const Block = memo\(function Block\(/)
  assert.match(itemsSrc, /hasBlockContent\(part, streaming\)/)
  assert.match(itemsSrc, /<Markdown [^>]*streaming=\{streaming\}/)
  assert.match(chatSrc, /function StreamingRow[\s\S]*?<Item [^>]*streaming\s*\/>/)
})
