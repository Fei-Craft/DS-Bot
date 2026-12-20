// Canonical top Dynamic Island carrier (`DynamicIsland`, `IslandNotice`, `IslandPod`,
// `IslandPanel`, `IslandPager`).
//
// Every top-of-conversation notification, status pod, approval deck, background-task
// deck, goal bar, pending-learning review, or connection alert mounts inside this single
// morphing glass surface rather than inventing ad-hoc top banners or popups.
import { createContext, createElement as h, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from '../icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, reducedEffects, reducedMotion, spring, useMorph } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { t } from '../i18n.js'

// Transient horizontal stretch notice inside the main capsule (e.g. "Memory updated").
// Measures its real scrollWidth so the capsule's SPRING_STRETCH runs between true widths.
export function IslandNotice({ shown, icon = null, label, live = 'polite', className = '' }) {
  const inner = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (shown) setWidth(inner.current?.scrollWidth ?? 0)
  }, [label, shown])
  const liveRole = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined
  return h(Fragment, null,
    h('span', {
      className: className ? `bt-pill-mem ${className}` : 'bt-pill-mem',
      'aria-hidden': liveRole || !shown ? true : undefined,
      style: { '--bt-mem-w': `${width}px` },
    },
    h('span', { className: 'bt-pill-mem-in', ref: inner },
      icon ? h('span', { className: 'bt-pill-mem-ico', 'aria-hidden': true }, icon) : null,
      label)),
    liveRole
      ? h('span', {
        className: 'bt-sr',
        role: liveRole,
        'aria-live': live,
        'aria-atomic': 'true',
      }, shown ? label : '')
      : null)
}

const IslandLiveContext = /* @__PURE__ */ createContext(null)
const ISLAND_LIVE_POLITE_THROTTLE_MS = 1000

function pickLiveEntry(entries, politeness) {
  let best = null
  for (const entry of entries.values()) {
    if (entry.politeness !== politeness || !entry.text) continue
    if (!best || entry.priority > best.priority || (entry.priority === best.priority && entry.seq > best.seq)) {
      best = entry
    }
  }
  return best
}

export function useIslandLiveRegion() {
  const entriesRef = useRef(new Map())
  const seqRef = useRef(0)
  const politeMetaRef = useRef({ lastAt: 0, timer: null })
  const [liveState, setLiveState] = useState({ polite: '', assertive: '' })
  useEffect(() => () => {
    if (politeMetaRef.current.timer) {
      clearTimeout(politeMetaRef.current.timer)
      politeMetaRef.current.timer = null
    }
  }, [])
  const channel = useMemo(() => {
    const commit = (politeness) => {
      const nextText = pickLiveEntry(entriesRef.current, politeness)?.text ?? ''
      setLiveState(cur => (cur[politeness] === nextText ? cur : { ...cur, [politeness]: nextText }))
      return nextText
    }
    const schedulePolite = () => {
      const meta = politeMetaRef.current
      const best = pickLiveEntry(entriesRef.current, 'polite')
      if (!best) {
        if (meta.timer) { clearTimeout(meta.timer); meta.timer = null }
        meta.lastAt = 0
        setLiveState(cur => (cur.polite === '' ? cur : { ...cur, polite: '' }))
        return
      }
      const now = Date.now()
      const elapsed = now - meta.lastAt
      if (meta.lastAt === 0 || elapsed >= ISLAND_LIVE_POLITE_THROTTLE_MS) {
        if (meta.timer) { clearTimeout(meta.timer); meta.timer = null }
        meta.lastAt = now
        commit('polite')
        return
      }
      if (!meta.timer) {
        meta.timer = setTimeout(() => {
          meta.timer = null
          const next = commit('polite')
          meta.lastAt = next ? Date.now() : 0
        }, ISLAND_LIVE_POLITE_THROTTLE_MS - elapsed)
      }
    }
    return {
      report(token, politeness, text, priority = 0) {
        if (politeness !== 'polite' && politeness !== 'assertive') {
          this.clear(token)
          return
        }
        const prev = entriesRef.current.get(token)
        if (prev && prev.politeness === politeness && prev.text === text && prev.priority === priority) return
        entriesRef.current.set(token, { politeness, text, priority, seq: ++seqRef.current })
        if (prev && prev.politeness !== politeness) {
          if (prev.politeness === 'polite') schedulePolite()
          else commit('assertive')
        }
        if (politeness === 'assertive') {
          commit('assertive')
        } else {
          schedulePolite()
        }
      },
      clear(token) {
        const prev = entriesRef.current.get(token)
        if (!prev) return
        entriesRef.current.delete(token)
        if (prev.politeness === 'assertive') {
          commit('assertive')
          return
        }
        const remaining = pickLiveEntry(entriesRef.current, 'polite')
        if (!remaining) {
          if (politeMetaRef.current.timer) {
            clearTimeout(politeMetaRef.current.timer)
            politeMetaRef.current.timer = null
          }
          politeMetaRef.current.lastAt = 0
          setLiveState(cur => (cur.polite === '' ? cur : { ...cur, polite: '' }))
          return
        }
        setLiveState(cur => (cur.polite === prev.text ? { ...cur, polite: remaining.text } : cur))
      },
    }
  }, [])
  return { channel, polite: liveState.polite, assertive: liveState.assertive }
}

export function IslandLiveNodes({ polite, assertive }) {
  return h(Fragment, null,
    h('span', {
      className: 'bt-sr',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      'data-bt-island-live': 'polite',
    }, polite),
    h('span', {
      className: 'bt-sr',
      role: 'alert',
      'aria-live': 'assertive',
      'aria-atomic': 'true',
      'data-bt-island-live': 'assertive',
    }, assertive))
}

export function IslandLiveScope({ channel, children }) {
  return h(IslandLiveContext.Provider, { value: channel }, children)
}

// Persistent pre-mounted live region host for DynamicIsland pods so screen readers
// reliably announce the initial message when a conditional pod mounts for the first time.
export function IslandLiveProvider({ children }) {
  const ownLive = useIslandLiveRegion()
  return h(IslandLiveContext.Provider, { value: ownLive.channel },
    children,
    h(IslandLiveNodes, { polite: ownLive.polite, assertive: ownLive.assertive }))
}

const ISLAND_EXIT_MS = 230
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
      }, ISLAND_EXIT_MS)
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
  const content = [
    dotTone ? h('span', { key: 'dot', className: 'bt-island-pod-dot', 'data-tone': dotTone, 'aria-hidden': true }) : null,
    icon ? h('span', { key: 'ico', className: 'bt-island-pod-ico', 'aria-hidden': true }, icon) : null,
    h('span', { key: 'lbl', className: 'bt-island-pod-label' }, label),
    meta ? h('span', { key: 'meta', className: 'bt-island-pod-meta' }, meta) : null,
    count !== null && count !== undefined ? h('span', { key: 'cnt', className: 'bt-island-pod-count' }, count) : null,
    faces,
    action,
    expandable && interactive ? h('span', { key: 'chev', className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon)) : null,
  ]
  const bar = interactive
    ? h('button', {
        type: 'button',
        className: barClasses,
        'aria-expanded': expandable ? open : undefined,
        onClick,
        ...barAttrs,
      }, ...content)
    : h('div', { className: barClasses, ...barAttrs }, ...content)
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
    if (!liveRole) {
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
export function IslandPanel({ label, className = '', footer = null, children }) {
  return h('div', {
    className: className ? `bt-island-panel ${className}` : 'bt-island-panel',
    role: 'region',
    'aria-label': label,
  },
  h('div', { className: 'bt-island-panel-body' }, children),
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
  const suppressFocusReveal = useRef(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const focusedRef = useRef(false)
  focusedRef.current = focused
  const parentLive = useContext(IslandLiveContext)
  const ownLive = useIslandLiveRegion()
  const visiblePods = pods.filter(entry => entry && entry.node !== null && entry.node !== undefined)
  const hasPods = visiblePods.length > 0
  const anyOpen = expanded || visiblePods.some(entry => entry.open === true)
  const revealed = hovered || focused
  const compact = hoverReveal && hasPods && !anyOpen && !revealed
  const resolvedMorphKey = compact ? `compact:${morphKey}` : morphKey
  useMorph(island, resolvedMorphKey, { width: true, curve: anyOpen ? SPRING_SHAPE : SPRING_SLIDE })

  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    if (blurTimer.current) clearTimeout(blurTimer.current)
  }, [])
  useEffect(() => {
    if (!hoverReveal || !hasPods) {
      setHovered(false)
      setFocused(false)
    }
  }, [hoverReveal, hasPods])

  const onEnter = hoverReveal ? () => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    setHovered(true)
  } : undefined
  const onLeave = hoverReveal ? () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current)
    leaveTimer.current = setTimeout(() => { leaveTimer.current = null; setHovered(false) }, 180)
  } : undefined
  const onFocus = hoverReveal ? (event) => {
    if (suppressFocusReveal.current) return
    if (!focusedRef.current && !isKeyboardFocus(event?.target)) return
    if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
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

  const dismissHoverReveal = (reason) => {
    if (leaveTimer.current) { clearTimeout(leaveTimer.current); leaveTimer.current = null }
    if (blurTimer.current) { clearTimeout(blurTimer.current); blurTimer.current = null }
    if (reason === 'escape' && typeof document !== 'undefined') {
      const active = document.activeElement
      const podsEl = podsRef.current ?? island.current?.querySelector?.('.bt-goal-pod')
      if (active && podsEl?.contains?.(active)) {
        const topTrigger = island.current?.querySelector?.('.bt-island-top button:not([disabled]), .bt-island-top [tabindex]:not([tabindex="-1"])')
        if (typeof topTrigger?.focus === 'function') {
          suppressFocusReveal.current = true
          try {
            topTrigger.focus()
          } finally {
            suppressFocusReveal.current = false
          }
        }
      }
    }
    setHovered(false)
    setFocused(false)
  }
  const handleDismiss = (reason) => {
    if ((anyOpen || dismissible) && typeof onClose === 'function') onClose()
    if (hoverReveal) dismissHoverReveal(reason)
  }
  const canDismiss = ((anyOpen || dismissible) && typeof onClose === 'function')
    || (hoverReveal && hasPods && revealed)
  const hasTop = (pill !== null && pill !== undefined) || Boolean(compact && compactBadge)
  const podsEl = compact || !hasPods
    ? null
    : h('div', { ref: podsRef, className: 'bt-goal-pod' },
        visiblePods.map((entry, idx) => h(Fragment, { key: entry.id ?? idx },
          idx > 0 ? h('span', { className: 'bt-island-sep', 'aria-hidden': true }) : null,
          entry.node)))
  const wrappedPods = !parentLive
    ? h(IslandLiveContext.Provider, { value: ownLive.channel }, podsEl)
    : podsEl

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
  canDismiss ? h(IslandDismiss, { island, close: handleDismiss }) : null,
  hasTop ? h('div', { className: 'bt-island-top' }, pill, compact ? compactBadge : null) : null,
  wrappedPods,
  !parentLive ? h(IslandLiveNodes, { polite: ownLive.polite, assertive: ownLive.assertive }) : null)
}

export const ISLAND_CSS = `
:where(.bt-island-pod-bar){position:relative;z-index:1;display:flex;align-items:center;gap:8px;width:100%;min-width:0;min-height:36px;padding:6px 12px 6px 14px;border:0;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;text-align:left;box-sizing:border-box;cursor:pointer;transition:background-color .12s ease}
:where(div.bt-island-pod-bar){cursor:default}
:where(button.bt-island-pod-bar:hover){background:color-mix(in srgb,var(--bt-ink) 5%,transparent)}
:where(button.bt-island-pod-bar:focus-visible){outline:2px solid var(--bt-accent);outline-offset:-2px;border-radius:12px}
:where(.bt-island-pod-dot){flex:none;width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-accent)}
:where(.bt-island-pod-dot[data-tone=star]){background:var(--bt-star)}
:where(.bt-island-pod-dot[data-tone=warn]){background:var(--bt-warn)}
:where(.bt-island-pod-dot[data-tone=danger]){background:var(--bt-danger)}
:where(.bt-island-pod-dot[data-tone=green]){background:var(--bt-green)}
:where(.bt-island-pod-ico){flex:none;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;color:var(--bt-ink-2)}
:where(.bt-island-pod-ico svg){width:15px;height:15px}
:where(.bt-island-pod-bar[aria-expanded=true] .bt-goal-chev svg){transform:rotate(180deg)}
:where(.bt-island-pod-label){flex:1 1 auto;min-width:0;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:where(.bt-island-pod-meta){flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
:where(.bt-island-pod-count){flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums}
:where(.bt-island-panel){display:flex;flex-direction:column;border-top:.5px solid var(--bt-line);animation:bt-veil-in .22s ease-out backwards}
:where(.bt-island-slot){--bt-slot-w:100%;display:flex;flex-direction:column;min-width:0;opacity:1;translate:none;transition:opacity .2s ease-out,translate .2s ease-out}
:where(.bt-island-slot[data-closing]){position:relative;z-index:0;flex:none;height:0;overflow:visible;pointer-events:none;opacity:0;translate:0 -4px}
:where(.bt-island-slot[data-closing]:not(:last-child)){display:none}
:where(.bt-island-slot[data-closing])>*{position:absolute;left:0;top:0;width:var(--bt-slot-w)}
:where(.bt-island-panel-body){display:flex;flex-direction:column;gap:8px;padding:10px 12px 12px;max-height:min(60vh,520px);overflow:auto}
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
:where(.bt-todo-island-panel .bt-island-panel-body){gap:0;padding:10px 14px 12px}
:where(.bt-todo-island-list){list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
:where(.bt-todo-island-item){display:flex;align-items:flex-start;gap:8px;font-size:13px;line-height:19px;color:var(--bt-ink)}
:where(.bt-todo-island-item[data-status=in_progress] .bt-todo-island-text){font-weight:500}
:where(.bt-todo-island-item[data-status=completed]){color:var(--bt-ink-3);text-decoration:line-through}
:where(.bt-todo-island-mark){flex:none;width:15px;height:15px;margin-top:2px;border-radius:50%;corner-shape:round;border:1.5px solid var(--bt-line-2);display:inline-grid;place-items:center;box-sizing:border-box}
:where(.bt-todo-island-item[data-status=in_progress] .bt-todo-island-mark){border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 16%,transparent)}
:where(.bt-todo-island-item[data-status=in_progress] .bt-todo-island-mark)::after{content:"";width:5px;height:5px;border-radius:50%;corner-shape:round;background:var(--bt-accent)}
:where(.bt-todo-island-item[data-status=completed] .bt-todo-island-mark){border-color:var(--bt-green);background:var(--bt-green);color:var(--bt-knob,var(--bt-main))}
:where(.bt-todo-island-mark svg){width:10px;height:10px}
:where(.bt-todo-island-text){min-width:0;overflow-wrap:anywhere}
:where(.bt-cgoal-island-bar .bt-island-pod-label){display:flex;align-items:center;gap:8px}
:where(.bt-cgoal-island-bar[data-phase=active] .bt-island-pod-ico){color:var(--bt-accent)}
:where(.bt-cgoal-island-bar[data-phase=blocked] .bt-island-pod-ico){color:var(--bt-danger)}
:where(.bt-cgoal-island-phase){flex:none;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 12%,transparent);color:var(--bt-accent);font-size:11px;line-height:16px;font-weight:600;white-space:nowrap}
:where(.bt-cgoal-island-bar[data-phase=paused] .bt-cgoal-island-phase){background:var(--bt-hover);color:var(--bt-ink-2)}
:where(.bt-cgoal-island-bar[data-phase=blocked] .bt-cgoal-island-phase){background:var(--bt-danger-soft);color:var(--bt-danger)}
:where(.bt-cgoal-island-obj){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:where(.bt-cgoal-island-acts){flex:none;display:inline-flex;align-items:center;gap:2px}
:where(.bt-cgoal-island-btn){width:26px;height:26px;padding:0;border:0;border-radius:8px;display:inline-grid;place-items:center;background:none;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease}
:where(.bt-cgoal-island-btn:hover:not(:disabled)){background:var(--bt-hover);color:var(--bt-ink)}
:where(.bt-cgoal-island-btn:disabled){opacity:.4;cursor:default}
:where(.bt-cgoal-island-btn:focus-visible){outline:2px solid var(--bt-accent);outline-offset:-2px}
:where(.bt-cgoal-island-btn svg){width:13px;height:13px}
@media (prefers-reduced-motion:reduce){:where(.bt-island-panel){animation:none}:where(.bt-island-slot,.bt-island-page-btn,.bt-island-page-dot){transition:none}}
`
