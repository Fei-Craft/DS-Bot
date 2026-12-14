import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { insertComposerMention } from '../src/client/group-mention.js'

const { JSDOM } = createRequire(resolve(process.env.DSH_HARNESS, 'package.json'))('jsdom')
const writer = { id: 'writer', name: 'Writer' }
const bots = [writer, { id: 'writer-two', name: 'Writer 2' }]

test('a group mention replaces only the composer selection and focuses the field', () => {
  const { window } = new JSDOM('<textarea>Ask someone to review</textarea>')
  const box = window.document.querySelector('textarea')
  box.setSelectionRange(4, 12)
  const inputActions = {
    captureInsertion: () => ({ start: box.selectionStart, end: box.selectionEnd }),
    insertText: (text, at) => box.setRangeText(text, at.start, at.end, 'end'),
  }
  insertComposerMention(box, inputActions, writer, bots)
  assert.equal(box.value, 'Ask @Writer to review')
  assert.equal(box.selectionStart, 'Ask @Writer '.length)
  assert.equal(window.document.activeElement, box)
  insertComposerMention(box, inputActions, writer, bots)
  assert.equal(box.value, 'Ask @Writer to review')
})

test('a group mention adds a leading boundary but does not mistake a longer name for the same Bot', () => {
  const { window } = new JSDOM('<textarea>@Writer 2</textarea>')
  const box = window.document.querySelector('textarea')
  const at = { start: box.value.length, end: box.value.length }
  const edits = []
  insertComposerMention(box, { captureInsertion: () => at, insertText: (...args) => edits.push(args) }, writer, bots)
  assert.deepEqual(edits, [[' @Writer ', at]])
})

test('the rich composer checks the current line for duplicates and keeps the revisioned span', () => {
  const { window } = new JSDOM('<div contenteditable="true" tabindex="0"><p>Unrelated draft</p><p>@Writer </p><p>Next line</p></div>')
  const box = window.document.querySelector('div')
  const at = { start: 24, end: 24, draftRev: 3 }
  const edits = []
  const inputActions = { captureInsertion: () => at, insertText: (...args) => edits.push(args) }
  const selection = window.getSelection()
  box.focus()
  selection.collapse(box.children[1].firstChild, 8)
  insertComposerMention(box, inputActions, writer, bots)
  assert.equal(window.document.activeElement, box)
  assert.deepEqual(edits, [])
  selection.collapse(box.children[2].firstChild, 0)
  insertComposerMention(box, inputActions, writer, bots)
  assert.deepEqual(edits, [['@Writer ', at]])
})

test('a rich composer handles the root caret in both an empty editor and a populated editor', () => {
  const { window } = new JSDOM('<div contenteditable="true" tabindex="0"><br></div>')
  const box = window.document.querySelector('div')
  const at = { start: 0, end: 0, draftRev: 1 }
  const edits = []
  const inputActions = { captureInsertion: () => at, insertText: (...args) => edits.push(args) }
  box.focus()
  window.getSelection().collapse(box, 0)
  insertComposerMention(box, inputActions, writer, bots)
  assert.deepEqual(edits, [['@Writer ', at]])

  box.textContent = '@Writer '
  window.getSelection().collapse(box, 1)
  insertComposerMention(box, inputActions, writer, bots)
  assert.equal(edits.length, 1)
})

test('an unfocused rich composer uses the captured draft offset, not the DOM selection', () => {
  const { window } = new JSDOM('<div contenteditable="true" tabindex="0"><p>First</p><p>Hello</p><p>@Writer </p></div><button>Outside</button>')
  const box = window.document.querySelector('div')
  const outside = window.document.querySelector('button')
  const draft = 'First\nHello\n@Writer '
  const at = { start: 11, end: 11, draftRev: 1 }
  const edits = []
  const inputActions = { captureInsertion: () => at, insertText: (...args) => edits.push(args) }
  outside.focus()
  window.getSelection().collapse(box, 0)
  insertComposerMention(box, inputActions, writer, bots, draft)
  assert.deepEqual(edits, [[' @Writer ', at]])
  assert.equal(window.document.activeElement, box)

  outside.focus()
  at.start = at.end = draft.length
  insertComposerMention(box, inputActions, writer, bots, draft)
  assert.equal(edits.length, 1)
})
