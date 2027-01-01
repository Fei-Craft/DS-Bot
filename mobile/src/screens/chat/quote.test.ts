import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addDraftQuote,
  annotatedMessage,
  clearDraftQuotes,
  composeQuotedMessage,
  draftQuotesOf,
  quoteMarkdown,
  quotePreviewText,
  removeDraftQuote,
  subscribeDraftQuotes,
} from './quote.ts'

test('quoteMarkdown quotes every line and normalizes line endings', () => {
  assert.equal(quoteMarkdown('one\r\n\r\ntwo\rthree'), '> one\n> \n> two\n> three')
})

test('annotatedMessage separates the trimmed note from the quote', () => {
  assert.equal(annotatedMessage('source', '  my\nnote  '), '> source\n\nmy\nnote')
  assert.equal(annotatedMessage('source', '  '), '> source')
})

test('composeQuotedMessage preserves the order of quotes, notes and typed text', () => {
  const quotes = [{ id: '1', quote: ' first ' }, { id: '2', quote: 'two\nlines', note: 'context' }]
  assert.equal(composeQuotedMessage(quotes, '  follow-up '), '> first\n\n> two\n> lines\n\ncontext\n\nfollow-up')
  assert.equal(composeQuotedMessage(quotes.slice(0, 1)), '> first')
  assert.equal(composeQuotedMessage([{ id: '1', quote: ' \n', note: 'ignored' }]), '')
  assert.equal(composeQuotedMessage([], '  follow-up '), 'follow-up')
})

test('quotePreviewText compacts and truncates excerpts without changing the draft', () => {
  assert.equal(quotePreviewText('  first\n\n second  '), 'first second')
  assert.equal(quotePreviewText('first second', 7), 'first…')
  assert.equal(quotePreviewText(' \n '), '')
})

test('draft quote changes notify only the matching chat and keep stable snapshots', () => {
  const chat = 'phone:bot:1'
  const other = 'phone:room:1'
  const empty = draftQuotesOf(chat)
  const seen: number[] = []
  const unsubscribe = subscribeDraftQuotes(chat, () => seen.push(draftQuotesOf(chat).length))
  try {
    addDraftQuote(chat, ' \n', 'rejected')
    removeDraftQuote(chat, 'missing')
    clearDraftQuotes(chat)
    assert.strictEqual(draftQuotesOf(chat), empty)
    assert.deepEqual(seen, [])

    addDraftQuote(chat, ' excerpt ', ' note ')
    const first = draftQuotesOf(chat)
    assert.deepEqual(first.map(({ quote, note }) => ({ quote, note })), [{ quote: 'excerpt', note: 'note' }])
    addDraftQuote(other, 'separate')
    assert.strictEqual(draftQuotesOf(chat), first)
    addDraftQuote(chat, 'excerpt', ' ')
    const second = draftQuotesOf(chat)
    assert.notEqual(second[0].id, second[1].id)
    assert.equal(second[1].note, undefined)
    removeDraftQuote(chat, second[0].id)
    assert.deepEqual(draftQuotesOf(chat), [second[1]])
    clearDraftQuotes(chat)
    assert.strictEqual(draftQuotesOf(chat), empty)
    assert.equal(draftQuotesOf(other)[0].quote, 'separate')
    assert.deepEqual(seen, [1, 2, 1, 0])

    unsubscribe()
    addDraftQuote(chat, 'no listener')
    assert.deepEqual(seen, [1, 2, 1, 0])
  } finally {
    unsubscribe()
    clearDraftQuotes(chat)
    clearDraftQuotes(other)
  }
})
