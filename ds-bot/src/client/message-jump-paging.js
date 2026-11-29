// The palette's jump only finds a message that is already mounted: the shell's
// `jumpToMountedMessage` gives up after 2 s and never pages. This module adds the
// missing leg for an older hit — page the chat window back through the turn's
// `turn/start` seq until the row is mounted, then hand it to the shell's own
// highlight.
//
// Two shell behaviours this has to work with, both learned from its source:
// - after a history page lands, `ChatViewport` keeps its paging anchor and
//   rewrites the scroll position after a programmatic move, so `scrollIntoView`
//   inside the highlight is undone until a reading intent releases it;
// - a page can commit after the landing, moving the row and replacing it.
// So the row is released and highlighted again while it settles.
//
// Paging is one `Session.loadThrough(seq)` request (the same primitive the
// shell's own turn rail uses); the host pages internally. The bound here is a
// wall-clock budget plus a small attempt cap, not a page-count loop we drive.

import { messageJumpStep } from './message-jump.js'

/** Time the mounted-row jump gets before this fallback starts paging. */
export const JUMP_GRACE_MS = 250
/** Wall-clock budget for the whole paging fallback. */
export const JUMP_TIMEOUT_MS = 12000
const MOUNT_WAIT_MS = 1500
const FOLLOW_MS = 1200
const POLL_MS = 60

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Hand scroll ownership back to the reader. The shell releases its paging anchor
 * on a reading intent, which is what a search jump is; a zero-delta wheel is the
 * least invasive way to deliver one without moving anything itself.
 * @param scroller - the chat's scrolling element.
 * @param doc - document owning the event constructor.
 */
export function releasePaging(scroller, doc) {
  const win = doc?.defaultView ?? globalThis
  const WheelEventCtor = win?.WheelEvent ?? globalThis.WheelEvent
  if (scroller === null || scroller === undefined || typeof WheelEventCtor !== 'function') return
  scroller.dispatchEvent(new WheelEventCtor('wheel', { bubbles: true, cancelable: true, deltaY: 0, deltaMode: 0 }))
}

/**
 * Drop marks left by an older jump so only the row the reader just asked for
 * flashes. The shell keeps one timer per row, so a superseded mark would
 * otherwise stay lit next to the new one.
 * @param doc - document holding the rows.
 * @param keep - the row whose mark must stay.
 */
export function clearMarks(doc, keep) {
  for (const row of doc?.querySelectorAll?.('.bt-message-jump') ?? []) {
    if (row !== keep) row.classList?.remove?.('bt-message-jump')
  }
}

/** The chat's scrollport for one mounted row. */
function scrollerOf(row) {
  return row?.closest?.('[data-conversation-scroll]') ?? null
}

/**
 * Put a row in the middle of its chat scrollport by writing the offset directly.
 * `scrollIntoView` alone is not enough here: the shell's paging anchor rewrites
 * the scroll position after that call, while an explicit write after the anchor
 * was released holds (the same repair the palette jump needed before).
 * @param row - the mounted row.
 */
export function centerRow(row) {
  const scroller = scrollerOf(row)
  if (scroller === null) {
    row?.scrollIntoView?.({ block: 'center' })
    return
  }
  const box = scroller.getBoundingClientRect?.()
  const rect = row?.getBoundingClientRect?.()
  if (box === undefined || rect === undefined) return
  const middle = scroller.scrollTop + (rect.top - box.top) - Math.max(0, (box.height - rect.height) / 2)
  scroller.scrollTop = Math.max(0, Math.round(middle))
}

/** Whether a mounted row currently sits inside its scrollport. */
export function rowInView(row) {
  const scroller = scrollerOf(row)
  if (scroller === null) return true
  const box = scroller.getBoundingClientRect?.()
  const rect = row.getBoundingClientRect?.()
  if (box === undefined || rect === undefined) return true
  return rect.top >= box.top && rect.bottom <= box.bottom - 8
}

/**
 * Land one mounted row: release the shell's paging anchor, run the caller's
 * highlight, then repair the row while late commits settle.
 * @param row - the mounted row.
 * @param options - highlight callback, currency check, and timings.
 */
export async function landRow(row, {
  settle, isCurrent = () => true, doc = globalThis.document,
  followMs = FOLLOW_MS, pollMs = POLL_MS, findRow,
} = {}) {
  // The highlight scrolls through `scrollIntoView`, which re-arms the shell's
  // paging anchor; so it runs first, and the explicit centering after it is the
  // one that has to hold.
  clearMarks(doc, row)
  releasePaging(scrollerOf(row), doc)
  await settle?.(row)
  for (let i = 0; i < 8; i += 1) {
    releasePaging(scrollerOf(row), doc)
    centerRow(row)
    await wait(Math.min(70, pollMs))
    if (rowInView(row)) break
  }
  if (followMs <= 0) return
  const until = Date.now() + followMs
  while (Date.now() < until) {
    await wait(Math.min(120, pollMs))
    if (!isCurrent()) return
    const current = findRow === undefined ? row : findRow()
    if (current === null || current === undefined) continue
    if (rowInView(current)) continue
    releasePaging(scrollerOf(current), doc)
    if (!current.classList?.contains?.('bt-message-jump')) await settle?.(current)
    centerRow(current)
  }
}

/**
 * Page history back until the target turn is mounted, then land on it. A mounted
 * hit is left to the caller's own jump (grace window); an absent one is paged in
 * through `loadThrough(seq)`.
 * @param options - the target seq, row finder, pager, highlight, and budgets.
 * @returns how the fallback ended: `mounted`, `missed` (silent, matching today),
 * `failed`, `left` (the reader moved on), or `skipped` (nothing to page by).
 */
export async function pageToMessage({
  seq, findRow, loadThrough, settle, isCurrent = () => true,
  doc = globalThis.document, now = Date.now,
  graceMs = JUMP_GRACE_MS, timeoutMs = JUMP_TIMEOUT_MS,
  mountWaitMs = MOUNT_WAIT_MS, pollMs = POLL_MS, followMs = FOLLOW_MS,
} = {}) {
  if (!Number.isInteger(seq) || typeof findRow !== 'function' || typeof loadThrough !== 'function') return 'skipped'
  const started = now()
  const deadline = started + timeoutMs
  // The shell's mounted-row jump runs first; this only watches for a row that
  // appears during that grace, and still lands it itself: the shell's highlight
  // scrolls through `scrollIntoView`, which the paging anchor can undo.
  while (now() - started < graceMs) {
    if (!isCurrent()) return 'left'
    const row = findRow()
    if (row) {
      await landRow(row, { settle, isCurrent, doc, pollMs, findRow, followMs })
      return 'mounted'
    }
    await wait(pollMs)
  }
  const tried = new Set()
  let cursor = 0
  let attempts = 0
  let failed = false
  while (now() < deadline) {
    if (!isCurrent()) return 'left'
    const row = findRow()
    const step = messageJumpStep({
      row,
      waiting: false,
      failed,
      // One request is the whole page-set for this seq: after it, or after it
      // fails, the shell step itself reports `stop`.
      cursor: attempts >= 1 ? null : ++cursor,
    }, tried)
    if (step === 'found') {
      await landRow(row, { settle, isCurrent, doc, pollMs, findRow, followMs })
      return 'mounted'
    }
    if (step === 'stop') return failed ? 'failed' : 'missed'
    // 'load': one `loadThrough` request is the whole page-set for this seq, so a
    // success is never retried; only a failed request is, up to the cap.
    tried.add(cursor)
    attempts += 1
    failed = false
    try {
      await loadThrough(seq)
    } catch {
      failed = true
      continue
    }
    const mounted = await waitForRow(findRow, mountWaitMs, isCurrent, pollMs)
    if (mounted === 'left') return 'left'
    if (mounted !== null) {
      await landRow(mounted, { settle, isCurrent, doc, pollMs, findRow, followMs })
      return 'mounted'
    }
    return 'missed'
  }
  return 'missed'
}

/** Wait for the row a page just brought in; the commit lands a frame or more later. */
async function waitForRow(findRow, ms, isCurrent, pollMs) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (!isCurrent()) return 'left'
    const row = findRow()
    if (row) return row
    await wait(pollMs)
  }
  return null
}