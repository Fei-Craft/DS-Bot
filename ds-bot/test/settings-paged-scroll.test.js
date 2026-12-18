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
  const push1 = wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 55 })
  assert.equal(push1.action, 'charge')
  assert.ok(push1.progress > 0 && push1.progress < 1)
  assert.equal(push1.preventDefault, true, 'charging consumes the wheel so the clamped page does not fight')
  assert.equal(push1.detent.active, true)
  assert.equal(push1.detent.dir, 1)
  const push2 = wheel(engine, { now: 300, deltaY: 55 })
  assert.equal(push2.action, 'charge')
  assert.ok(push2.progress > push1.progress, 'charge accumulates across pushes')
  const push3 = wheel(engine, { now: 340, deltaY: 55 })
  assert.equal(push3.action, 'flip', 'crossing the charge threshold flips')
  assert.equal(push3.dir, 1)
  assert.equal(push3.preventDefault, true)
})

test('a single huge first-touch input is absorbed, never charged, no matter how large', () => {
  const engine = createPagedScrollEngine()
  const huge = wheel(engine, { now: 1000, deltaY: 900 })
  assert.equal(huge.action, 'absorb', 'the first input that lands on a boundary is absorbed as a first touch')
  assert.equal(huge.detent.active, false, 'one input never shows the detent no matter how large the flick')
})

test('a flick on a page too short to scroll can never flip by itself', () => {
  const engine = createPagedScrollEngine()
  // No scroll events at all: the page fits and never moves. A hard dense flick arrives.
  const first = wheel(engine, { now: 1000, deltaY: 120 })
  assert.equal(first.action, 'absorb', 'the first touch on a non-scrolling page is absorbed')
  for (const [index, now] of [1010, 1020, 1030, 1040].entries()) {
    const outcome = wheel(engine, { now, deltaY: 90 - index * 15 })
    assert.equal(outcome.action, 'absorb', `the decaying dense tail at ${now}ms keeps absorbing`)
    assert.notEqual(outcome.action, 'flip')
  }
  // Only after the gesture pauses may a restarted push begin charging.
  const restarted = wheel(engine, { now: 1040 + DEFAULTS.gestureGapMs + 30, deltaY: 105 })
  assert.equal(restarted.action, 'charge', 'a paused-and-restarted push charges normally')
})

test('the inertia tail that continues past a page flip is absorbed by the cooldown without flipping again', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  assert.equal(wheel(engine, { now: 120, deltaY: 105 }).action, 'absorb')
  // Pause past the gesture gap, then push deliberately until the flip.
  assert.equal(wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 105 }).action, 'charge')
  const flipAt = 120 + DEFAULTS.gestureGapMs + 70
  assert.equal(wheel(engine, { now: flipAt, deltaY: 105 }).action, 'flip')
  // The same gesture's tail keeps arriving on the freshly mounted next page.
  for (const [index, offset] of [30, 60, 90].entries()) {
    const outcome = wheel(engine, { now: flipAt + offset, deltaY: 60 - index * 10 })
    assert.equal(outcome.action, 'absorb', `inertia tail at +${offset}ms must not flip the new page`)
  }
  engine.onPageChanged()
  const stillTail = wheel(engine, { now: flipAt + 120, deltaY: 40 })
  assert.notEqual(stillTail.action, 'flip')
  // Once the gesture stops long enough, a deliberate new push is absorbed once as the
  // first touch on this edge, and the follow-up after a quiet gap charges normally.
  const firstFresh = flipAt + DEFAULTS.maxCooldownMs + DEFAULTS.gestureGapMs
  assert.equal(wheel(engine, { now: firstFresh, deltaY: 105 }).action, 'absorb', 'the first touch on the new edge is absorbed, not charged')
  const second = wheel(engine, { now: firstFresh + DEFAULTS.gestureGapMs + 20, deltaY: 105 })
  assert.equal(second.action, 'charge', 'the paused-and-restarted push charges normally')
})

test('cooldown prevents immediate multi-page skipping while the gesture continues', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  wheel(engine, { now: 120, deltaY: 105 })
  wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 105 })
  const flipAt = 120 + DEFAULTS.gestureGapMs + 70
  assert.equal(wheel(engine, { now: flipAt, deltaY: 105 }).action, 'flip')
  engine.onPageChanged()
  // User keeps pushing hard in the same direction within the cooldown window.
  const again = wheel(engine, { now: flipAt + 40, deltaY: 200 })
  assert.notEqual(again.action, 'flip', 'no back-to-back flip inside the cooldown window')
  const stillNo = wheel(engine, { now: flipAt + 70, deltaY: 200 })
  assert.notEqual(stillNo.action, 'flip')
})

test('reversing direction while charging cancels the detent cleanly', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  wheel(engine, { now: 120, deltaY: 60 })
  assert.equal(wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 60 }).action, 'charge')
  const reverse = wheel(engine, { now: 360, deltaY: 60, dir: 'up', atBottom: true, atTop: false })
  assert.equal(reverse.action, 'cancel')
  // After the cancel, charge starts from zero: the first new touch is absorbed and the
  // follow-up only begins to charge — a cancelled charge never completes the flip.
  const next = wheel(engine, { now: 520, deltaY: 60 })
  assert.equal(next.action, 'absorb', 'the first touch after the cancel is absorbed')
  const charged = wheel(engine, { now: 520 + DEFAULTS.gestureGapMs + 20, deltaY: 60 })
  assert.equal(charged.action, 'charge')
  assert.ok(charged.progress < 0.5, 'the cancelled charge does not leak into the next gesture')
})

test('idle pauses decay the charge so a slow accidental trickle never flips', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  wheel(engine, { now: 120, deltaY: 60 })
  assert.equal(wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 60 }).action, 'charge')
  engine.onIdleDecay()
  const later = wheel(engine, { now: 700, deltaY: 60 })
  assert.equal(later.action, 'absorb', 'the first touch after a long idle gap is absorbed')
  const resumed = wheel(engine, { now: 700 + DEFAULTS.gestureGapMs + 20, deltaY: 60 })
  assert.equal(resumed.action, 'charge')
  assert.ok(resumed.progress <= 0.5, 'decayed charge restarts instead of accumulating across idle gaps')
})

test('scrolling away from the boundary clears any active charge', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(1, 100)
  wheel(engine, { now: 120, deltaY: 90 })
  assert.equal(wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 90 }).action, 'charge')
  const moved = engine.onScrollMoved(-1, 340)
  assert.equal(moved.changed, true)
  const fresh = wheel(engine, { now: 3000, deltaY: 90 })
  assert.equal(fresh.action, 'absorb', 'returning to the edge absorbs the first touch')
  const resumed = wheel(engine, { now: 3000 + DEFAULTS.gestureGapMs + 20, deltaY: 90 })
  assert.equal(resumed.action, 'charge')
  assert.ok(resumed.progress < 0.9, 'charge restarted from zero after the page scrolled')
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
  engine.onScrollMoved(1, 100)
  wheel(engine, { now: 120, deltaY: 90 })
  assert.equal(wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 90 }).action, 'charge')
  const inner = wheel(engine, { now: 340, deltaY: 90, innerBlocked: true })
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
  assert.equal(third.action, 'flip', 'two spaced notches reach the charge threshold and flip')
})

test('upward pushes at the top boundary charge and flip backwards', () => {
  const engine = createPagedScrollEngine()
  engine.onScrollMoved(-1, 100)
  assert.equal(wheel(engine, { now: 120, deltaY: 105, dir: 'up', atTop: true, atBottom: false }).action, 'absorb')
  const up1 = wheel(engine, { now: 120 + DEFAULTS.gestureGapMs + 30, deltaY: 105, dir: 'up', atTop: true, atBottom: false })
  assert.equal(up1.action, 'charge')
  assert.equal(up1.detent.dir, -1)
  const up2 = wheel(engine, { now: 330, deltaY: 105, dir: 'up', atTop: true, atBottom: false })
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
  // Stale momentum must not flip the freshly mounted page: the first input there is
  // absorbed as a first touch, and only a paused-and-restarted push may charge.
  const first = wheel(engine, { now: 500, deltaY: 105 })
  assert.equal(first.action, 'absorb')
  const restarted = wheel(engine, { now: 500 + DEFAULTS.gestureGapMs + 20, deltaY: 105 })
  assert.equal(restarted.action, 'charge')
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
