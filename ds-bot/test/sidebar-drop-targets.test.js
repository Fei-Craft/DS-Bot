// The drop target reads the column the client actually draws, so these build a real
// DOM through jsdom instead of passing plain arrays: the DSH Agent row is a `.bt-agent`
// wrapper around its button, the Main Bot tile is a `.bt-tile-wrap` around `.bt-tile`,
// and neither wrapper carries the data attribute the slot key comes from.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dropSlotKeys } from '../src/shared/sidebar-slots.js'
import { LIST_END, mainSlotKey, nodeKeyOf, nodeOfKey, slotAtPoint } from '../src/client/sidebar-order.js'
import { SHELL_CSS } from '../src/client/styles.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

// One column, top to bottom, with the heights a real one gets: 48px rows. The rects are
// stubbed because jsdom lays nothing out; the tree itself is the markup the sidebar
// renders (see AgentRow, BotRow's `tile && wide` branch, and SectionBlock).
function column(nodes) {
  const { window } = new JSDOM('<!doctype html><div class="bt-list"></div>')
  const list = window.document.querySelector('.bt-list')
  let top = 0
  for (const node of nodes) {
    const element = window.document.createElement(node.tag ?? 'div')
    element.className = node.className ?? ''
    element.innerHTML = node.html ?? ''
    for (const [name, value] of Object.entries(node.attributes ?? {})) element.setAttribute(name, value)
    const height = node.height ?? 48
    const nodeTop = top
    element.getBoundingClientRect = () => ({ top: nodeTop, bottom: nodeTop + height, height, left: 0, right: 240, width: 240 })
    list.append(element)
    top += height
  }
  return { list, window }
}

const agentRow = (id = 'dsh', open = false) => ({
  className: 'bt-agent',
  html: `<button class="bt-row" data-agent-id="${id}"></button>`
    + (open ? '<div class="bt-agent-sub" data-open="true"><div class="bt-agent-sub-in">'
      + '<button class="bt-agent-sub-row">session</button></div></div>' : ''),
})

// A plain row is the button itself; only the Agent row and the Main Bot tile wrap theirs.
const plainRow = (attribute, id) => ({ tag: 'button', className: 'bt-row', attributes: { [`data-${attribute}-id`]: id } })

test('a row let go over itself keeps its place, even when the row is a wrapped Agent', () => {
  const { list } = column([plainRow('bot', '1'), agentRow(), plainRow('bot', '2')])
  const target = list.querySelector('[data-agent-id="dsh"]')
  // 70 sits inside the Agent row (48..96) and above its middle (72).
  const at = slotAtPoint(list, target, 70, 'agent:dsh', null)
  assert.deepEqual(at, { key: 'agent:dsh', side: 'before' })
  assert.deepEqual(dropSlotKeys(['bot:1', 'agent:dsh', 'bot:2'], 'agent:dsh', at.key, at.side, null), ['bot:1', 'agent:dsh', 'bot:2'])
})

test('a section dragged above the first Agent row lands above it', () => {
  const { list } = column([agentRow(), { className: 'bt-sec', attributes: { 'data-sec-id': 'S' } }])
  const target = list.querySelector('[data-agent-id="dsh"]')
  const at = slotAtPoint(list, target, 20, 'section:S', null)
  assert.deepEqual(at, { key: 'agent:dsh', side: 'before' })
  assert.deepEqual(dropSlotKeys(['agent:dsh', 'section:S'], 'section:S', at.key, at.side, null), ['section:S', 'agent:dsh'])
})

test('a row dragged onto the upper half of an Agent row moves one place, not two', () => {
  const { list } = column([plainRow('bot', '1'), agentRow(), plainRow('bot', '2')])
  const target = list.querySelector('[data-agent-id="dsh"]')
  const at = slotAtPoint(list, target, 60, 'bot:1', null)
  assert.deepEqual(at, { key: 'agent:dsh', side: 'before' })
  assert.deepEqual(dropSlotKeys(['bot:1', 'agent:dsh', 'bot:2'], 'bot:1', at.key, at.side, null), ['agent:dsh', 'bot:1', 'bot:2'])
})

test('the Main Bot tile is read through its wrapper, and its top half means below it', () => {
  const { list } = column([
    { className: 'bt-tile-wrap', html: '<button class="bt-tile" data-bot-id="chief"></button>', height: 96 },
    agentRow(),
  ])
  const target = list.querySelector('[data-bot-id="chief"]')
  const at = slotAtPoint(list, target, 20, 'agent:dsh', 'bot:chief')
  assert.deepEqual(at, { key: 'bot:chief', side: 'after' })
  // The tile stands above the column, so the row it names becomes the first row below it.
  assert.deepEqual(dropSlotKeys(['bot:chief', 'agent:dsh'], 'agent:dsh', at.key, at.side, 'bot:chief'), ['agent:dsh', 'bot:chief'])
})

test('the drop line is drawn on the Agent wrapper, under its open session list', () => {
  const { list } = column([agentRow('dsh', true), plainRow('bot', '2')])
  const wrapper = list.firstElementChild
  const button = list.querySelector('[data-agent-id="dsh"]')
  assert.notEqual(button, wrapper)
  assert.equal(nodeOfKey(list, 'agent:dsh'), wrapper)
  assert.match(wrapper.className, /bt-agent/)
})

test('a plain row draws its line on itself, and the tile on its wrapper', () => {
  const { list } = column([
    { className: 'bt-tile-wrap', html: '<button class="bt-tile" data-bot-id="chief"></button>' },
    plainRow('bot', '2'),
    agentRow(),
  ])
  assert.equal(nodeOfKey(list, 'bot:2'), list.children[1])
  assert.equal(nodeOfKey(list, 'bot:chief'), list.children[0])
  assert.equal(nodeOfKey(list, LIST_END), null)
  assert.equal(nodeOfKey(list, 'section:missing'), null)
})

test('a team without a Main Bot names no anchor, so no bot:null slot is ever read', () => {
  const { list } = column([
    { className: 'bt-tile-wrap', html: '<button class="bt-tile" data-bot-id="chief"></button>', height: 96 },
    agentRow(),
  ])
  const target = list.querySelector('[data-bot-id="chief"]')
  // With no anchor the tile is an ordinary row, so its top half means the line above it.
  const at = slotAtPoint(list, target, 20, 'agent:dsh', null)
  assert.deepEqual(at, { key: 'bot:chief', side: 'before' })
  const keys = dropSlotKeys(['bot:chief', 'agent:dsh'], 'agent:dsh', at.key, at.side, null)
  assert.deepEqual(keys, ['agent:dsh', 'bot:chief'])
  assert.doesNotMatch(keys.join(' '), /bot:null/)
})

test('the column names the Main Bot tile as its anchor only when the team has one', () => {
  assert.equal(mainSlotKey('chief'), 'bot:chief')
  assert.equal(mainSlotKey(null), null)
  assert.equal(mainSlotKey(undefined), null)
  // The empty id is the case that tells a truthiness test from `!== undefined`: with the
  // latter this returns the key `bot:`, a row no column ever draws.
  assert.equal(mainSlotKey(''), null)
})

// The end of the column is a plain div the sidebar draws while a row is dragged; the drop
// reads rows by their slot key, so the marker stays out of the way only because it names
// no slot. Give it a data-*-id and the column grows a row under the last one.
const endMarker = () => ({
  className: 'bt-sec-ungrouped bt-slot-end',
  attributes: { 'data-dragging': 'true', 'data-drop': 'true' },
})

test('the end-of-column marker names no slot, so a drop past the last row still ends there', () => {
  const { list } = column([plainRow('bot', '1'), endMarker()])
  const end = list.lastElementChild
  assert.match(end.className, /bt-slot-end/)
  for (const attribute of ['data-sec-id', 'data-bot-id', 'data-room-id', 'data-agent-id']) {
    assert.equal(end.hasAttribute(attribute), false)
  }
  assert.equal(nodeKeyOf(end), undefined)
  // 60 sits below the one row (0..48) and inside the marker (48..96): the marker is not a
  // row, so the pointer is past the last row and the drop lands at the end.
  assert.deepEqual(slotAtPoint(list, end, 60, 'agent:dsh', null), { key: LIST_END, side: 'after' })
})

// The restore button carries `.bt-account`, which is `flex:none`; without an override it
// refuses to shrink, so a long label in a narrow column pushes the account and plugin
// buttons out of the foot instead of cutting the text with an ellipsis.
const cssRule = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return SHELL_CSS.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]*)\\}`))?.[1] ?? ''
}

test('the restore button gives way before it pushes the account buttons out of the foot', () => {
  assert.match(cssRule('.bt-account'), /flex:none/)
  assert.match(cssRule('.bt-restore'), /flex:0 1 auto/)
  assert.match(cssRule('.bt-restore .bt-you'), /flex:none/)
  // Equal specificity, so the override has to come later in the sheet to win.
  assert.ok(SHELL_CSS.indexOf('\n.bt-restore{') > SHELL_CSS.indexOf('\n.bt-account{'))
})
