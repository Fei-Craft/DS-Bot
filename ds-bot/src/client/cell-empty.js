import { createElement as h, useLayoutEffect, useRef } from 'react'
import { syncHostAncestors, syncHostSlotEmptied } from './chat-room.js'

// A cell that draws nothing marks itself, so the row or seat wrapping it can tell a
// cell DS Bot emptied from one another renderer filled — a cell holding only text has
// no element child for a descendant check to see. The mark also reaches the slot that
// carries it: :has() cannot nest, so no selector can ask whether every node in a seat
// holds just the mark; the slot's own attribute can say it.
// The slot counts as emptied only while every child in it is a mark, `gone` aside —
// a node whose cell puts a visible event next to a mark stays shown.
const emptied = (slot, gone) => {
  let marks = 0
  for (const node of slot.childNodes) {
    if (node === gone) continue
    if (node.nodeType !== 1 || !node.hasAttribute('data-bt-empty')) return false
    marks += 1
  }
  return marks > 0
}

function applySlotEmptied(slot, gone) {
  const next = emptied(slot, gone)
  const had = slot.hasAttribute('data-bt-emptied')
  if (next) {
    if (!had) slot.dataset.btEmptied = ''
  } else if (had) {
    delete slot.dataset.btEmptied
  }
  if (next !== had) syncHostSlotEmptied(slot, next)
}

// Share one MutationObserver per document across all mounted CellEmpty markers.
// Each slot is observed with `childList: true` (no `subtree`), so streaming text
// inside neighboring bubbles never invokes this observer, and `counts` stays weak
// so unmounted slots cannot be retained by JS.
const observersByDoc = new WeakMap()

function retainSlotObserver(slot) {
  if (typeof MutationObserver !== 'function') return () => {}
  const doc = slot.ownerDocument
  if (!doc) return () => {}
  let state = observersByDoc.get(doc)
  if (!state) {
    const counts = new WeakMap()
    const observed = new WeakSet()
    const observer = new MutationObserver((records) => {
      const dirty = new Set()
      for (const record of records) {
        const target = record.target
        if ((counts.get(target) ?? 0) > 0) dirty.add(target)
      }
      for (const node of dirty) applySlotEmptied(node)
    })
    state = { observer, counts, observed, activeCount: 0 }
    observersByDoc.set(doc, state)
  }
  const prev = state.counts.get(slot) ?? 0
  state.counts.set(slot, prev + 1)
  if (prev === 0) state.activeCount += 1
  if (!state.observed.has(slot)) {
    state.observed.add(slot)
    state.observer.observe(slot, { childList: true })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const current = state.counts.get(slot) ?? 0
    if (current <= 1) {
      if (current === 1) {
        state.counts.delete(slot)
        state.activeCount -= 1
      }
    } else {
      state.counts.set(slot, current - 1)
    }
    if (state.activeCount <= 0) {
      state.observer.disconnect()
      if (observersByDoc.get(doc) === state) observersByDoc.delete(doc)
    }
  }
}

export function CellEmpty({ className }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const marker = ref.current
    if (!marker) return undefined
    // Skip ancestor host-bridge walks when the immediate parent already carries
    // `data-bt-slot`; no closer slot can sit between `marker` and its parent.
    let slot = marker.parentElement?.hasAttribute?.('data-bt-slot')
      ? marker.parentElement
      : null
    if (!slot) {
      syncHostAncestors(marker)
      slot = marker.closest('[data-bt-slot]')
    }
    if (!slot) return undefined
    applySlotEmptied(slot)
    const release = retainSlotObserver(slot)
    // This mark may still sit in the slot when the cleanup runs, so it is left
    // out of the count itself.
    return () => { release(); applySlotEmptied(slot, marker) }
  }, [])
  return h('span', { ref, className, hidden: true, 'data-bt-empty': true })
}
