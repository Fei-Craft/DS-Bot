// Interactive feature carousel for the in-app release-notes dialog.
// Renders clean, native --bt-* feature cards wired to allowlisted real preference
// controls or settings deep-links (zero fake mini-UI previews; visual key art can
// be layered cleanly on top later).
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { safeHttpsUrl } from '../shared/release-notes.js'
import { t } from './i18n.js'
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring } from './motion.js'
import { installCompiledStyles } from './style-install.js'
import { Segmented, Switch } from './ui/controls.js'

// Allowlisted preference actions that declarative release-notes.json cards may bind to.
// Unknown keys fail closed (rendering the card copy without mutating host state).
export const FEATURE_ACTION_REGISTRY = Object.freeze({
  settingsLayout: {
    kind: 'choice',
    read: ctx => (ctx?.prefs?.settingsExpanded === true ? 'legacy' : 'intent'),
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (value, actions) => actions.setPrefs({ settingsExpanded: value === 'legacy' }),
  },
  updateChannel: {
    kind: 'choice',
    read: ctx => (ctx?.updateChannel === 'alpha' ? 'alpha' : 'stable'),
    source: ctx => ctx?.updateChannel,
    isAvailable: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    canWrite: (ctx, actions) => (
      (ctx?.updateChannel === 'stable' || ctx?.updateChannel === 'alpha')
      && typeof actions?.setOwnAppUpdateChannel === 'function'
    ),
    write: (value, actions) => actions.setOwnAppUpdateChannel(value === 'alpha' ? 'alpha' : 'stable'),
    clearOnSettle: true,
    isWriteAccepted: (result, expected) => result === undefined || (typeof result === 'object' && result !== null && result.channel === expected),
    fallbackPreviewValue: 'alpha',
    fallbackLink: true,
  },
  enterToSend: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.enterToSend !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ enterToSend: Boolean(on) }),
  },
  memoryAutoRecall: {
    kind: 'toggle',
    read: ctx => ctx?.prefs?.memoryAutoRecall !== false,
    source: ctx => ctx?.prefs,
    isAvailable: () => true,
    canWrite: (_ctx, actions) => typeof actions?.setPrefs === 'function',
    write: (on, actions) => actions.setPrefs({ memoryAutoRecall: Boolean(on) }),
  },
})

// Ref-counted lazy style installation so desktop cold start pays zero bytes when
// the release-notes dialog is closed, and both desktop and plugin host stay styled.
let styleMountCount = 0
let disposeStyles = null

function useReleaseNotesCardsStyles() {
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    if (styleMountCount === 0) {
      disposeStyles = installCompiledStyles(RELEASE_NOTES_CARDS_CSS, 'release-notes-cards')
    }
    styleMountCount += 1
    return () => {
      styleMountCount = Math.max(0, styleMountCount - 1)
      if (styleMountCount === 0 && disposeStyles) {
        disposeStyles()
        disposeStyles = null
      }
    }
  }, [])
}

function resolveActionBinding(action) {
  if (!action || action.type === 'navigate') return null
  if (!Object.prototype.hasOwnProperty.call(FEATURE_ACTION_REGISTRY, action.key)) return null
  const binding = FEATURE_ACTION_REGISTRY[action.key]
  if (!binding || binding.kind !== action.type) return null
  return binding
}

function FeatureCardSlide({ card, changelogHref, active, leaving, prefs, updateChannel, readOnly, actions, onClose }) {
  const action = card.action ?? null
  const binding = resolveActionBinding(action)
  const ctx = { prefs, updateChannel }
  const bindingAvailable = binding
    ? (typeof binding.isAvailable === 'function' ? binding.isAvailable(ctx, actions) : true)
    : false
  const authSource = binding?.source ? binding.source(ctx) : prefs

  const liveValue = (() => {
    if (!action) return undefined
    if (binding && bindingAvailable) return binding.read(ctx)
    if (binding && !bindingAvailable && binding.fallbackPreviewValue !== undefined) return binding.fallbackPreviewValue
    if (action.type === 'choice') return action.defaultValue ?? action.options[0]?.value
    if (action.type === 'toggle') return action.defaultValue ?? false
    return undefined
  })()

  // Optimistic local state keeps controls responsive while persistence runs,
  // and relinquishes control once authoritative state settles or updates.
  const [pending, setPending] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Clear local override once authoritative state matches or updates after the write settles.
  useEffect(() => {
    if (pending === null) return
    if (!bindingAvailable || pending.value === liveValue || (pending.settled && authSource !== pending.sourceAtCommit)) {
      setPending(null)
    }
  }, [pending, bindingAvailable, liveValue, authSource])

  const displayValue = pending !== null ? pending.value : liveValue
  const canPersist = !readOnly
    && Boolean(binding)
    && bindingAvailable
    && (typeof binding.canWrite === 'function' ? binding.canWrite(ctx, actions) : typeof actions?.setPrefs === 'function')
  const canNavigate = !readOnly && action?.type === 'navigate' && typeof actions?.openSettings === 'function'
  const safeFallbackHref = safeHttpsUrl(changelogHref)
  const showFallbackLink = Boolean(binding && !bindingAvailable && binding.fallbackLink === true && safeFallbackHref)
  const showChoiceControl = action?.type === 'choice' && Boolean(binding) && bindingAvailable
  const showToggleControl = action?.type === 'toggle' && Boolean(binding) && bindingAvailable

  const commitValue = (nextValue) => {
    if (leaving || !active || saving || !canPersist || nextValue === displayValue) return
    const previousPending = pending
    const commitToken = { value: nextValue, settled: false, sourceAtCommit: authSource }
    setError('')
    setPending(commitToken)
    setSaving(true)
    void Promise.resolve()
      .then(() => binding.write(nextValue, actions))
      .then((result) => {
        if (!mountedRef.current) return
        if (typeof binding.isWriteAccepted === 'function' && !binding.isWriteAccepted(result, nextValue)) {
          setPending(previousPending)
          setSaving(false)
          setError(t('Could not save. Try again.'))
          return
        }
        setSaving(false)
        setPending((cur) => {
          if (cur !== commitToken) return cur
          return binding.clearOnSettle ? null : { ...cur, settled: true }
        })
      })
      .catch(() => {
        if (!mountedRef.current) return
        setPending(previousPending)
        setSaving(false)
        setError(t('Could not save. Try again.'))
      })
  }

  const handleNavigate = () => {
    if (leaving || !active || !canNavigate || action?.type !== 'navigate') return
    onClose?.()
    actions.openSettings(action.page, action.targetId)
  }

  const statusText = (() => {
    if (!action || !binding || !bindingAvailable) return ''
    if (action.type === 'choice') {
      const matched = action.options.find(opt => opt.value === displayValue)
      return matched?.statusLabel ?? ''
    }
    if (action.type === 'toggle') {
      return displayValue ? (action.onLabel ?? '') : (action.offLabel ?? '')
    }
    return ''
  })()

  const tabIndex = active ? undefined : -1

  return h('article', {
    className: 'bt-rn-slide',
    'data-card-id': card.id,
    'data-value': displayValue !== undefined ? String(displayValue) : undefined,
    'data-active': active ? 'true' : 'false',
    'aria-hidden': active ? undefined : true,
  },
  h('div', { className: 'bt-rn-card-panel' },
    h('div', { className: 'bt-rn-card-top' },
      h('div', { className: 'bt-rn-card-copy' },
        h('h3', { className: 'bt-rn-card-title' }, card.title),
        card.summary ? h('p', { className: 'bt-rn-card-summary' }, card.summary) : null),
      statusText ? h('span', { className: 'bt-rn-card-status' }, statusText) : null,
      action?.type === 'navigate'
        ? h('button', {
            type: 'button',
            tabIndex,
            className: 'bt-soft bt-soft-sm bt-rn-card-cta',
            disabled: !canNavigate,
            onClick: handleNavigate,
          }, h('span', null, action.label), h(ArrowUpRightIcon))
        : null,
      showFallbackLink
        ? h('a', {
            tabIndex,
            className: 'bt-soft bt-soft-sm bt-rn-card-cta bt-rn-card-cta-link',
            href: safeFallbackHref,
            target: '_blank',
            rel: 'noopener noreferrer',
            onClick: (event) => { if (leaving || !active) event.preventDefault() },
          }, h('span', null, t('View releases')), h(ArrowUpRightIcon))
        : null),
    showChoiceControl
      ? h(Segmented, {
          label: card.title,
          value: displayValue,
          className: 'bt-rn-card-seg',
        }, action.options.map(option => h('button', {
          key: option.value,
          type: 'button',
          tabIndex,
          'aria-pressed': displayValue === option.value,
          disabled: !canPersist || saving,
          onClick: () => commitValue(option.value),
        }, option.label)))
      : null,
    showToggleControl
      ? h('div', { className: 'bt-rn-card-toggle' },
          h('span', { className: 'bt-rn-card-toggle-label' },
            displayValue ? (action.onLabel || t('Enabled')) : (action.offLabel || t('Disabled'))),
          h(Switch, {
            label: card.title,
            on: Boolean(displayValue),
            disabled: !active || !canPersist || saving,
            onChange: next => commitValue(Boolean(next)),
          }))
      : null,
    error ? h('p', { className: 'bt-rn-card-error', role: 'alert' }, error) : null))
}

export function ReleaseNotesCardCarousel({
  cards = [],
  changelogHref = null,
  leaving = false,
  prefs = null,
  updateChannel = null,
  readOnly = false,
  actions = null,
  onClose = null,
}) {
  useReleaseNotesCardsStyles()
  const count = cards.length
  const [index, setIndex] = useState(0)
  const safeIndex = count === 0 ? 0 : Math.min(index, count - 1)
  const carouselRef = useRef(null)
  const dragRef = useRef(null)

  useEffect(() => {
    setIndex(0)
  }, [count, cards[0]?.id])

  // If keyboard or pointer navigation hides the slide that currently holds focus,
  // move focus into the newly active slide (or the carousel container) so Tab order stays intact.
  useEffect(() => {
    const root = carouselRef.current
    if (!root || typeof document === 'undefined') return
    const activeEl = document.activeElement
    if (!activeEl || !root.contains(activeEl)) return
    const hiddenSlide = activeEl.closest?.('.bt-rn-slide[data-active="false"]')
    if (!hiddenSlide) return
    const activeSlide = root.querySelector('.bt-rn-slide[data-active="true"]')
    const nextFocusable = activeSlide?.querySelector('button:not(:disabled),a[href]')
    if (nextFocusable && typeof nextFocusable.focus === 'function') {
      nextFocusable.focus({ preventScroll: true })
    } else if (typeof root.focus === 'function') {
      root.focus({ preventScroll: true })
    }
  }, [safeIndex])

  if (count === 0) return null

  const hasMultiple = count > 1
  const canPrev = safeIndex > 0
  const canNext = safeIndex < count - 1

  const step = (delta) => {
    if (leaving) return
    setIndex(current => Math.max(0, Math.min(count - 1, current + delta)))
  }

  const handleKeyDown = (event) => {
    if (leaving || !hasMultiple) return
    const tag = event.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    if (event.key === 'ArrowLeft' && canPrev) {
      event.preventDefault()
      step(-1)
    } else if (event.key === 'ArrowRight' && canNext) {
      event.preventDefault()
      step(1)
    }
  }

  const handlePointerDown = (event) => {
    if (leaving || !hasMultiple) return
    if (event.button !== undefined && event.button !== 0) return
    if (event.target?.closest?.('button,a,input,select,textarea')) return
    dragRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
    if (event.pointerId !== undefined) {
      try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* synthetic/unsupported */ }
    }
  }

  const clearDrag = (event) => {
    const start = dragRef.current
    dragRef.current = null
    if (start?.pointerId !== undefined) {
      try { event?.currentTarget?.releasePointerCapture?.(start.pointerId) } catch { /* already released */ }
    }
    return start
  }

  const handlePointerUp = (event) => {
    const start = dragRef.current
    if (!start) return
    if (start.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== start.pointerId) return
    clearDrag(event)
    if (leaving || !hasMultiple) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy) * 1.2) return
    if (dx < 0 && canNext) step(1)
    else if (dx > 0 && canPrev) step(-1)
  }

  return h('div', {
    ref: carouselRef,
    tabIndex: -1,
    className: 'bt-rn-carousel-wrap',
    role: 'region',
    'aria-roledescription': hasMultiple ? 'carousel' : undefined,
    'aria-label': t('Feature highlights'),
    onKeyDown: handleKeyDown,
  },
  h('div', {
    className: 'bt-rn-carousel',
    onPointerDown: handlePointerDown,
    onPointerUp: handlePointerUp,
    onPointerCancel: clearDrag,
    onLostPointerCapture: () => { dragRef.current = null },
  },
  h('div', {
    className: 'bt-rn-track',
    style: { transform: `translate3d(-${safeIndex * 100}%, 0, 0)` },
  }, cards.map((card, idx) => h(FeatureCardSlide, {
    key: card.id,
    card,
    changelogHref,
    active: idx === safeIndex,
    leaving,
    prefs,
    updateChannel,
    readOnly,
    actions,
    onClose,
  })))),
  hasMultiple
    ? h('div', { className: 'bt-rn-controls' },
        h('button', {
          type: 'button',
          className: 'bt-rn-nav bt-rn-nav-prev',
          'aria-label': t('Previous feature'),
          disabled: !canPrev,
          onClick: () => step(-1),
        }, h(ChevronLeftIcon)),
        h('div', { className: 'bt-rn-dots', role: 'group', 'aria-label': t('Feature highlights') },
          cards.map((card, idx) => h('button', {
            key: card.id,
            type: 'button',
            className: 'bt-rn-dot-btn',
            'aria-label': t('Slide {current} of {total}', { current: idx + 1, total: count }),
            'aria-current': idx === safeIndex ? 'true' : undefined,
            onClick: () => { if (!leaving) setIndex(idx) },
          }, h('span', { className: 'bt-rn-dot-pill', 'aria-hidden': true })))),
        h('button', {
          type: 'button',
          className: 'bt-rn-nav bt-rn-nav-next',
          'aria-label': t('Next feature'),
          disabled: !canNext,
          onClick: () => step(1),
        }, h(ChevronRightIcon)))
    : null)
}

export const RELEASE_NOTES_CARDS_CSS = `
.bt-rn-dialog-rich{width:min(504px,100%);max-height:min(680px,calc(100vh - 48px))}
.bt-rn-carousel-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-rn-carousel{position:relative;border-radius:12px;border:1px solid var(--bt-line);background:var(--bt-sidebar);overflow:hidden;touch-action:pan-y}
.bt-rn-track{display:flex;width:100%;will-change:transform;transition:${spring(SPRING_SLIDE, 'transform')}}
.bt-rn-slide{flex:0 0 100%;width:100%;min-width:0;display:flex;flex-direction:column;justify-content:center}
.bt-rn-card-panel{flex:1;padding:15px 16px;display:flex;flex-direction:column;justify-content:space-between;gap:12px}
.bt-rn-card-top{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;min-width:0}
.bt-rn-card-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bt-rn-card-title{margin:0;font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.bt-rn-card-summary{margin:0;font-size:12.5px;line-height:18px;color:var(--bt-ink-2)}
.bt-rn-card-status{flex:none;font-size:11px;line-height:16px;font-weight:500;padding:2px 8px;border-radius:999px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);white-space:nowrap}
.bt-rn-card-seg{width:100%}
.bt-rn-card-seg button{flex:1 1 0;min-width:0;min-height:30px;line-height:30px;font-size:12.5px}
.bt-rn-card-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;border-radius:8px;background:var(--bt-surface);border:1px solid var(--bt-line)}
.bt-rn-card-toggle-label{font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-rn-card-cta{flex:none;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;text-decoration:none}
.bt-rn-card-cta svg{width:13px;height:13px;flex:none}
.bt-rn-card-error{margin:0;font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-rn-controls{display:flex;align-items:center;justify-content:center;gap:6px}
.bt-rn-nav{width:26px;height:26px;padding:0;border-radius:999px;border:1px solid var(--bt-line);background:var(--bt-surface);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .15s ease,color .15s ease,opacity .15s ease,${spring(SPRING_TAP, 'scale')}}
.bt-rn-nav:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-rn-nav:active:not(:disabled){scale:.93}
.bt-rn-nav:disabled{opacity:.35;cursor:default}
.bt-rn-nav:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-rn-nav svg{width:14px;height:14px}
.bt-rn-dots{display:flex;align-items:center;justify-content:center;gap:2px}
.bt-rn-dot-btn{appearance:none;border:0;background:transparent;padding:0;width:22px;height:20px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;border-radius:999px}
.bt-rn-dot-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-rn-dot-pill{display:block;width:6px;height:6px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 20%,transparent);transition:background-color .18s ease,${spring(SPRING_SHAPE, 'width')}}
.bt-rn-dot-btn:hover .bt-rn-dot-pill{background:color-mix(in srgb,var(--bt-ink) 38%,transparent)}
.bt-rn-dot-btn[aria-current=true] .bt-rn-dot-pill{width:20px;background:var(--bt-accent)}
body[data-bt-effects=off] .bt-rn-track,body[data-bt-effects=off] .bt-rn-nav,body[data-bt-effects=off] .bt-rn-dot-pill{transition:none}
@media (prefers-reduced-motion:reduce){
  .bt-rn-track,.bt-rn-nav,.bt-rn-dot-pill{transition:none}
}
`
