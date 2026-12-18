import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The workbench's panel sits between the left column and the conversation, so the
// conversation's left margin is the column's own plus the panel's: every later write
// (a drag, the shell's animation, a resize) has to keep the panel's share. This is the
// composition both hosts rely on (chat-room.js setWorkbenchLeft).

async function withDom(run) {
  const dom = new JSDOM('<!doctype html><body><main class="x_centerCol"></main></body>')
  const names = ['document', 'requestAnimationFrame', 'cancelAnimationFrame']
  const before = Object.fromEntries(names.map(name => [name, globalThis[name]]))
  globalThis.document = dom.window.document
  globalThis.requestAnimationFrame = next => setTimeout(next, 0)
  globalThis.cancelAnimationFrame = id => clearTimeout(id)
  try {
    const { chatRoom } = await import('../src/client/chat-room.js')
    return await run({ chatRoom, document: dom.window.document })
  } finally {
    dom.window.document.head.replaceChildren()
    for (const name of names) {
      if (before[name] === undefined) delete globalThis[name]
      else globalThis[name] = before[name]
    }
  }
}

const styleOf = document => () => document.querySelector('style[data-dsh-bot="chat-room"]').sheet.cssRules[0].style // Legacy style-owner attribute.

test('the workbench share survives every later write to the column margin', async () => {
  await withDom(({ chatRoom, document }) => {
    const style = styleOf(document)
    chatRoom.setWorkbenchLeft(null)
    // A workbench panel of 520 px beside an 88 px rail: the chat starts at 608 px.
    chatRoom.setWorkbenchLeft(520)
    chatRoom.setLeft(88)
    assert.equal(style().getPropertyValue('margin-left'), '608px')
    assert.equal(style().getPropertyValue('--bt-chat-left'), '608px')
    // The shell animates its own track a few frames later: still the column plus panel.
    chatRoom.setLeft(120)
    assert.equal(style().getPropertyValue('margin-left'), '640px')
    assert.equal(style().getPropertyValue('--bt-chat-left'), '640px')
    // The column hidden entirely leaves only the panel's room for the conversation.
    chatRoom.setLeft(null)
    assert.equal(style().getPropertyValue('margin-left'), '520px')
    assert.equal(style().getPropertyValue('--bt-chat-left'), '520px')
    // The panel moving back to the sidebar takes its share away again.
    chatRoom.setWorkbenchLeft(null)
    assert.equal(style().getPropertyValue('margin-left'), '')
  })
})

test('the workbench share never moves the conversation\'s right margin', async () => {
  await withDom(({ chatRoom, document }) => {
    const style = styleOf(document)
    chatRoom.setWorkbenchLeft(400)
    chatRoom.setRight(320)
    assert.equal(style().getPropertyValue('margin-right'), '320px')
    chatRoom.setLeft(88)
    assert.equal(style().getPropertyValue('margin-left'), '488px')
    assert.equal(style().getPropertyValue('margin-right'), '320px')
    chatRoom.setRight(null)
    chatRoom.setWorkbenchLeft(null)
    chatRoom.setLeft(null)
  })
})

test('a workbench width that is not a size leaves the column alone', async () => {
  await withDom(({ chatRoom, document }) => {
    const style = styleOf(document)
    chatRoom.setLeft(88)
    for (const value of [null, undefined, 0, -20, Number.NaN, Infinity, 'x']) {
      chatRoom.setWorkbenchLeft(value)
      assert.equal(chatRoom.workbenchLeft(), null, String(value))
      assert.equal(style().getPropertyValue('margin-left'), '88px', String(value))
    }
    chatRoom.setWorkbenchLeft(440.4)
    assert.equal(chatRoom.workbenchLeft(), 440, 'a measured width is a whole number')
    assert.equal(style().getPropertyValue('margin-left'), '528px')
    chatRoom.setWorkbenchLeft(null)
    chatRoom.setLeft(null)
  })
})

test('a released temporary column margin is removed, not frozen at the workbench width', async () => {
  await withDom(({ chatRoom, document }) => {
    const column = document.querySelector('main.x_centerCol')
    chatRoom.setLeft(280)
    chatRoom.setWorkbenchLeft(720)
    // The column's own animation writes its margin inline while it glides.
    chatRoom.setColumnLeft(column, 280)
    assert.equal(column.style.getPropertyValue('margin-left'), '1000px')
    // clearInline() releases it: the property goes away so the shared rule shows through.
    chatRoom.setColumnLeft(column, null)
    assert.equal(column.style.getPropertyValue('margin-left'), '', 'a released inline margin must leave no value behind')
    assert.equal(column.style.getPropertyValue('--bt-chat-left'), '')
    // The panel then resizes: the shared rule moves, and nothing inline shadows it.
    chatRoom.setWorkbenchLeft(600)
    assert.equal(styleOf(document)().getPropertyValue('margin-left'), '880px')
    assert.equal(column.style.getPropertyValue('margin-left'), '')
    // Leaving the workbench drops the panel's share entirely.
    chatRoom.setWorkbenchLeft(null)
    assert.equal(styleOf(document)().getPropertyValue('margin-left'), '280px')
    assert.equal(column.style.getPropertyValue('margin-left'), '')
  })
})
