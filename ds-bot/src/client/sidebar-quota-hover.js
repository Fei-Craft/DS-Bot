// Lazy sidebar quota hover controller: the shared hover group, hover intent, the
// Escape layer and the detail popover. Loaded by the sidebar-quota.js shell on the
// first pointer or focus, never at first paint.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { HOVER_TIMING, createHoverGroup, useHoverIntent } from './ui/hover.js'
import { isSidebarQuotaBlocked } from './quota-store-core.js'
import { SidebarQuotaPopover, sidebarQuotaPopoverPlace } from './sidebar-quota-popover.js'

// The whole sidebar shares one group: after any row opens, its siblings open with
// 0ms delay and at most one popover is open at a time.
const SIDEBAR_QUOTA_HOVER_GROUP = createHoverGroup()

// Blur on the row button is not "the user left the card" when the pointer is
// already in the portaled popover, or when focus moved into it. Mousedown on
// the portal blurs the button because the portal is outside its DOM subtree;
// closing there unmounts the card before a text selection can start.
export function sidebarQuotaBlurKeepsOpen(event, { pointerInside = false, pop = null } = {}) {
  if (pointerInside) return true
  const next = event?.relatedTarget
  if (next == null) return false
  if (next === pop) return true
  return typeof pop?.contains === 'function' && pop.contains(next)
}

export function SidebarQuotaHoverHost({ route, state, refs, bridge }) {
  const view = state.view
  const anchorRef = refs[0]
  const titleRef = refs[1]
  const canOpen = state.slot != null && !isSidebarQuotaBlocked()
  const [place, setPlace] = useState(null)
  const popRef = useRef(null)
  const pointerInPopover = useRef(false)
  const lastPointerType = useRef(null)
  const focusTimer = useRef(null)
  const hoverTimer = useRef(null)
  const open = place !== null && canOpen

  const clearFocusTimer = useCallback(() => {
    if (focusTimer.current !== null) {
      clearTimeout(focusTimer.current)
      focusTimer.current = null
    }
  }, [])
  useEffect(() => clearFocusTimer, [clearFocusTimer])
  const clearHoverTimer = () => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
  }

  const requestOpen = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect?.()
    setPlace(sidebarQuotaPopoverPlace(rect))
  }, [anchorRef])

  const hover = useHoverIntent({
    group: SIDEBAR_QUOTA_HOVER_GROUP,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    closeDelay: HOVER_TIMING.CARD_LEAVE_MS,
    disabled: !canOpen,
    allowTouchFocus: true,
    onOpen: requestOpen,
    onClose: () => {
      pointerInPopover.current = false
      setPlace(null)
    },
  })

  // Escape, an outside scroll and a resize unmount the card without a
  // mouseleave, so the pointer flag has to be cleared here as well: a stale
  // `true` would keep every later keyboard blur from closing the card.
  const closeNow = useCallback(() => {
    pointerInPopover.current = false
    hover.closeNow('close', { cool: false })
    setPlace(null)
  }, [hover])

  useEscape(closeNow, open, { priority: ESCAPE_PRIORITY.ISLAND })

  // Scrolling inside the popover or an unrelated pane (e.g. a streaming chat
  // transcript) keeps the popover open; only scrolling the document or an
  // ancestor of the anchored sidebar row dismisses it so coordinates never go stale.
  useEffect(() => {
    if (place === null || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const isNode = value => (typeof Node !== 'undefined' ? value instanceof Node : Boolean(value && typeof value.contains === 'function'))
    const onScroll = (event) => {
      const target = event?.target
      if (popRef.current && isNode(target) && popRef.current.contains?.(target)) return
      const doc = typeof document !== 'undefined' ? document : null
      if (target === doc || target === doc?.scrollingElement || (isNode(target) && anchorRef.current && target.contains?.(anchorRef.current))) {
        closeNow()
      }
    }
    const onResize = () => closeNow()
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [place, closeNow, anchorRef])

  bridge.ui = {
    enter: () => {
      if (hoverTimer.current === null) hover.scheduleOpen(false)
    },
    leave: () => {
      bridge.ea = null
      clearHoverTimer()
      hover.scheduleClose()
    },
    focus: () => {
      clearFocusTimer()
      focusTimer.current = setTimeout(() => {
        focusTimer.current = null
        hover.openNow('focus')
      }, 300)
    },
    blur: (event) => {
      bridge.fa = null
      clearFocusTimer()
      if (sidebarQuotaBlurKeepsOpen(event, { pointerInside: pointerInPopover.current, pop: popRef.current })) return
      hover.closeNow('blur', { cool: false })
    },
  }

  // The eager shell records the pointer/focus time while this chunk was loading:
  // the 450ms intent delay counts from that moment, not from chunk arrival.
  // Clear `bridge.ea`/`bridge.fa` only when the open actually fires (or on leave/blur),
  // so React StrictMode double-mount cleanup never discards the pending timestamp.
  useEffect(() => {
    const arm = (key, delay, reason, timer) => {
      const at = bridge[key]
      if (at === null || at === undefined) return
      const wait = delay - (Date.now() - at)
      if (wait <= 0 || (reason === 'hover' && SIDEBAR_QUOTA_HOVER_GROUP.isWarm())) {
        bridge[key] = null
        hover.openNow(reason)
      } else {
        timer.current = setTimeout(() => {
          timer.current = null
          bridge[key] = null
          hover.openNow(reason)
        }, wait)
      }
    }
    arm('ea', HOVER_TIMING.CARD_OPEN_MS, 'hover', hoverTimer)
    arm('fa', 300, 'focus', focusTimer)
    return () => {
      clearHoverTimer()
      clearFocusTimer()
    }
  }, [])

  if (!open) return null
  return h(SidebarQuotaPopover, {
    route,
    view,
    place,
    popRef,
    titleText: titleRef?.current ?? '',
    onMouseEnter: (event) => { pointerInPopover.current = true; event?.stopPropagation?.(); hover.cancelClose() },
    onMouseLeave: (event) => { pointerInPopover.current = false; event?.stopPropagation?.(); hover.scheduleClose() },
    onPointerDown: (event) => {
      lastPointerType.current = event?.pointerType ?? null
      if (event?.pointerType === 'mouse') pointerInPopover.current = true
    },
    onMouseDown: () => {
      if (lastPointerType.current === null || lastPointerType.current === 'mouse') pointerInPopover.current = true
    },
  })
}
