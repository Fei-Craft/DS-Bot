// Unified independent-page scroll detent engine for Settings multi-tab domains.
// Keeps every sub-page isolated in its own scroll viewport while letting users push
// deliberately past the top/bottom boundary detent to flip to the adjacent sub-page,
// without accidentally triggering on trackpad inertia tails or hijacking inner scrollers.

import { createElement as h, useEffect, useRef, useState } from 'react'
import { ChevronDownIcon, ChevronUpIcon } from './icons.js'
import { t } from './i18n.js'
import { useLinger } from './motion.js'

export const PAGED_SCROLL_DEFAULTS = Object.freeze({
  edgeEpsilon: 2,
  gestureGapMs: 110,
  edgeSettleMs: 100,
  chargeThreshold: 135,
  maxEventCharge: 85,
  minChargeEvents: 2,
  decayIdleMs: 300,
  cooldownMs: 360,
  maxCooldownMs: 780,
  scrollPreventMs: 280,
  readyRatio: 0.78,
  discreteNotchMinGapMs: 45,
  discreteNotchMinDelta: 48,
  discreteUnlockMs: 60,
  surgeMinElapsedMs: 150,
  surgeDeltaIncrease: 14,
  surgeMultiplier: 1.4,
  surgeMinAbsolute: 22,
  reverseCancelFloor: 16,
})

const IDLE_DETENT = Object.freeze({ active: false, dir: 0, progress: 0, ready: false })
const FLOATING_OVERLAY_SELECTOR = '[role="menu"], [role="listbox"], [data-bt-popover], [data-no-paged-scroll], .bt-menu, .bt-sel-menu'
const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay'])

export function normalizeWheelDeltaY(event, pageHeight = 600) {
  const raw = Number(event?.deltaY ?? 0)
  if (!Number.isFinite(raw) || raw === 0) return 0
  if (event?.deltaMode === 1) return raw * 32
  if (event?.deltaMode === 2) return raw * Math.max(240, pageHeight * 0.85)
  return raw
}

export function isHorizontalWheel(event) {
  const dx = Math.abs(Number(event?.deltaX ?? 0))
  const dy = Math.abs(Number(event?.deltaY ?? 0))
  return dx > dy && dx > 0
}

// Inspect ancestors between `target` and `root` (exclusive) to guarantee zero scroll
// hijacking when wheel input originates in a floating menu/listbox or an independently
// scrollable child container that can still move in `dir`.
export function findScrollableInnerContainer(target, root, dir) {
  if (!target || !root || (dir !== 1 && dir !== -1)) return { blocked: false, reason: null }
  let el = target.nodeType === 3 ? target.parentElement : target
  if (typeof root.contains === 'function' && el && !root.contains(el)) {
    return { blocked: true, reason: 'outside' }
  }
  const win = root.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const getStyle = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null
  while (el && el !== root) {
    if (typeof el.matches === 'function' && el.matches(FLOATING_OVERLAY_SELECTOR)) {
      return { blocked: true, reason: 'overlay' }
    }
    const scrollHeight = Number(el.scrollHeight ?? 0)
    const clientHeight = Number(el.clientHeight ?? 0)
    if (clientHeight > 0 && scrollHeight > clientHeight + 1) {
      const tag = String(el.tagName ?? '').toUpperCase()
      const overflowY = getStyle ? getStyle(el)?.overflowY : el.style?.overflowY
      if (tag === 'TEXTAREA' || tag === 'SELECT' || SCROLLABLE_OVERFLOW.has(overflowY)) {
        const scrollTop = Number(el.scrollTop ?? 0)
        const canDown = scrollTop + clientHeight < scrollHeight - 1
        const canUp = scrollTop > 1
        if ((dir > 0 && canDown) || (dir < 0 && canUp)) {
          return { blocked: true, reason: 'inner-scroll' }
        }
      }
    }
    el = el.parentElement
  }
  return { blocked: false, reason: null }
}

// Pure boundary-detent state machine. Deterministic and clock-injected via `now` so
// inertia discrimination, charge accumulation, cancellation, and post-flip cooldown can
// be unit-tested exhaustively without brittle timers.
export function createPagedScrollEngine(overrides = {}) {
  const config = { ...PAGED_SCROLL_DEFAULTS, ...overrides }
  let charge = 0
  let chargeDir = 0
  let chargeEvents = 0
  let lastWheelAt = -Infinity
  let lastScrolledAt = -Infinity
  let lastScrolledDir = 0
  let inertiaLockDir = 0
  let inertiaStartedAt = -Infinity
  let inertiaMinDelta = Infinity
  let inertiaLastDelta = 0
  let inertiaEvents = 0
  let cooldownFlipAt = -Infinity
  let cooldownUntil = -Infinity
  let cooldownDir = 0
  let cooldownLastEventAt = -Infinity

  const clearCharge = () => {
    const had = charge !== 0 || chargeDir !== 0 || chargeEvents !== 0
    charge = 0
    chargeDir = 0
    chargeEvents = 0
    return had
  }

  const clearInertia = () => {
    inertiaLockDir = 0
    inertiaStartedAt = -Infinity
    inertiaMinDelta = Infinity
    inertiaLastDelta = 0
    inertiaEvents = 0
  }

  const clearCooldown = () => {
    cooldownFlipAt = -Infinity
    cooldownUntil = -Infinity
    cooldownDir = 0
    cooldownLastEventAt = -Infinity
  }

  const onScrollMoved = (dir, now) => {
    lastScrolledAt = now
    if (dir === 1 || dir === -1) lastScrolledDir = dir
    const changed = clearCharge()
    return { changed, detent: IDLE_DETENT }
  }

  const onIdleDecay = () => {
    const changed = clearCharge()
    return { changed, detent: IDLE_DETENT }
  }

  // Called when the active sub-page changes (via scroll flip, tab click, or deep link).
  // Preserves active post-flip cooldown so a freshly mounted next page cannot be skipped
  // by the same gesture's inertia tail.
  const onPageChanged = () => {
    const changed = clearCharge()
    clearInertia()
    lastScrolledAt = -Infinity
    lastScrolledDir = 0
    return { changed, detent: IDLE_DETENT }
  }

  const resetAll = () => {
    clearCharge()
    clearInertia()
    clearCooldown()
    lastWheelAt = -Infinity
    lastScrolledAt = -Infinity
    lastScrolledDir = 0
  }

  const onWheel = (input) => {
    const now = Number(input?.now ?? 0)
    const deltaY = Number(input?.deltaY ?? 0)
    const deltaX = Number(input?.deltaX ?? 0)
    const deltaMode = Number(input?.deltaMode ?? 0)
    const atTop = Boolean(input?.atTop)
    const atBottom = Boolean(input?.atBottom)
    const hasPrev = Boolean(input?.hasPrev)
    const hasNext = Boolean(input?.hasNext)
    const innerBlocked = Boolean(input?.innerBlocked)

    if (!Number.isFinite(deltaY) || deltaY === 0 || (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 0)) {
      return { action: 'none', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
    }

    const dir = deltaY > 0 ? 1 : -1
    const absDelta = Math.abs(deltaY)
    const dt = now - lastWheelAt
    lastWheelAt = now

    if (innerBlocked) {
      lastScrolledAt = now
      lastScrolledDir = dir
      clearInertia()
      const cancelled = clearCharge()
      return { action: cancelled ? 'cancel' : 'none', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
    }

    // Cooldown lock after flipping a page: blocks rapid multi-page skipping and absorbs
    // the immediate post-flip inertia tail so the new page opens cleanly at scrollTop = 0.
    if (cooldownFlipAt > -Infinity) {
      const sinceFlip = now - cooldownFlipAt
      const sinceLast = now - cooldownLastEventAt
      const sameGestureTail = sinceLast < config.gestureGapMs && sinceFlip < config.maxCooldownMs
      if (now < cooldownUntil || (sameGestureTail && dir === cooldownDir)) {
        cooldownLastEventAt = now
        const preventScroll = dir === cooldownDir && sinceFlip < config.scrollPreventMs && sinceLast < config.gestureGapMs
        const cancelled = clearCharge()
        return { action: cancelled ? 'cancel' : 'absorb', dir: 0, progress: 0, preventDefault: preventScroll, detent: IDLE_DETENT }
      }
      clearCooldown()
    }

    const hasTarget = dir > 0 ? hasNext : hasPrev
    const atBoundary = dir > 0 ? atBottom : atTop

    if (!atBoundary) {
      lastScrolledAt = now
      lastScrolledDir = dir
      if (inertiaLockDir !== 0 && inertiaLockDir !== dir) clearInertia()
      const cancelled = clearCharge()
      return { action: cancelled ? 'cancel' : 'none', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
    }

    if (!hasTarget) {
      const cancelled = clearCharge()
      return { action: cancelled ? 'cancel' : 'none', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
    }

    // Reversing direction while charging cancels cleanly without immediately flashing
    // the opposite edge pill on short pages.
    if (chargeDir !== 0 && chargeDir !== dir) {
      const priorCharge = charge
      clearCharge()
      if (priorCharge >= config.reverseCancelFloor) {
        return { action: 'cancel', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
      }
    }

    // Inertia discrimination: latch and absorb momentum-like input at the boundary until
    // the gesture genuinely pauses or the user delivers an unmistakably intentional push.
    // The latch arms when (a) the container just scrolled into this edge — the classic
    // trackpad flick whose tail keeps arriving — or (b) input lands on a boundary without
    // any recent gesture context, which is how a flick behaves on a page too short to
    // scroll: with no scroll events there is nothing to prove intent, so the first touch
    // is absorbed and only a paused-and-restarted push may charge. Without (b) a hard
    // flick on a short page charges immediately and chain-flips several pages in one
    // gesture, exactly what the detent exists to prevent.
    if (inertiaLockDir === dir) {
      if (dt >= config.gestureGapMs) {
        clearInertia()
      } else {
        const elapsedInLock = now - inertiaStartedAt
        const isDiscreteNotch = deltaMode !== 0
          || (dt >= config.discreteNotchMinGapMs
            && absDelta >= config.discreteNotchMinDelta
            && absDelta >= inertiaLastDelta * 0.9)
        const isDeliberateSurge = elapsedInLock >= config.surgeMinElapsedMs
          && absDelta >= inertiaMinDelta + config.surgeDeltaIncrease
          && absDelta >= inertiaLastDelta * config.surgeMultiplier
          && absDelta >= config.surgeMinAbsolute

        if ((isDiscreteNotch && inertiaEvents >= 1 && elapsedInLock >= config.discreteUnlockMs) || isDeliberateSurge) {
          clearInertia()
        } else {
          inertiaEvents += 1
          inertiaMinDelta = Math.min(inertiaMinDelta, absDelta)
          inertiaLastDelta = absDelta
          return { action: 'absorb', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
        }
      }
    } else if (
      chargeDir !== dir
      && (
        (lastScrolledDir === dir && (now - lastScrolledAt) < config.edgeSettleMs)
        || dt >= config.gestureGapMs
      )
    ) {
      inertiaLockDir = dir
      inertiaStartedAt = now
      inertiaMinDelta = absDelta
      inertiaLastDelta = absDelta
      inertiaEvents = 1
      return { action: 'absorb', dir: 0, progress: 0, preventDefault: false, detent: IDLE_DETENT }
    }

    // Intentional push at boundary: charge the detent.
    if (chargeDir !== dir || dt >= config.decayIdleMs) {
      charge = 0
      chargeDir = dir
      chargeEvents = 0
    }

    const contribution = Math.min(absDelta, config.maxEventCharge)
    charge = Math.min(config.chargeThreshold, charge + contribution)
    chargeEvents += 1

    if (charge >= config.chargeThreshold && chargeEvents >= config.minChargeEvents) {
      clearCharge()
      clearInertia()
      cooldownFlipAt = now
      cooldownUntil = now + config.cooldownMs
      cooldownDir = dir
      cooldownLastEventAt = now
      return { action: 'flip', dir, progress: 1, preventDefault: true, detent: IDLE_DETENT }
    }

    const rawProgress = Math.min(1, charge / config.chargeThreshold)
    const progress = chargeEvents < config.minChargeEvents ? Math.min(rawProgress, 0.85) : rawProgress
    const detent = { active: true, dir, progress, ready: progress >= config.readyRatio }
    return { action: 'charge', dir, progress, preventDefault: true, detent }
  }

  return {
    config,
    onWheel,
    onScrollMoved,
    onIdleDecay,
    onPageChanged,
    resetAll,
  }
}

export function useSettingsPagedScroll({ scrollRef, pages, currentKey, scrollKey, enabled = true, onStep }) {
  const engineRef = useRef(null)
  if (!engineRef.current) engineRef.current = createPagedScrollEngine()

  const latestRef = useRef({ pages, currentKey, enabled, onStep })
  latestRef.current = { pages, currentKey, enabled, onStep }

  const decayTimerRef = useRef(0)
  const [detent, setDetent] = useState(null)

  const clearDecay = () => {
    clearTimeout(decayTimerRef.current)
    decayTimerRef.current = 0
  }

  useEffect(() => {
    clearDecay()
    engineRef.current.onPageChanged()
    setDetent(null)
  }, [currentKey])

  useEffect(() => {
    if (!enabled) {
      clearDecay()
      engineRef.current.resetAll()
      setDetent(null)
    }
  }, [enabled])

  useEffect(() => () => {
    clearDecay()
    engineRef.current?.resetAll()
  }, [])

  useEffect(() => {
    const box = scrollRef?.current
    if (!enabled || !box || typeof box.addEventListener !== 'function') return undefined

    let prevScrollTop = Number(box.scrollTop ?? 0)
    const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())

    const onScroll = () => {
      const nextTop = Number(box.scrollTop ?? 0)
      const delta = nextTop - prevScrollTop
      prevScrollTop = nextTop
      if (Math.abs(delta) <= 0.5) return
      const res = engineRef.current.onScrollMoved(delta > 0 ? 1 : -1, nowMs())
      if (res.changed) {
        clearDecay()
        setDetent(null)
      }
    }

    const onWheel = (event) => {
      const { pages: list, currentKey: activeKey, enabled: isEnabled, onStep: step } = latestRef.current
      if (!isEnabled || !Array.isArray(list) || list.length < 2) return
      if (event.ctrlKey || event.metaKey || isHorizontalWheel(event)) return

      const deltaY = normalizeWheelDeltaY(event, box.clientHeight || 600)
      if (deltaY === 0) return

      const currentIndex = list.findIndex(([key]) => key === activeKey)
      if (currentIndex < 0) return

      const dir = deltaY > 0 ? 1 : -1
      const inner = findScrollableInnerContainer(event.target, box, dir)
      const maxScroll = Math.max(0, Number(box.scrollHeight ?? 0) - Number(box.clientHeight ?? 0))
      const scrollTop = Number(box.scrollTop ?? 0)
      const eps = engineRef.current.config.edgeEpsilon
      const atTop = scrollTop <= eps
      const atBottom = scrollTop >= maxScroll - eps

      const outcome = engineRef.current.onWheel({
        now: nowMs(),
        deltaY,
        deltaX: Number(event.deltaX ?? 0),
        deltaMode: Number(event.deltaMode ?? 0),
        atTop,
        atBottom,
        hasPrev: currentIndex > 0,
        hasNext: currentIndex < list.length - 1,
        innerBlocked: inner.blocked,
      })

      if (outcome.preventDefault && event.cancelable) event.preventDefault()

      if (outcome.action === 'flip') {
        clearDecay()
        setDetent(null)
        step?.(outcome.dir)
        return
      }

      if (outcome.action === 'charge') {
        const targetEntry = list[currentIndex + outcome.dir]
        if (!targetEntry) return
        clearDecay()
        setDetent({
          dir: outcome.dir,
          edge: outcome.dir > 0 ? 'bottom' : 'top',
          targetKey: targetEntry[0],
          targetLabel: targetEntry[1],
          progress: outcome.progress,
          ready: outcome.detent.ready,
        })
        decayTimerRef.current = setTimeout(() => {
          decayTimerRef.current = 0
          const decayed = engineRef.current.onIdleDecay()
          if (decayed.changed) setDetent(null)
        }, engineRef.current.config.decayIdleMs)
        return
      }

      if (outcome.action === 'cancel') {
        clearDecay()
        setDetent(null)
      }
    }

    box.addEventListener('scroll', onScroll, { passive: true })
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      box.removeEventListener('scroll', onScroll)
      box.removeEventListener('wheel', onWheel)
    }
  }, [scrollRef, currentKey, scrollKey, enabled])

  return { detent }
}

export function PagedScrollDetent({ detent }) {
  const [shown, leaving] = useLinger(detent, 130)
  if (!shown) return null
  const dirLabel = shown.dir > 0 ? t('Next page') : t('Previous page')
  const progress = leaving ? 0 : Math.max(0, Math.min(1, shown.progress ?? 0))
  return h('div', {
    className: 'bt-paged-detent',
    'data-edge': shown.edge,
    'data-dir': shown.dir > 0 ? 'next' : 'prev',
    'data-ready': !leaving && shown.ready ? '' : undefined,
    'data-leaving': leaving ? '' : undefined,
    'data-target-page': shown.targetKey,
    style: { '--bt-detent-p': progress.toFixed(3) },
    'aria-hidden': true,
  },
  h('div', { className: 'bt-paged-detent-row' },
    h('span', { className: 'bt-paged-detent-ico' }, shown.dir > 0 ? h(ChevronDownIcon) : h(ChevronUpIcon)),
    h('span', { className: 'bt-paged-detent-dir' }, dirLabel),
    h('span', { className: 'bt-paged-detent-sep' }, '·'),
    h('span', { className: 'bt-paged-detent-target' }, t(shown.targetLabel))),
  h('div', { className: 'bt-paged-detent-track' },
    h('span', { className: 'bt-paged-detent-fill' })))
}

export function PagedScrollRail({ pages, currentKey, detent, groupLabel = '', onSelect }) {
  if (!Array.isArray(pages) || pages.length < 2) return null
  const currentIndex = pages.findIndex(([key]) => key === currentKey)
  const targetKey = detent?.targetKey ?? null
  const progress = detent ? Math.max(0, Math.min(1, detent.progress ?? 0)) : 0
  const ready = Boolean(detent?.ready)
  const dir = detent?.dir ?? 0

  const items = []
  pages.forEach(([key, label], index) => {
    const active = key === currentKey
    const isTarget = targetKey === key
    const text = t(label)
    items.push(h('button', {
      key: `seg-${key}`,
      type: 'button',
      className: 'bt-paged-rail-item',
      'data-page': key,
      'data-active': active ? '' : undefined,
      'data-detent-target': isTarget ? (dir > 0 ? 'next' : 'prev') : undefined,
      'data-detent-ready': isTarget && ready ? '' : undefined,
      'aria-label': text,
      'aria-current': active ? 'step' : undefined,
      onClick: () => onSelect?.(key),
    },
    h('span', { className: 'bt-paged-rail-bar', 'aria-hidden': true }),
    h('span', { className: 'bt-paged-rail-tip', 'aria-hidden': true }, text)))

    if (index < pages.length - 1) {
      const gapCharging = (dir > 0 && index === currentIndex) || (dir < 0 && index === currentIndex - 1)
      items.push(h('span', {
        key: `gap-${key}`,
        className: 'bt-paged-rail-gap',
        'data-charging': gapCharging ? (dir > 0 ? 'next' : 'prev') : undefined,
        'data-ready': gapCharging && ready ? '' : undefined,
        'aria-hidden': true,
      },
      h('span', { className: 'bt-paged-rail-gap-fill' })))
    }
  })

  return h('nav', {
    className: 'bt-paged-rail',
    'aria-label': groupLabel || t('Settings pages'),
    'data-charging': detent ? (dir > 0 ? 'next' : 'prev') : undefined,
    'data-ready': ready ? '' : undefined,
    style: detent ? { '--bt-detent-p': progress.toFixed(3) } : undefined,
  }, items)
}

export function PagedScrollStage({
  scrollRef,
  pages,
  currentKey,
  scrollKey,
  enabled = true,
  groupLabel = '',
  onStep,
  onSelect,
  onDetentChange,
  children,
}) {
  const { detent } = useSettingsPagedScroll({ scrollRef, pages, currentKey, scrollKey, enabled, onStep })
  const onDetentChangeRef = useRef(onDetentChange)
  onDetentChangeRef.current = onDetentChange

  useEffect(() => {
    onDetentChangeRef.current?.(detent)
  }, [detent])

  useEffect(() => () => {
    onDetentChangeRef.current?.(null)
  }, [])

  const hasRail = Array.isArray(pages) && pages.length > 1
  const progress = detent ? Math.max(0, Math.min(1, detent.progress ?? 0)) : 0
  return h('div', {
    className: 'bt-settings-stage',
    'data-paged-scroll': '',
    'data-has-rail': hasRail ? '' : undefined,
    'data-detent-dir': detent ? (detent.dir > 0 ? 'next' : 'prev') : undefined,
    'data-detent-ready': detent?.ready ? '' : undefined,
    style: detent ? { '--bt-detent-p': progress.toFixed(3) } : undefined,
  },
  children,
  hasRail ? h(PagedScrollRail, { pages, currentKey, detent, groupLabel, onSelect }) : null,
  h(PagedScrollDetent, { detent }))
}
