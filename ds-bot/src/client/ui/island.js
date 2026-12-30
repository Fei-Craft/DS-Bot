// Canonical top Dynamic Island carrier (`DynamicIsland`, `IslandNotice`, `IslandPod`,
// `IslandPanel`, `IslandPager`).
//
// Every top-of-conversation notification, status pod, approval deck, background-task
// deck, goal bar, pending-learning review, or connection alert mounts inside this single
// morphing glass surface rather than inventing ad-hoc top banners or popups.
import { createElement as h, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from '../icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, reducedEffects, reducedMotion, spring, useMorph } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape, useInert } from '../overlay-hooks.js'
import { t } from '../i18n.js'
import { IslandLiveContext, IslandLiveNodes, IslandLiveProvider, IslandLiveScope, IslandNotice, useIslandLiveRegion } from './island-live.js'

export { IslandLiveNodes, IslandLiveProvider, IslandLiveScope, IslandNotice, useIslandLiveRegion }

const canAnimateExit = () => typeof Element !== 'undefined'
  && typeof Element.prototype?.animate === 'function'
  && !reducedEffects()
  && !reducedMotion()

// Keeps a closing panel mounted inside the SAME wrapper element (zero React unmount/remount,
// so child entrance animations never replay) while collapsing its layout height to 0 so
// DynamicIsland's useMorph glides smoothly shut without an empty-box flash or mid-air hover radius.
export function useIslandExit(open, panel) {
  const slotRef = useRef(null)
  const widthRef = useRef(0)
  const lastPanelRef = useRef(null)
  const prevOpenRef = useRef(open)
  const [exiting, setExiting] = useState(false)
  if (open) {
    lastPanelRef.current = panel ?? null
  }
  const canAnimate = canAnimateExit()
  const closingNow = !open && prevOpenRef.current && lastPanelRef.current !== null && canAnimate
  useLayoutEffect(() => {
    if (!open || !slotRef.current) return
    const width = slotRef.current.offsetWidth
    if (width > 0 && (!exiting || width > widthRef.current)) {
      widthRef.current = width
    }
  }, [open])
  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = open
    if (open) {
      if (exiting) setExiting(false)
      return undefined
    }
    if (wasOpen && lastPanelRef.current !== null && canAnimateExit() && typeof setTimeout === 'function') {
      setExiting(true)
      const timer = setTimeout(() => {
        setExiting(false)
        lastPanelRef.current = null
      }, SPRING_SLIDE.duration)
      return () => clearTimeout(timer)
    }
    lastPanelRef.current = null
    if (exiting) setExiting(false)
    return undefined
  }, [open])

  if (!canAnimate) return open ? panel : null
  const closing = !open && (exiting || closingNow) && lastPanelRef.current !== null
  const content = open ? panel : closing ? lastPanelRef.current : null
  if (content === null || content === undefined) return null
  return h('div', {
    className: 'bt-island-slot',
    'data-closing': closing || undefined,
    'aria-hidden': closing || undefined,
    style: closing && widthRef.current > 0 ? { '--bt-slot-w': `${widthRef.current}px` } : undefined,
    ref: (node) => {
      slotRef.current = node
      if (node && 'inert' in node) node.inert = closing
    },
  }, content)
}

// One standardized compact row + optional expandable panel inside DynamicIsland.
export function IslandPod({
  dotTone = null,
  icon = null,
  label,
  meta = null,
  count = null,
  faces = null,
  action = null,
  splitAction = false,
  open = false,
  expandable = true,
  onClick = null,
  live = 'off',
  livePriority = 0,
  announcement = null,
  className = '',
  barClassName = '',
  barAttrs = null,
  panel = null,
}) {
  const interactive = typeof onClick === 'function'
  const barClasses = ['bt-island-pod-bar', barClassName, className].filter(Boolean).join(' ')
  const lead = [
    dotTone ? h('span', { key: 'dot', className: 'bt-island-pod-dot', 'data-tone': dotTone, 'aria-hidden': true }) : null,
    icon ? h('span', { key: 'ico', className: 'bt-island-pod-ico', 'aria-hidden': true }, icon) : null,
    h('span', { key: 'lbl', className: 'bt-island-pod-label' }, h('span', { className: 'bt-island-fit' }, label)),
    meta ? h('span', { key: 'meta', className: 'bt-island-pod-meta' }, meta) : null,
    count !== null && count !== undefined ? h('span', { key: 'cnt', className: 'bt-island-pod-count' }, count) : null,
    faces,
  ]
  const chevron = expandable && interactive ? h('span', { key: 'chev', className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon)) : null
  // When an interactive bar also carries sibling interactive buttons (`splitAction`,
  // e.g. LiveVoicePod), keep the outer container a <div> and wrap only the primary
  // trigger area in a <button> so controls never produce invalid nested <button> DOM.
  const bar = interactive && splitAction && action
    ? h('div', { className: barClasses, ...barAttrs },
      h('button', {
        type: 'button',
        className: 'bt-island-pod-main',
        'aria-expanded': expandable ? open : undefined,
        onClick,
      }, ...lead, chevron),
      action)
    : interactive
      ? h('button', {
          type: 'button',
          className: barClasses,
          'aria-expanded': expandable ? open : undefined,
          onClick,
          ...barAttrs,
        }, ...lead, action, chevron)
      : h('div', { className: barClasses, ...barAttrs }, ...lead, action)
  const liveRole = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined
  const liveText = announcement !== null && announcement !== undefined
    ? String(announcement)
    : typeof label === 'string' || typeof label === 'number'
      ? String(label)
      : ''
  const liveChannel = useContext(IslandLiveContext)
  const podTokenRef = useRef(null)
  if (!podTokenRef.current) podTokenRef.current = Symbol('island-pod')
  useEffect(() => {
    if (!liveChannel) return undefined
    const token = podTokenRef.current
    if (!liveRole || !liveText) {
      liveChannel.clear(token)
      return undefined
    }
    liveChannel.report(token, live, liveText, livePriority)
    return undefined
  }, [liveChannel, liveRole, live, liveText, livePriority])
  useEffect(() => () => {
    liveChannel?.clear(podTokenRef.current)
  }, [liveChannel])
  // Keep status/alert live region outside interactive <button> so native button role stays intact.
  // When mounted inside DynamicIsland / IslandLiveProvider, route announcements through its
  // pre-mounted live region instead of inserting a fresh role="status" node with initial text.
  const liveRegion = !liveChannel && liveRole
    ? h('span', {
        className: 'bt-sr',
        role: liveRole,
        'aria-live': live,
        'aria-atomic': 'true',
      }, liveText)
    : null
  const panelSlot = useIslandExit(open, panel)
  return h(Fragment, null, bar, liveRegion, panelSlot)
}

// Standardized expanded panel body inside DynamicIsland.
export function IslandPanel({ label, className = '', footer = null, children, bodyRef }) {
  return h('div', {
    className: className ? `bt-island-panel ${className}` : 'bt-island-panel',
    role: 'region',
    'aria-label': label,
  },
  h('div', { className: 'bt-island-panel-body', ref: bodyRef }, children),
  footer ? h('div', { className: 'bt-island-panel-foot' }, footer) : null)
}

// Reusable Left/Right single-card pager for DynamicIsland panels.
export function IslandPager({ count, index, onStep, onSelect = null, label = '', keyboard = true }) {
  const stepRef = useRef(onStep)
  stepRef.current = onStep
  useEffect(() => {
    if (!keyboard || count <= 1 || typeof window === 'undefined') return undefined
    const onKey = (event) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const target = event.target
      const typing = target && typeof target === 'object' && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)
      if (typing) return
      if (typeof target?.closest === 'function' && target.closest('[role="dialog"],[role="alertdialog"],[role="slider"],[role="listbox"],[role="menu"]')) return
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function' && document.querySelector('[aria-modal="true"]:not([data-leaving]),[role="alertdialog"]:not([data-leaving])')) return
      event.preventDefault()
      stepRef.current(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [keyboard, count])

  if (count <= 1) return null
  return h('div', { className: 'bt-island-pager', role: 'group', 'aria-label': label || t('Items') },
    h('button', {
      type: 'button', className: 'bt-island-page-btn', 'aria-label': t('Previous'),
      onClick: () => onStep(-1),
    }, h(ChevronLeftIcon)),
    onSelect
      ? h('span', { className: 'bt-island-page-dots', 'aria-hidden': true },
          Array.from({ length: count }, (_, i) => h('button', {
            key: i, type: 'button', tabIndex: -1,
            className: 'bt-island-page-dot', 'data-active': i === index || undefined,
            onClick: () => onSelect(i),
          })))
      : null,
    h('span', { className: 'bt-island-page-num' }, `${index + 1}/${count}`),
    h('button', {
      type: 'button', className: 'bt-island-page-btn', 'aria-label': t('Next'),
      onClick: () => onStep(1),
    }, h(ChevronRightIcon)))
}

function IslandDismiss({ island, close, priority = ESCAPE_PRIORITY.ISLAND }) {
  const closeRef = useRef(close)
  closeRef.current = close
  useEscape(() => closeRef.current?.('escape'), true, { priority })
  useEffect(() => {
    const onDown = (event) => {
      if (!island.current?.contains(event.target)) closeRef.current?.('pointer')
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [island])
  return null
}

function isKeyboardFocus(target) {
  if (!target || typeof target.matches !== 'function') return true
  try {
    return target.matches(':focus-visible')
  } catch {
    return true
  }
}

const FOCUSABLE_SEL = 'button:not([disabled]):not([tabindex="-1"]):not([hidden]), [href]:not([tabindex="-1"]):not([hidden]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]):not([hidden]), select:not([disabled]):not([tabindex="-1"]):not([hidden]), textarea:not([disabled]):not([tabindex="-1"]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
const TOP_TRIGGER_SEL = '.bt-island-top button:not([disabled]):not([tabindex="-1"]):not([hidden]), .bt-island-top [tabindex]:not([tabindex="-1"]):not([hidden])'

function isTabbableElement(el) {
  if (!el || el.disabled || el.hidden) return false
  if (typeof el.tabIndex === 'number' && el.tabIndex < 0) return false
  if (el.getAttribute?.('tabindex') === '-1') return false
  if (typeof el.closest === 'function' && el.closest('[hidden], [inert]')) return false
  return true
}

function findTopTrigger(root) {
  if (!root) return null
  if (typeof root.querySelectorAll === 'function') {
    const candidates = root.querySelectorAll(TOP_TRIGGER_SEL)
    for (const el of candidates) {
      if (isTabbableElement(el)) return el
    }
    return null
  }
  const el = root.querySelector?.(TOP_TRIGGER_SEL)
  return isTabbableElement(el) ? el : null
}

// The single canonical morphing top surface of DS Bot.
// Accepts the primary `pill` plus an ordered list of active `pods`:
//   { id: string, node: ReactNode, open?: boolean, hoverOnly?: boolean }
export function DynamicIsland({
  pill,
  pods = [],
  compactBadge = null,
  hoverReveal = false,
  expanded = false,
  dismissible = false,
  morphKey = 'closed',
  onClose = null,
  className = '',
  dataAttrs = null,
}) {
  const island = useRef(null)
  const podsRef = useRef(null)
  const leaveTimer = useRef(null)
  const blurTimer = useRef(null)
  const pointerBlurTimer = useRef(null)
  const suppressFocusReveal = useRef(false)
  const pendingFocusRescue = useRef(null)
  const lastTabBackward = useRef(false)
  const skipCompactFocusRestore = useRef(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const focusedRef = useRef(false)
  focusedRef.current = focused
  const parentLive = useContext(IslandLiveContext)
  const ownLive = useIslandLiveRegion()
  const visiblePods = pods.filter(entry => entry && entry.node !== null && entry.node !== undefined)
  const hasPods = visiblePods.length > 0
  const anyOpen = expanded || visiblePods.some(entry => entry.open === true)
  const anyOpenRef = useRef(false)
  anyOpenRef.current = anyOpen
  const revealed = hovered || focused
  const compact = hoverReveal && hasPods && !anyOpen && !revealed
  const compactRef = useRef(false)
  compactRef.current = compact
  const prevCompactRef = useRef(compact)
  const resolvedMorphKey = compact ? `compact:${morphKey}` : morphKey
  useMorph(island, resolvedMorphKey, { width: true, curve: anyOpen ? SPRING_SHAPE : SPRING_SLIDE })

  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    if (blurTimer.current) clearTimeout(blurTimer.current)
    if (pointerBlurTimer.current) clearTimeout(pointerBlurTimer.current)
  }, [])
  useEffect(() => {
    if (!hoverReveal || typeof document === 'undefined') return undefined
    const onKeyDown = (event) => {
      skipCompactFocusRestore.current = false
      if (event?.key === 'Tab') lastTabBackward.current = Boolean(event.shiftKey)
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [hoverReveal])
  useEffect(() => {
    if (!hoverReveal || !hasPods) {
      if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
      if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
      if (pointerBlurTimer.current) { clearTimeout(pointerBlurTimer.current); pointerBlurTimer.current = null }
      pendingFocusRescue.current = null
      setHovered(false)
      setFocused(false)
    }
  }, [hoverReveal, hasPods])

  const restoreFocusFromPods = () => {
    if (typeof document === 'undefined') return
    const active = document.activeElement
    const podsEl = podsRef.current ?? island.current?.querySelector?.('.bt-goal-pod')
    if (active && podsEl?.contains?.(active)) {
      const topTrigger = findTopTrigger(island.current)
      if (typeof topTrigger?.focus === 'function') {
        suppressFocusReveal.current = true
        try {
          topTrigger.focus()
        } finally {
          suppressFocusReveal.current = false
        }
      } else if (typeof active.blur === 'function') {
        // No top pill trigger to receive focus; blur explicitly before podsEl becomes
        // hidden + inert so focus does not remain trapped inside an inert subtree.
        active.blur()
      }
    }
  }

  // Rescue focus when hoverReveal transitions compact false -> true (e.g. a mouse-opened
  // pod closes via Enter/Space after pointer leave) while activeElement is still inside pods.
  // For pointer-dismiss, defer a post-click check so genuine clicks on outside inputs keep
  // focus, while blurring only if an outside target cancelled focus transfer and left focus
  // trapped inside the hidden/inert podsEl.
  useLayoutEffect(() => {
    const wasCompact = prevCompactRef.current
    prevCompactRef.current = compact
    const skipRestore = skipCompactFocusRestore.current
    skipCompactFocusRestore.current = false
    if (hoverReveal && !wasCompact && compact) {
      if (skipRestore) {
        if (pointerBlurTimer.current) clearTimeout(pointerBlurTimer.current)
        pointerBlurTimer.current = setTimeout(() => {
          pointerBlurTimer.current = null
          if (!compactRef.current || typeof document === 'undefined') return
          const active = document.activeElement
          const podsEl = podsRef.current ?? island.current?.querySelector?.('.bt-goal-pod')
          if (active && podsEl?.contains?.(active) && typeof active.blur === 'function') {
            active.blur()
          }
        }, 0)
      } else {
        restoreFocusFromPods()
      }
    }
  }, [hoverReveal, compact])

  // Clear any armed pointer-dismiss suppression or deferred blur check if a render commits
  // while still expanded (e.g. onClose deferred/omitted or island re-opened).
  useLayoutEffect(() => {
    if (!compact) {
      skipCompactFocusRestore.current = false
      if (pointerBlurTimer.current) {
        clearTimeout(pointerBlurTimer.current)
        pointerBlurTimer.current = null
      }
    }
  })

  // Sync podsEl inert via ref-counted overlay-hooks lock with a stable ref object.
  useInert(podsRef, compact)

  // When keyboard focus (Tab / Shift+Tab) lands on compactBadge and expands the island,
  // compactBadge unmounts; synchronously transfer focus into the revealed pods (first
  // control on forward Tab, last control on Shift+Tab, or top pill trigger fallback) so
  // focus never drops to document.body and wedges focused=true.
  useLayoutEffect(() => {
    const rescue = pendingFocusRescue.current
    pendingFocusRescue.current = null
    if (!hoverReveal || !focused || compact || !rescue || typeof document === 'undefined') return
    const root = island.current
    if (!root) return
    const active = document.activeElement
    if (active && root.contains?.(active)) return
    if (root.contains?.(rescue.target)) return
    const podsNode = podsRef.current ?? root.querySelector?.('.bt-goal-pod')
    const rawFocusables = podsNode?.querySelectorAll?.(FOCUSABLE_SEL)
    const podFocusables = rawFocusables ? Array.from(rawFocusables).filter(isTabbableElement) : []
    const target = (podFocusables.length > 0
      ? podFocusables[rescue.backward ? podFocusables.length - 1 : 0]
      : null)
      ?? findTopTrigger(root)
    if (typeof target?.focus === 'function') {
      target.focus()
    } else {
      setFocused(false)
    }
  }, [hoverReveal, focused, compact])

  const onEnter = hoverReveal ? () => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    setHovered(true)
  } : undefined
  const onLeave = hoverReveal ? () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null
      if (!focusedRef.current && !anyOpenRef.current) restoreFocusFromPods()
      setHovered(false)
    }, 180)
  } : undefined
  const onFocus = hoverReveal ? (event) => {
    if (suppressFocusReveal.current) return
    if (!focusedRef.current && !isKeyboardFocus(event?.target)) return
    if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    if (compactRef.current && compactBadge && event?.target && island.current?.contains?.(event.target)) {
      pendingFocusRescue.current = { target: event.target, backward: lastTabBackward.current }
    }
    setFocused(true)
  } : undefined
  const onBlur = hoverReveal ? (event) => {
    const next = event?.relatedTarget
    if (next && island.current?.contains?.(next)) {
      if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
      return
    }
    if (blurTimer.current) clearTimeout(blurTimer.current)
    // Match leaveTimer delay so older WebKit builds where relatedTarget is null
    // during clicks on non-focusable descendants do not collapse prematurely.
    blurTimer.current = setTimeout(() => {
      blurTimer.current = null
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (active && island.current?.contains?.(active)) return
      setFocused(false)
    }, 180)
  } : undefined

  const hasOpenDismiss = (anyOpen || dismissible) && typeof onClose === 'function'
  const dismissHoverReveal = (reason) => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
    if (reason === 'escape') restoreFocusFromPods()
    else if (reason === 'pointer' && (!anyOpenRef.current || hasOpenDismiss)) skipCompactFocusRestore.current = true
    setHovered(false)
    setFocused(false)
  }
  const handleDismiss = (reason) => {
    if (hasOpenDismiss) onClose()
    if (hoverReveal) dismissHoverReveal(reason)
  }
  const canDismiss = hasOpenDismiss || (hoverReveal && hasPods && revealed)
  const dismissPriority = hasOpenDismiss ? ESCAPE_PRIORITY.ISLAND : ESCAPE_PRIORITY.PANEL
  const hasTop = (pill !== null && pill !== undefined) || Boolean(compact && compactBadge)
  const topEl = hasTop ? h('div', { className: 'bt-island-top' }, pill, compact ? compactBadge : null) : null
  // Keep pods mounted while compact (visually hidden & inert) so live IslandPod status
  // updates continue reporting while collapsed and do not replay on every hover/focus reveal.
  const podsEl = !hasPods
    ? null
    : h('div', {
        ref: podsRef,
        className: 'bt-goal-pod',
        hidden: compact || undefined,
        'aria-hidden': compact || undefined,
      },
      visiblePods.map((entry, idx) => h(Fragment, { key: entry.id ?? idx }, entry.node)))
  const contentEl = !parentLive
    ? h(IslandLiveContext.Provider, { value: ownLive.channel }, topEl, podsEl)
    : h(Fragment, null, topEl, podsEl)

  return h('div', {
    ref: island,
    className: className ? `bt-island ${className}` : 'bt-island',
    'data-open': anyOpen || undefined,
    'data-compact': compact || undefined,
    'data-no-pill': hasTop ? undefined : '',
    onMouseEnter: onEnter,
    onMouseLeave: onLeave,
    onFocus,
    onBlur,
    ...dataAttrs,
  },
  canDismiss ? h(IslandDismiss, { island, close: handleDismiss, priority: dismissPriority }) : null,
  contentEl,
  !parentLive ? h(IslandLiveNodes, { polite: ownLive.polite, assertive: ownLive.assertive }) : null)
}

export const ISLAND_CSS = `
:where(.bt-island-pod-bar){position:relative;z-index:1;display:flex;align-items:center;gap:12px;width:100%;min-width:0;min-height:32px;padding:4px 12px 4px 11.5px;border:0;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;line-height:18px;text-align:left;box-sizing:border-box;cursor:pointer}
:where(div.bt-island-pod-bar){cursor:default}
:where(.bt-island-pod-dot){flex:none;width:7px;height:7px;margin:0 4.5px;border-radius:50%;corner-shape:round;background:var(--bt-accent)}
:where(.bt-island-pod-dot[data-tone=idle]){background:var(--bt-ink-3)}
:where(.bt-island-pod-dot[data-tone=star]){background:var(--bt-star)}
:where(.bt-island-pod-dot[data-tone=warn]){background:var(--bt-warn)}
:where(.bt-island-pod-dot[data-tone=danger]){background:var(--bt-danger)}
:where(.bt-island-pod-dot[data-tone=green]){background:var(--bt-green)}
:where(.bt-island-pod-ico){flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--bt-ink-2)}
:where(.bt-island-pod-ico svg){width:15px;height:15px}
:where(.bt-island-pod-bar[aria-expanded=true] .bt-goal-chev svg,.bt-island-pod-main[aria-expanded=true] .bt-goal-chev svg){transform:rotate(180deg)}
:where(.bt-island-pod-bar:has(>.bt-island-pod-main)){padding:0 8px 0 4px;gap:4px}
:where(.bt-island-pod-main){flex:1 1 auto;min-width:0;min-height:32px;display:flex;align-items:center;gap:12px;padding:5px 8px 5px 7.5px;border:0;border-radius:16px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color .14s ease}
:where(.bt-island-pod-main:hover){background:var(--bt-hover)}
:where(.bt-island-pod-main:focus-visible){outline:2px solid var(--bt-accent);outline-offset:-2px}
:where(.bt-island-fit){display:contents}
:where(.bt-island-pod-label){flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:where(.bt-island-pod-meta){flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
:where(.bt-island-pod-count){flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
:where(.bt-island-panel){display:flex;flex-direction:column;border-top:.5px solid var(--bt-line);animation:bt-veil-in .22s ease-out backwards}
:where(.bt-island-slot){--bt-slot-w:100%;display:flex;flex-direction:column;min-width:0;opacity:1;translate:none;transition:opacity .2s ease-out,translate var(--bt-spring-tap)}
:where(.bt-island-slot[data-closing]){position:relative;z-index:0;flex:none;height:0;overflow:visible;pointer-events:none;opacity:0;translate:0 -4px}
:where(.bt-island-slot[data-closing]:not(:last-child)){display:none}
:where(.bt-island-slot[data-closing])>*{position:absolute;left:0;top:0;width:var(--bt-slot-w)}
:where(.bt-island-panel-body){display:flex;flex-direction:column;gap:8px;padding:10px 12px 12px;max-height:min(60vh,520px);overflow:auto}
:where(.bt-island-panel-foot){display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:40px;padding:6px 12px;border-top:.5px solid var(--bt-line);box-sizing:border-box}
:where(.bt-island-pager){display:inline-flex;align-items:center;gap:4px;flex:none}
:where(.bt-island-page-btn){display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
:where(.bt-island-page-btn:hover){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-island-page-btn:active){scale:var(--bt-press-icon)}
:where(.bt-island-page-btn:focus-visible){outline:2px solid var(--bt-accent);outline-offset:1px}
:where(.bt-island-page-dots){display:inline-flex;align-items:center;gap:4px;padding:0 2px}
:where(.bt-island-page-dot){width:6px;height:6px;padding:0;border:0;border-radius:50%;corner-shape:round;background:var(--bt-line-2);cursor:pointer;transition:background-color .12s ease,${spring(SPRING_SHAPE, 'width')}}
:where(.bt-island-page-dot[data-active]){width:14px;border-radius:999px;background:var(--bt-accent)}
:where(.bt-island-page-num){font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;padding:0 2px}
:where(.bt-island-conn-btn){flex:none;margin-left:auto}
:where(.bt-island-panel .bt-q){border-radius:12px}
:where(.bt-island-panel .bt-q-head){flex-wrap:wrap}
:where(.bt-island-panel .bt-q-text){flex-basis:140px}
:where(.bt-todo-island-bar[data-active] .bt-island-pod-ico){color:var(--bt-accent)}
:where(.bt-todo-island-panel .bt-island-panel-body){gap:0;padding:6px 16px 12px 11.5px}
:where(.bt-todo-island-list){list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
:where(.bt-todo-island-item){display:flex;align-items:flex-start;gap:12px;font-size:13px;line-height:18px;color:var(--bt-ink-3)}
:where(.bt-todo-island-item[data-status=in_progress]){color:var(--bt-ink);font-weight:500}
:where(.bt-todo-island-item[data-status=completed]){color:var(--bt-ink-2)}
:where(.bt-todo-island-mark){flex:none;display:inline-grid;place-items:center;width:16px;height:18px;color:var(--bt-ink-3)}
:where(.bt-todo-island-item:not([data-status=completed]) .bt-todo-island-mark)::before{content:"";box-sizing:border-box;width:7px;height:7px;border-radius:50%;corner-shape:round;border:1.5px solid var(--bt-line-2)}
:where(.bt-todo-island-item[data-status=in_progress] .bt-todo-island-mark)::before{border:0;background:var(--bt-accent)}
:where(.bt-todo-island-mark svg){width:14px;height:14px}
:where(.bt-todo-island-text){min-width:0;overflow-wrap:anywhere}
:where(.bt-cgoal-island-bar .bt-island-pod-label){display:flex;align-items:center;gap:8px}
:where(.bt-cgoal-island-bar[data-phase=active] .bt-island-pod-ico){color:var(--bt-accent)}
:where(.bt-cgoal-island-bar[data-phase=blocked] .bt-island-pod-ico){color:var(--bt-danger)}
:where(.bt-cgoal-island-phase){flex:none;color:var(--bt-ink);font-weight:500;white-space:nowrap}
:where(.bt-cgoal-island-bar[data-phase=blocked] .bt-cgoal-island-phase){color:var(--bt-danger)}
:where(.bt-cgoal-island-obj){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:where(.bt-cgoal-island-acts){flex:none;display:inline-flex;align-items:center;gap:2px}
:where(.bt-cgoal-island-btn){width:26px;height:26px;padding:0;border:0;border-radius:8px;display:inline-grid;place-items:center;background:none;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease}
:where(.bt-cgoal-island-btn:hover:not(:disabled)){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-cgoal-island-btn:disabled){opacity:.4;cursor:default}
:where(.bt-cgoal-island-btn:focus-visible){outline:2px solid var(--bt-accent);outline-offset:-2px}
:where(.bt-cgoal-island-btn svg){width:13px;height:13px}
:where(.bt-live-pod-bar[data-phase=listening] .bt-live-wave,:where(.bt-live-pod-bar[data-phase=hearing]) .bt-live-wave,:where(.bt-live-pod-bar[data-phase=speaking]) .bt-live-wave){color:var(--bt-accent)}
:where(.bt-live-pod-bar[data-phase=muted] .bt-live-wave){color:var(--bt-ink-3);opacity:.55}
:where(.bt-live-wave){display:inline-flex;align-items:center;justify-content:center;gap:2px;width:18px;height:14px;color:var(--bt-ink-2)}
:where(.bt-live-wave i){display:block;width:2px;height:12px;border-radius:999px;background:currentColor;transform:scaleY(calc(.26 + var(--bt-level,.12) * var(--live-bar-w,.7)));transition:transform .08s linear}
:where(.bt-live-wave[data-phase=speaking] i){animation:bt-live-speak .85s ease-in-out infinite}
:where(.bt-live-wave[data-phase=speaking] i:nth-child(2)){animation-delay:.12s}
:where(.bt-live-wave[data-phase=speaking] i:nth-child(3)){animation-delay:.24s}
:where(.bt-live-wave[data-phase=speaking] i:nth-child(4)){animation-delay:.16s}
:where(.bt-live-wave[data-phase=speaking] i:nth-child(5)){animation-delay:.08s}
@keyframes bt-live-speak{0%,100%{transform:scaleY(.32)}50%{transform:scaleY(.95)}}
:where(.bt-live-acts){flex:none;display:inline-flex;align-items:center;gap:2px;margin-left:auto}
:where(.bt-live-act){width:28px;height:28px;padding:0;border:0;border-radius:8px;display:inline-grid;place-items:center;background:none;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
:where(.bt-live-act:hover:not(:disabled)){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-live-act:active:not(:disabled)){scale:var(--bt-press-icon)}
:where(.bt-live-act:disabled){opacity:.4;cursor:default}
:where(.bt-live-act:focus-visible){outline:2px solid var(--bt-accent);outline-offset:-2px}
:where(.bt-live-act[data-active]){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-live-act[data-accent]){background:var(--bt-accent-soft);color:var(--bt-accent)}
:where(.bt-live-act-end:hover:not(:disabled)){background:var(--bt-danger-soft);color:var(--bt-danger)}
:where(.bt-live-act svg){width:14px;height:14px}
:where(.bt-live-panel .bt-island-panel-body){gap:8px;padding:10px 14px 12px}
:where(.bt-live-captions){display:flex;flex-direction:column;gap:4px;max-height:112px;overflow-y:auto;scrollbar-width:thin}
:where(.bt-live-caption){font-size:13px;line-height:19px;color:var(--bt-ink);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
:where(.bt-live-caption[data-role=user]){color:var(--bt-ink-2)}
:where(.bt-live-ctx){display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:8px;background:var(--bt-hover);font-size:12px;line-height:16px;color:var(--bt-ink-2);min-width:0}
:where(.bt-live-ctx svg){flex:none;width:13px;height:13px;color:var(--bt-accent)}
:where(.bt-live-ctx-text){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:where(.bt-live-engine){display:flex;align-items:center}
:where(.bt-live-controls){display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.bt-live-panel .bt-seg{border-radius:8px}
.bt-live-panel .bt-seg button{min-height:24px;padding:0 10px;border-radius:6px;font-size:12px;line-height:24px}
.bt-live-panel .bt-seg>.bt-thumb{border-radius:6px}
:where(.bt-live-setup-row){display:flex;align-items:center}
:where(.bt-live-note){font-size:12px;line-height:16px;color:var(--bt-danger)}
@media (prefers-reduced-motion:reduce){:where(.bt-island-panel,.bt-live-wave i){animation:none}:where(.bt-island-slot,.bt-island-page-btn,.bt-island-page-dot,.bt-live-wave i,.bt-live-act){transition:none}}
`
