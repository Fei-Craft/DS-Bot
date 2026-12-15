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

export function SidebarQuotaHoverHost({ route, state, refs, bridge }) {
  const view = state.view
  const anchorRef = refs[0]
  const titleRef = refs[1]
  const canOpen = state.slot != null && !isSidebarQuotaBlocked()
  const [place, setPlace] = useState(null)
  const popRef = useRef(null)
  const focusTimer = useRef(null)
  const pendingTimer = useRef(null)
  const open = place !== null && canOpen

  const clearFocusTimer = useCallback(() => {
    if (focusTimer.current !== null) {
      clearTimeout(focusTimer.current)
      focusTimer.current = null
    }
  }, [])
  useEffect(() => clearFocusTimer, [clearFocusTimer])

  const requestOpen = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect?.()
    setPlace(sidebarQuotaPopoverPlace(rect))
  }, [anchorRef])

  const hover = useHoverIntent({
    group: SIDEBAR_QUOTA_HOVER_GROUP,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    closeDelay: HOVER_TIMING.CARD_LEAVE_MS,
    disabled: !canOpen,
    onOpen: requestOpen,
    onClose: () => setPlace(null),
  })

  const closeNow = useCallback(() => {
    hover.closeNow('close', { cool: false })
    setPlace(null)
  }, [hover])

  useEscape(closeNow, open, { priority: ESCAPE_PRIORITY.ISLAND })

  // Scrolling inside the popover is its own scroll area; page/sidebar scroll and
  // viewport resize dismiss it (the popover would otherwise stay at old coordinates).
  useEffect(() => {
    if (place === null || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onScroll = (event) => {
      if (popRef.current?.contains?.(event?.target)) return
      closeNow()
    }
    const onResize = () => closeNow()
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [place, closeNow])

  bridge.ui = {
    enter: () => hover.scheduleOpen(false),
    leave: () => {
      if (pendingTimer.current !== null) { clearTimeout(pendingTimer.current); pendingTimer.current = null }
      hover.scheduleClose()
    },
    focus: () => {
      clearFocusTimer()
      focusTimer.current = setTimeout(() => {
        focusTimer.current = null
        hover.openNow('focus')
      }, 300)
    },
    blur: () => { clearFocusTimer(); hover.closeNow('blur', { cool: false }) },
  }

  // The eager shell records the pointer/focus time while this chunk was loading:
  // the 450ms intent delay counts from that moment, not from chunk arrival.
  useEffect(() => {
    const arm = (at, delay, reason) => {
      if (at === null || at === undefined) return false
      const wait = delay - (Date.now() - at)
      if (wait <= 0 || (reason === 'hover' && SIDEBAR_QUOTA_HOVER_GROUP.isWarm())) hover.openNow(reason)
      else pendingTimer.current = setTimeout(() => { pendingTimer.current = null; hover.openNow(reason) }, wait)
      return true
    }
    if (arm(bridge.ea, HOVER_TIMING.CARD_OPEN_MS, 'hover')) bridge.ea = null
    if (arm(bridge.fa, 300, 'focus')) bridge.fa = null
    return () => { if (pendingTimer.current !== null) { clearTimeout(pendingTimer.current); pendingTimer.current = null } }
  }, [])

  if (!open) return null
  return h(SidebarQuotaPopover, {
    route,
    view,
    place,
    popRef,
    titleText: titleRef?.current ?? '',
    onMouseEnter: (event) => { event?.stopPropagation?.(); hover.cancelClose() },
    onMouseLeave: (event) => { event?.stopPropagation?.(); hover.scheduleClose() },
  })
}
