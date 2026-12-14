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
  selection.collapse(box.children[1].firstChild, 8)
  insertComposerMention(box, inputActions, writer, bots)
  assert.equal(window.document.activeElement, box)
  assert.deepEqual(edits, [])
  selection.collapse(box.children[2].firstChild, 0)
  insertComposerMention(box, inputActions, writer, bots)
  assert.deepEqual(edits, [['@Writer ', at]])
})
