import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { landRow, pageToMessage, releasePaging } from '../src/client/message-jump-paging.js'
import { messageJumpStep } from '../src/client/message-jump.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

// A row/scrollport stand-in: the module only reads closest/getBoundingClientRect
// and writes nothing, so a plain object is enough.
function viewport(geometry) {
  const scroller = {
    events: [],
    get scrollTop() { return geometry.scrollTop },
    set scrollTop(value) { geometry.scrollTop = value },
    getBoundingClientRect: () => ({ top: 0, bottom: geometry.height, height: geometry.height }),
    dispatchEvent(event) { this.events.push(event); return true },
  }
  const row = {
    text: 'target',
    el: null,
    closest: selector => (selector === '[data-conversation-scroll]' ? scroller : null),
    getBoundingClientRect: () => ({
      top: geometry.rowTop - geometry.scrollTop,
      bottom: geometry.rowTop - geometry.scrollTop + 120,
      height: 120,
    }),
  }
  return { row, scroller, geometry }
}

const docWith = WheelEventCtor => ({ defaultView: { WheelEvent: WheelEventCtor } })

test('the paging step is the shell’s own: found, wait, cursor exhausted, failed', () => {
  const tried = new Set()
  const row = { id: 'row' }
  assert.equal(messageJumpStep({ row, waiting: false, failed: false, cursor: 7 }, tried), 'found')
  assert.equal(messageJumpStep({ row: null, waiting: true, failed: false, cursor: 7 }, tried), 'wait')
  assert.equal(messageJumpStep({ row: null, waiting: false, failed: false, cursor: 7 }, tried), 'load')
  tried.add(7)
  assert.equal(messageJumpStep({ row: null, waiting: false, failed: false, cursor: 7 }, tried), 'stop')
  assert.equal(messageJumpStep({ row: null, waiting: false, failed: true, cursor: 7 }, new Set()), 'stop')
  assert.equal(messageJumpStep({ row: null, waiting: false, failed: false, cursor: null }, tried), 'stop')
})

test('a mounted hit is left alone during the grace window', async () => {
  const { row } = viewport({ height: 900, rowTop: 0, scrollTop: 0 })
  let loads = 0
  const result = await pageToMessage({
    seq: 10,
    findRow: () => row,
    loadThrough: async () => { loads += 1 },
    graceMs: 40, pollMs: 5, mountWaitMs: 20, timeoutMs: 200, followMs: 0,
  })
  assert.equal(result, 'mounted')
  assert.equal(loads, 0, 'an already-mounted hit must not page')
})

test('an absent hit is paged in through its seq, then handed to the highlight', async () => {
  const geometry = { height: 900, rowTop: 3000, scrollTop: 0 }
  const { row, scroller } = viewport(geometry)
  let mounted = null
  const settled = []
  const positions = []
  const result = await pageToMessage({
    seq: 42,
    findRow: () => mounted,
    loadThrough: async (position) => { positions.push(position); mounted = row },
    settle: target => { settled.push(target); geometry.scrollTop = 2610 },
    graceMs: 20, pollMs: 5, mountWaitMs: 100, timeoutMs: 500, followMs: 0,
    doc: docWith(class { constructor(type, init) { this.type = type; this.init = init } }),
  })
  assert.equal(result, 'mounted')
  assert.deepEqual(positions, [42])
  assert.equal(settled[0], row)
  // The shell's paging anchor is released before the highlight scrolls.
  assert.equal(scroller.events.length >= 1, true)
  assert.equal(scroller.events[0].type, 'wheel')
  assert.equal(scroller.events[0].init.deltaY, 0)
})

test('a failed request stops after one attempt, silently', async () => {
  let calls = 0
  const result = await pageToMessage({
    seq: 5,
    findRow: () => null,
    loadThrough: async () => { calls += 1; throw new Error('offline') },
    graceMs: 10, pollMs: 5, mountWaitMs: 20, timeoutMs: 400,
  })
  assert.equal(result, 'failed')
  assert.equal(calls, 1, 'the shell step reports stop once a request failed')
})

test('a successful page-set with no mounted row gives up after one request', async () => {
  let calls = 0
  const result = await pageToMessage({
    seq: 5,
    findRow: () => null,
    loadThrough: async () => { calls += 1 },
    graceMs: 10, pollMs: 5, mountWaitMs: 30, timeoutMs: 400, followMs: 0,
  })
  assert.equal(result, 'missed')
  assert.equal(calls, 1, 'one loadThrough is the whole page-set for that seq')
})

test('a reader who opened another chat ends the paging silently', async () => {
  const result = await pageToMessage({
    seq: 5,
    findRow: () => null,
    loadThrough: async () => assert.fail('must not page for a chat the reader left'),
    isCurrent: () => false,
    graceMs: 50, pollMs: 5, timeoutMs: 300,
  })
  assert.equal(result, 'left')
})

test('nothing to page by is skipped, not attempted', async () => {
  assert.equal(await pageToMessage({ seq: undefined, findRow: () => null, loadThrough: async () => {} }), 'skipped')
  assert.equal(await pageToMessage({ seq: 3, findRow: null, loadThrough: async () => {} }), 'skipped')
  assert.equal(await pageToMessage({ seq: 3, findRow: () => null, loadThrough: null }), 'skipped')
})

test('a late commit that pushes the row away is repaired after the highlight', async () => {
  const geometry = { height: 900, rowTop: 3000, scrollTop: 0 }
  const { row } = viewport(geometry)
  const settled = []
  const done = landRow(row, {
    settle: target => { settled.push(target); geometry.scrollTop = 2610 },
    followMs: 160, pollMs: 10, findRow: () => row,
    doc: docWith(class { constructor(type) { this.type = type } }),
  })
  // A commit moves the row out of view after the first highlight.
  setTimeout(() => { geometry.rowTop += 5000 }, 30)
  await done
  assert.ok(settled.length >= 2, 'the row must be highlighted again once it is pushed away')
})

test('releasing paging sends the reading intent and moves nothing', () => {
  const events = []
  const scroller = { dispatchEvent: event => { events.push(event); return true } }
  releasePaging(scroller, docWith(class { constructor(type, init) { this.type = type; this.init = init } }))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'wheel')
  assert.equal(events[0].init.deltaY, 0)
})

test('the palette carries the turn seq into openSession', () => {
  const palette = readFileSync(join(PLUGIN, 'src/client/palette.js'), 'utf8')
  const index = readFileSync(join(PLUGIN, 'src/client/index.js'), 'utf8')
  assert.match(palette, /hits\.push\(\[id, entry\.turn,[\s\S]*?entry\.seq\]\)/)
  assert.match(palette, /\.\.\.\(Number\.isInteger\(seq\) \? \{ seq \} : \{\}\)/)
  // The shell's mounted jump keeps its place; the paging fallback follows it.
  assert.match(index, /jumpToMountedMessage\(document, jump, mainView[\s\S]{0,600}?pageToMessage\(\{/)
  assert.match(index, /loadThrough: \(position\)[\s\S]{0,300}?binding\.session\.loadThrough\(position\)/)
})
test('landing centers the row by writing the offset, not only via scrollIntoView', async () => {
  const geometry = { height: 900, rowTop: 3000, scrollTop: 0 }
  const { row } = viewport(geometry)
  await landRow(row, {
    settle: () => {}, followMs: 0, pollMs: 5, findRow: () => row,
    doc: docWith(class { constructor(type) { this.type = type } }),
  })
  // 3000px down a 900px viewport with a 120px row: centered lands near 2610.
  assert.ok(Math.abs(geometry.scrollTop - 2610) <= 1, `scrollTop should center the row, was ${geometry.scrollTop}`)
})
