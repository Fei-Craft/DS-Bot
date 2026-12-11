import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createPagedScrollEngine,
  findScrollableInnerContainer,
  isHorizontalWheel,
  normalizeWheelDeltaY,
  PAGED_SCROLL_DEFAULTS,
} from '../src/client/settings-paged-scroll.js'

const DEFAULTS = { ...PAGED_SCROLL_DEFAULTS }

// Drive the pure engine: a downward wheel event at time `now` with the container
// sitting at its bottom boundary, the common case in every scenario below.
function wheel(engine, { now, deltaY = 60, dir, atTop = false, atBottom = true, hasPrev = true, hasNext = true, innerBlocked = false, deltaX = 0, deltaMode = 0 }) {
  return engine.onWheel({
    now,
    deltaY: dir === 'up' ? -Math.abs(deltaY) : deltaY,
    deltaX,
    deltaMode,
    atTop,
    atBottom,
    hasPrev,
    hasNext,
    innerBlocked,
  })
}

test('an untouched boundary wheel latches the inertia lock and absorbs instead of charging', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  const first = wheel(engine, { now: 130 })
  assert.equal(first.action, 'absorb', 'the wheel event that arrives right after scrolling into the edge is inertia, not intent')
  assert.equal(first.preventDefault, false)
  const tail = wheel(engine, { now: 145, deltaY: 30 })
  assert.equal(tail.action, 'absorb', 'the decaying inertia tail keeps absorbing')
})

test('a push after the gesture settles charges the detent and crossing the threshold flips exactly once', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  assert.equal(wheel(engine, { now: 120 }).action, 'absorb')
  // The gesture pauses past gestureGapMs: the next push is a fresh intentional one.
  const push1 = wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 90 })
  assert.equal(push1.action, 'charge')
  assert.ok(push1.progress > 0 && push1.progress < 1)
  assert.equal(push1.preventDefault, true, 'charging consumes the wheel so the clamped page does not fight')
  assert.equal(push1.detent.active, true)
  assert.equal(push1.detent.dir, 1)
  const push2 = wheel(engine, { now: 300, deltaY: 90 })
  assert.equal(push2.action, 'charge')
  assert.ok(push2.progress > push1.progress, 'charge accumulates across pushes')
  const push3 = wheel(engine, { now: 340, deltaY: 90 })
  assert.equal(push3.action, 'flip', 'crossing the charge threshold flips')
  assert.equal(push3.dir, 1)
  assert.equal(push3.preventDefault, true)
})

test('a single huge flick cannot flip without a second push (minChargeEvents)', () => {
  const engine = createPagedScrollEngine()
  const huge = wheel(engine, { now: 1000, deltaY: 900 })
  assert.equal(huge.action, 'charge')
  assert.ok(huge.progress < 1, 'per-event contribution caps below the threshold')
  assert.equal(huge.detent.ready, false, 'one event never reads as ready no matter how large the flick')
})

test('the inertia tail that continues past a page flip is absorbed by the cooldown without flipping again', () => {
  const engine = createPagedScrollEngine()
  // Charge and flip with two quick pushes.
  assert.equal(wheel(engine, { now: 0, deltaY: 105 }).action, 'charge')
  assert.equal(wheel(engine, { now: 40, deltaY: 105 }).action, 'flip')
  // The same gesture's tail keeps arriving on the freshly mounted next page.
  for (const [index, now] of [70, 100, 130].entries()) {
    const outcome = wheel(engine, { now, deltaY: 60 - index * 10 })
    assert.equal(outcome.action, 'absorb', `inertia tail at ${now}ms must not flip the new page`)
  }
  engine.onPageChanged()
  const stillTail = wheel(engine, { now: 160, deltaY: 40 })
  assert.notEqual(stillTail.action, 'flip')
  // Once the gesture stops longer than gestureGapMs, a deliberate new push may charge again.
  const fresh = wheel(engine, { now: 160 + DEFAULTS.maxCooldownMs + DEFAULTS.gestureGapMs, deltaY: 105 })
  assert.equal(fresh.action, 'charge', 'after cooldown a new deliberate push charges normally')
})

test('cooldown prevents immediate multi-page skipping while the gesture continues', () => {
  const engine = createPagedScrollEngine()
  wheel(engine, { now: 0, deltaY: 105 })
  assert.equal(wheel(engine, { now: 30, deltaY: 105 }).action, 'flip')
  engine.onPageChanged()
  // User keeps pushing hard in the same direction within the cooldown window.
  const again = wheel(engine, { now: 60, deltaY: 200 })
  assert.notEqual(again.action, 'flip', 'no back-to-back flip inside the cooldown window')
  const stillNo = wheel(engine, { now: 90, deltaY: 200 })
  assert.notEqual(stillNo.action, 'flip')
})

test('reversing direction while charging cancels the detent cleanly', () => {
  const engine = createPagedScrollEngine()
  assert.equal(wheel(engine, { now: 0, deltaY: 60 }).action, 'charge')
  const reverse = wheel(engine, { now: 60, deltaY: 60, dir: 'up', atBottom: true, atTop: false })
  assert.equal(reverse.action, 'cancel')
  // After the cancel, charge starts from zero: a single new push does not flip.
  const next = wheel(engine, { now: 140, deltaY: 60 })
  assert.equal(next.action, 'charge')
  assert.ok(next.progress < 0.5, 'the cancelled charge does not leak into the next gesture')
})

test('idle pauses decay the charge so a slow accidental trickle never flips', () => {
  const engine = createPagedScrollEngine()
  assert.equal(wheel(engine, { now: 0, deltaY: 90 }).action, 'charge')
  engine.onIdleDecay()
  const later = wheel(engine, { now: DEFAULTS.decayIdleMs + 20, deltaY: 90 })
  assert.equal(later.action, 'charge')
  assert.ok(later.progress <= 0.5, 'decayed charge restarts instead of accumulating across idle gaps')
})

test('scrolling away from the boundary clears any active charge', () => {
  const engine = createPagedScrollEngine()
  assert.equal(wheel(engine, { now: 0, deltaY: 90 }).action, 'charge')
  const moved = engine.onScrollMoved(-1, 40)
  assert.equal(moved.changed, true)
  const fresh = wheel(engine, { now: 3000, deltaY: 90 })
  assert.equal(fresh.action, 'charge')
  assert.ok(fresh.progress < 0.9, 'charge restarted from zero after the page scrolled')
})

test('a boundary without a sibling page never charges', () => {
  const engine = createPagedScrollEngine()
  const noNext = wheel(engine, { now: 0, deltaY: 90, hasNext: false })
  assert.equal(noNext.action, 'none')
  assert.equal(noNext.detent.active, false)
  const noPrev = wheel(engine, { now: 0, deltaY: 90, dir: 'up', atTop: true, atBottom: false, hasPrev: false })
  assert.equal(noPrev.action, 'none')
})

test('mid-page wheel input never engages the detent at all', () => {
  const engine = createPagedScrollEngine()
  for (const now of [0, 50, 100, 150]) {
    const outcome = wheel(engine, { now, deltaY: 120, atTop: false, atBottom: false })
    assert.equal(outcome.action, 'none')
    assert.equal(outcome.preventDefault, false)
  }
})

test('wheel input blocked by an inner scroller never charges and cancels any active charge', () => {
  const engine = createPagedScrollEngine()
  assert.equal(wheel(engine, { now: 0, deltaY: 90 }).action, 'charge')
  const inner = wheel(engine, { now: 60, deltaY: 90, innerBlocked: true })
  assert.equal(inner.action, 'cancel')
  assert.equal(inner.preventDefault, false, 'inner scroller keeps its own wheel input')
})

test('discrete mouse-wheel notches spaced past the settle window charge without the inertia lock', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 0)
  // First notch is absorbed as possible inertia; deliberate slow notches still flip.
  assert.equal(wheel(engine, { now: 40, deltaY: 100, deltaMode: 1 }).action, 'absorb')
  const second = wheel(engine, { now: 40 + 200, deltaY: 100, deltaMode: 1 })
  assert.equal(second.action, 'charge', 'a spaced deliberate notch after settle charges directly')
  const third = wheel(engine, { now: 440, deltaY: 100, deltaMode: 1 })
  assert.equal(third.action, 'flip', 'two spaced notches reach the 200px threshold and flip')
})

test('upward pushes at the top boundary charge and flip backwards', () => {
  const engine = createPagedScrollEngine()
  const up1 = wheel(engine, { now: 0, deltaY: 105, dir: 'up', atTop: true, atBottom: false })
  assert.equal(up1.action, 'charge')
  assert.equal(up1.detent.dir, -1)
  const up2 = wheel(engine, { now: 40, deltaY: 105, dir: 'up', atTop: true, atBottom: false })
  assert.equal(up2.action, 'flip')
  assert.equal(up2.dir, -1)
})

test('horizontal wheel input is ignored entirely', () => {
  const engine = createPagedScrollEngine()
  const outcome = engine.onWheel({
    now: 0, deltaY: 40, deltaX: 90, deltaMode: 0,
    atTop: false, atBottom: true, hasPrev: true, hasNext: true, innerBlocked: false,
  })
  assert.equal(outcome.action, 'none')
  assert.equal(outcome.preventDefault, false)
})

test('page changes reset the boundary memory so stale inertia cannot skip the new page', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  assert.equal(wheel(engine, { now: 110, deltaY: 105 }).action, 'absorb')
  engine.onPageChanged()
  // A push right after mounting the new page is treated as fresh input, not absorbed inertia.
  const fresh = wheel(engine, { now: 500, deltaY: 105 })
  assert.equal(fresh.action, 'charge')
})

test('normalizeWheelDeltaY converts line and page delta modes to pixels', () => {
  assert.equal(normalizeWheelDeltaY({ deltaY: 0, deltaMode: 0 }), 0)
  assert.equal(normalizeWheelDeltaY({ deltaY: 42, deltaMode: 0 }), 42)
  assert.equal(normalizeWheelDeltaY({ deltaY: 3, deltaMode: 1 }), 96)
  assert.equal(normalizeWheelDeltaY({ deltaY: 1, deltaMode: 2 }, 600), 510)
  assert.equal(normalizeWheelDeltaY({ deltaY: NaN, deltaMode: 0 }), 0)
})

test('isHorizontalWheel only engages when horizontal dominates', () => {
  assert.equal(isHorizontalWheel({ deltaX: 50, deltaY: 20 }), true)
  assert.equal(isHorizontalWheel({ deltaX: 20, deltaY: 50 }), false)
  assert.equal(isHorizontalWheel({ deltaX: 0, deltaY: 50 }), false)
})

// Minimal DOM double: findScrollableInnerContainer only needs the geometry/style surface.
function domNode({ tag = 'DIV', scrollHeight = 0, clientHeight = 0, scrollTop = 0, overflowY = 'visible', parent = null, matches = false }) {
  return {
    nodeType: 1,
    tagName: tag,
    scrollHeight,
    clientHeight,
    scrollTop,
    parentElement: parent,
    ownerDocument: { defaultView: null },
    style: { overflowY },
    matches: () => matches,
  }
}

test('inner scroll containers that can still move in the wheel direction block the detent', () => {
  const root = domNode({})
  root.ownerDocument.defaultView = null
  const inner = domNode({ scrollHeight: 400, clientHeight: 100, scrollTop: 50, overflowY: 'auto', parent: root })
  const leaf = domNode({ parent: inner })
  const down = findScrollableInnerContainer(leaf, root, 1)
  assert.equal(down.blocked, true)
  assert.equal(down.reason, 'inner-scroll')
  const up = findScrollableInnerContainer(leaf, root, -1)
  assert.equal(up.blocked, true, 'can still scroll up inside')
})

test('an inner scroller already at its own edge does not block the outer detent', () => {
  const root = domNode({})
  const inner = domNode({ scrollHeight: 400, clientHeight: 100, scrollTop: 300, overflowY: 'auto', parent: root })
  const leaf = domNode({ parent: inner })
  const down = findScrollableInnerContainer(leaf, root, 1)
  assert.equal(down.blocked, false, 'inner is at bottom: outer boundary logic may engage')
  const up = findScrollableInnerContainer(leaf, root, -1)
  assert.equal(up.blocked, true, 'inner can still scroll up')
})

test('textareas and selects scroll independently of the detent', () => {
  const root = domNode({})
  const textarea = domNode({ tag: 'TEXTAREA', scrollHeight: 300, clientHeight: 80, scrollTop: 10, parent: root })
  assert.equal(findScrollableInnerContainer(textarea, root, 1).blocked, true)
  assert.equal(findScrollableInnerContainer(textarea, root, -1).blocked, true)
})

test('floating overlays (menus, listboxes) always block the outer detent', () => {
  const root = domNode({})
  const menu = domNode({ parent: root, matches: true })
  const item = domNode({ parent: menu })
  const outcome = findScrollableInnerContainer(item, root, 1)
  assert.equal(outcome.blocked, true)
  assert.equal(outcome.reason, 'overlay')
})

test('targets outside the page scroller are treated as blocked, never as charge', () => {
  const root = {
    nodeType: 1,
    ownerDocument: { defaultView: null },
    contains: () => false,
  }
  const outsider = domNode({})
  assert.equal(findScrollableInnerContainer(outsider, root, 1).blocked, true)
})
