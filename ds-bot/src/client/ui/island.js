// Canonical top Dynamic Island carrier (`DynamicIsland`, `IslandNotice`, `IslandPod`,
// `IslandPanel`, `IslandPager`).
//
// Every top-of-conversation notification, status pod, approval deck, background-task
// deck, goal bar, pending-learning review, or connection alert mounts inside this single
// morphing glass surface rather than inventing ad-hoc top banners or popups.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from '../icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, reducedEffects, reducedMotion, spring, useMorph } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { t } from '../i18n.js'

// Transient horizontal stretch notice inside the main capsule (e.g. "Memory updated").
// When `onClick` is provided, renders as an independent focusable button chip beside
// the primary conversation button instead of hijacking its click target.
export function IslandNotice({
  shown,
  icon = null,
  label,
  onClick = null,
  ariaLabel = null,
  className = '',
  onFocus = null,
  onBlur = null,
  onMouseEnter = null,
  onMouseLeave = null,
}) {
  const inner = useRef(null)
  const [width, setWidth] = useState(0)
  const interactive = typeof onClick === 'function'
  useLayoutEffect(() => {
    if (!interactive && shown) setWidth(inner.current?.scrollWidth ?? 0)
  }, [interactive, label, shown])
  if (interactive) {
    if (!shown) return null
    return h(Fragment, null,
      h('span', { className: 'bt-pill-mem-sep', 'aria-hidden': true }),
      h('button', {
        type: 'button',
        className: className ? `bt-pill-mem-btn ${className}` : 'bt-pill-mem-btn',
        'aria-label': ariaLabel || label,
        title: ariaLabel || label,
        onClick,
        onFocus: onFocus || undefined,
        onBlur: onBlur || undefined,
        onMouseEnter: onMouseEnter || undefined,
        onMouseLeave: onMouseLeave || undefined,
      },
      icon ? h('span', { className: 'bt-pill-mem-ico', 'aria-hidden': true }, icon) : null,
      h('span', { className: 'bt-pill-mem-lbl' }, label)))
  }
  return h('span', {
    className: className ? `bt-pill-mem ${className}` : 'bt-pill-mem',
    'aria-hidden': true,
    style: { '--bt-mem-w': `${width}px` },
  },
  h('span', { className: 'bt-pill-mem-in', ref: inner },
    icon ? h('span', { className: 'bt-pill-mem-ico' }, icon) : null,
    label))
}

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
  const panelSlot = useIslandExit(open, panel)
  return h(Fragment, null, bar, panelSlot)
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

function IslandDismiss({ island, close }) {
  const closeRef = useRef(close)
  closeRef.current = close
  useEscape(() => closeRef.current?.('escape'), true, { priority: ESCAPE_PRIORITY.ISLAND })
  useEffect(() => {
    const onDown = (event) => {
      if (!island.current?.contains(event.target)) closeRef.current?.('outside')
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [island])
  return null
}

// The single canonical morphing top surface of DS Bot.
// Accepts the primary `pill`, optional `topActions` (e.g. independent MemoryNotice button),
// plus an ordered list of active `pods`:
//   { id: string, node: ReactNode, open?: boolean, hoverOnly?: boolean }
// When `maxVisiblePods > 0`, caps visible collapsed pod rows strictly to the first
// `maxVisiblePods` pods in priority order and reveals remaining pods in-place without
// unmounting or reparenting them when the `+N more` chip is toggled (or when an
// overflow pod is open).
export function DynamicIsland({
  pill,
  topActions = null,
  pods = [],
  maxVisiblePods = 0,
  compactBadge = null,
  hoverReveal = false,
  expanded = false,
  dismissible = false,
  morphKey = 'closed',
  resetKey = null,
  onClose = null,
  className = '',
  dataAttrs = null,
}) {
  const island = useRef(null)
  const moreBtnRef = useRef(null)
  const focusTrackRef = useRef(null)
  const outsideDismissRef = useRef(false)
  const prevHasOverflowRef = useRef(false)
  const prevResetKeyRef = useRef(resetKey)
  const leaveTimer = useRef(null)
  const [hoveredState, setHoveredState] = useState(null)
  const [overflowState, setOverflowState] = useState(null)
  const hovered = hoveredState?.key === resetKey && hoveredState.open === true
  const overflowOpen = overflowState?.key === resetKey && overflowState.open === true
  const setHovered = (open) => setHoveredState(open ? { key: resetKey, open: true } : null)
  const setOverflowOpen = (open) => setOverflowState(open ? { key: resetKey, open: true } : null)
  const visiblePods = pods.filter(entry => entry && entry.node !== null && entry.node !== undefined)
  const cap = Number.isInteger(maxVisiblePods) && maxVisiblePods > 0 ? maxVisiblePods : visiblePods.length
  const primaryPods = visiblePods.slice(0, cap)
  const overflowPods = visiblePods.slice(cap)
  const hasPods = primaryPods.length > 0
  const hasOverflow = overflowPods.length > 0
  const primaryOpen = primaryPods.some(entry => entry.open === true)
  const overflowPodOpen = overflowPods.some(entry => entry.open === true)
  const showOverflowPanel = hasOverflow && !primaryOpen && (overflowOpen || overflowPodOpen)
  const anyOpen = expanded || primaryOpen || showOverflowPanel
  const compact = hoverReveal && hasPods && !anyOpen && !hovered && !hasOverflow
  const hasTopActions = topActions !== null && topActions !== undefined && topActions !== false
  const resolvedMorphKey = compact
    ? `compact:${morphKey}:ta:${hasTopActions ? 1 : 0}`
    : `${morphKey}:ta:${hasTopActions ? 1 : 0}:ho:${hasOverflow ? 1 : 0}:ov:${showOverflowPanel ? overflowPods.length : 0}`
  const hiddenPodKey = showOverflowPanel
    ? ''
    : overflowPods.map((entry, idx) => String(entry.id ?? (cap + idx))).join('\0')
  useMorph(island, resolvedMorphKey, { width: true, curve: anyOpen ? SPRING_SHAPE : SPRING_SLIDE })

  useEffect(() => () => { if (leaveTimer.current) clearTimeout(leaveTimer.current) }, [])
  useEffect(() => {
    if ((!hoverReveal || !hasPods) && hovered) setHoveredState(null)
  }, [hoverReveal, hasPods, hovered])
  useEffect(() => {
    if (!hasOverflow && overflowOpen) setOverflowState(null)
  }, [hasOverflow, overflowOpen])
  useEffect(() => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    if (overflowState !== null && overflowState.key !== resetKey) setOverflowState(null)
    if (hoveredState !== null && hoveredState.key !== resetKey) setHoveredState(null)
  }, [overflowState, hoveredState, resetKey])
  const prevPrimaryOpen = useRef(primaryOpen)
  useEffect(() => {
    const wasOpen = prevPrimaryOpen.current
    prevPrimaryOpen.current = primaryOpen
    if (!wasOpen && primaryOpen && overflowOpen) setOverflowState(null)
  }, [primaryOpen, overflowOpen])
  // Restore keyboard focus when a focused pod is pushed into hidden overflow by a
  // higher-priority pod or when a focused `+N more` chip unmounts as overflow clears.
  useLayoutEffect(() => {
    const wasOutsideDismiss = outsideDismissRef.current
    outsideDismissRef.current = false
    const sessionChanged = prevResetKeyRef.current !== resetKey
    prevResetKeyRef.current = resetKey
    const hadOverflow = prevHasOverflowRef.current
    prevHasOverflowRef.current = hasOverflow
    const root = island.current
    const tracked = focusTrackRef.current
    if (!root || !tracked || wasOutsideDismiss || sessionChanged || typeof document === 'undefined') {
      if (sessionChanged) focusTrackRef.current = null
      return
    }
    const active = document.activeElement
    const focusDropped = !active || active === document.body
    const findFallbackTarget = () => root.querySelector?.('.bt-pill')
      ?? root.querySelector?.('.bt-island-pod-item:not([hidden]) button, .bt-island-pod-item:not([hidden]) [tabindex]:not([tabindex="-1"])')
    if (tracked.kind === 'pod') {
      const podNode = tracked.node
      const becameHidden = Boolean(podNode?.hidden)
      const activeInsideHidden = Boolean(active && podNode && podNode.contains?.(active) && podNode.hidden)
      if (becameHidden && (focusDropped || activeInsideHidden)) {
        focusTrackRef.current = null
        const fallback = moreBtnRef.current ?? findFallbackTarget()
        fallback?.focus?.()
      }
      return
    }
    if (tracked.kind === 'more' && hadOverflow && !hasOverflow && focusDropped) {
      focusTrackRef.current = null
      findFallbackTarget()?.focus?.()
    }
  }, [hasOverflow, hiddenPodKey, resetKey])

  const onEnter = hoverReveal ? () => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    setHovered(true)
  } : undefined
  const onLeave = hoverReveal ? () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = setTimeout(() => { leaveTimer.current = null; setHovered(false) }, 180)
  } : undefined
  const onFocusCapture = (event) => {
    outsideDismissRef.current = false
    const target = event.target
    if (target === moreBtnRef.current) {
      focusTrackRef.current = { kind: 'more' }
      return
    }
    const podItem = typeof target?.closest === 'function' ? target.closest('.bt-island-pod-item') : null
    focusTrackRef.current = podItem ? { kind: 'pod', node: podItem } : null
  }
  const onBlurCapture = (event) => {
    const next = event.relatedTarget
    if (next && island.current?.contains?.(next)) return
    const target = event.target
    if (target === moreBtnRef.current && !moreBtnRef.current?.isConnected) return
    const podItem = typeof target?.closest === 'function' ? target.closest('.bt-island-pod-item') : null
    if (podItem && (podItem.hidden || !podItem.isConnected)) return
    focusTrackRef.current = null
  }

  const restoreOverflowFocus = () => {
    const root = island.current
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!root || !active || active === moreBtnRef.current) return
    const inOverflowPod = typeof active.closest === 'function'
      ? Boolean(active.closest('.bt-island-pod-item[data-overflow]'))
      : false
    if (inOverflowPod && root.contains(active)) {
      moreBtnRef.current?.focus?.()
    }
  }
  const handleClose = (reason) => {
    if (reason === 'outside' && showOverflowPanel) outsideDismissRef.current = true
    if (reason === 'escape' && showOverflowPanel) restoreOverflowFocus()
    setOverflowOpen(false)
    onClose?.()
  }
  const toggleOverflow = () => {
    outsideDismissRef.current = false
    if (showOverflowPanel) {
      restoreOverflowFocus()
      setOverflowOpen(false)
      if (overflowPodOpen) onClose?.()
      return
    }
    if (expanded || primaryOpen || overflowPodOpen) onClose?.()
    setOverflowOpen(true)
  }

  const overflowChip = hasOverflow
    ? h('button', {
      ref: moreBtnRef,
      type: 'button',
      className: 'bt-island-chip bt-island-more',
      'aria-expanded': showOverflowPanel,
      'aria-label': t('Show {count} more items', { count: overflowPods.length }),
      'data-active': showOverflowPanel || undefined,
      onClick: toggleOverflow,
    }, t('+{count} more', { count: overflowPods.length }))
    : null

  const canDismiss = (anyOpen || dismissible) && (typeof onClose === 'function' || showOverflowPanel)
  const hasTop = (pill !== null && pill !== undefined) || hasTopActions || Boolean(compact && compactBadge) || hasOverflow
  // Publish pod-level live announcements from the persistent island shell using one
  // keyed live region per pod so updating one pod does not re-read unrelated pods.
  const announcedPods = visiblePods.filter(
    entry => typeof entry.announcement === 'string' && entry.announcement.length > 0,
  )

  return h('div', {
    ref: island,
    className: className ? `bt-island ${className}` : 'bt-island',
    'data-open': anyOpen || undefined,
    'data-compact': compact || undefined,
    'data-no-pill': hasTop ? undefined : '',
    onMouseEnter: onEnter,
    onMouseLeave: onLeave,
    onFocusCapture,
    onBlurCapture,
    ...dataAttrs,
  },
  canDismiss ? h(IslandDismiss, { island, close: handleClose }) : null,
  announcedPods.map((entry, idx) => {
    const assertive = entry.live === 'assertive'
    return h('span', {
      key: `sr:${entry.id ?? idx}`,
      className: 'bt-sr',
      'data-pod-id': entry.id,
      role: assertive ? 'alert' : 'status',
      'aria-live': assertive ? 'assertive' : 'polite',
      'aria-atomic': 'true',
    }, entry.announcement)
  }),
  hasTop ? h('div', { className: 'bt-island-top' }, pill, topActions, compact ? compactBadge : null, overflowChip) : null,
  compact || !hasPods
    ? null
    : h('div', {
      className: 'bt-goal-pod',
      'data-overflow-open': showOverflowPanel || undefined,
      role: showOverflowPanel ? 'region' : undefined,
      'aria-label': showOverflowPanel ? t('More status items') : undefined,
    },
    (() => {
      const lastVisibleIdx = showOverflowPanel ? visiblePods.length - 1 : Math.min(cap, visiblePods.length) - 1
      return visiblePods.map((entry, idx) => {
        const isOverflow = idx >= cap
        const isHidden = isOverflow && !showOverflowPanel
        return h('div', {
          key: entry.id ?? idx,
          className: 'bt-island-pod-item',
          'data-pod-id': entry.id,
          'data-overflow': isOverflow ? '' : undefined,
          'data-last-visible': idx === lastVisibleIdx ? '' : undefined,
          hidden: isHidden || undefined,
          'aria-hidden': isHidden || undefined,
        }, entry.node)
      })
    })()))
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
:where(.bt-island-slot){--bt-slot-w:100%;display:flex;flex-direction:column;min-width:0;opacity:1;translate:none;transition:opacity .2s ease-out,translate .2s ease-out}
:where(.bt-island-slot[data-closing]){position:relative;z-index:0;flex:none;height:0;overflow:visible;pointer-events:none;opacity:0;translate:0 -4px}
:where(.bt-island-slot[data-closing]:not(:last-child)){display:none}
:where(.bt-island-pod-item:has(~ .bt-island-pod-item:not([hidden]))>.bt-island-slot[data-closing]){display:none}
:where(.bt-island-slot[data-closing])>*{position:absolute;left:0;top:0;width:var(--bt-slot-w)}
:where(.bt-island-panel-body){display:flex;flex-direction:column;gap:8px;padding:10px 12px 12px;max-height:min(60vh,520px);overflow:auto}
:where(.bt-island-pod-item){display:flex;flex-direction:column;min-width:0}
:where(.bt-island-pod-item[hidden]){display:none}
:where(.bt-island-pod-item:not([hidden])~.bt-island-pod-item:not([hidden]))::before{content:"";flex:none;height:.5px;margin:0 12px;background:var(--bt-line)}
:where(.bt-goal-pod[data-overflow-open]){max-height:min(60vh,520px);overflow-y:auto;overflow-x:hidden}
:where(.bt-island-more){margin-left:auto}
:where(.bt-island-more[data-active]){background:color-mix(in srgb,var(--bt-accent) 22%,transparent)}
:where(.bt-island-more:focus-visible){outline:2px solid var(--bt-accent);outline-offset:1px}
:where(.bt-island-panel-foot){display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:40px;padding:6px 12px;border-top:.5px solid var(--bt-line);box-sizing:border-box}
:where(.bt-island-pager){display:inline-flex;align-items:center;gap:4px;flex:none}
:where(.bt-island-page-btn){display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
:where(.bt-island-page-btn:hover){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-island-page-btn:active){scale:.92}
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
:where(.bt-live-act:active:not(:disabled)){scale:.92}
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
