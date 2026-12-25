// Interactive feature-highlight carousel for the in-app release-notes dialog.
// Each card pairs a theme-responsive live mini-preview backdrop (100% --bt-* tokens,
// zero external assets, zero eager bundle cost) with an allowlisted real preference
// control or settings deep-link.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { safeHttpsUrl } from '../shared/release-notes.js'
import { t } from './i18n.js'
import { ArrowUpIcon, ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon, SearchIcon } from './icons.js'
import { SPRING_SHAPE, SPRING_SLIDE, SPRING_TAP, spring } from './motion.js'
import { installCompiledStyles } from './style-install.js'
import { Segmented, Switch } from './ui/controls.js'

// Allowlisted preference actions that declarative release-notes.json cards may bind to.
// Unknown keys fail closed (rendering the visual preview without mutating host state).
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

function MiniAppSkeleton() {
  return h('div', { className: 'bt-rn-mini-app', 'aria-hidden': true },
    h('div', { className: 'bt-rn-mini-app-side' },
      h('span', { className: 'bt-rn-skel bt-rn-skel-w70' }),
      h('span', { className: 'bt-rn-skel bt-rn-skel-w55' }),
      h('span', { className: 'bt-rn-skel bt-rn-skel-w64' })),
    h('div', { className: 'bt-rn-mini-app-main' },
      h('span', { className: 'bt-rn-skel-bubble' }),
      h('span', { className: 'bt-rn-skel-bubble bt-rn-skel-bubble-me' }),
      h('span', { className: 'bt-rn-skel-bubble bt-rn-skel-bubble-short' })))
}

function SettingsLayoutPreview({ value }) {
  const mode = value === 'legacy' ? 'legacy' : 'intent'
  return h('div', { className: 'bt-rn-preview bt-rn-preview-settings', 'data-mode': mode, 'aria-hidden': true },
    h(MiniAppSkeleton),
    h('div', { className: 'bt-rn-mini-surface' },
      h('div', { className: 'bt-rn-mini-intent' },
        h('div', { className: 'bt-rn-mini-intent-bar' },
          h('span', { className: 'bt-rn-mini-intent-ico' }, h(SearchIcon)),
          h('span', { className: 'bt-rn-mini-intent-text' },
            t('Switch to dark mode and enable Code Mode'),
            h('span', { className: 'bt-rn-mini-caret' })),
          h('span', { className: 'bt-rn-mini-send' }, h(ArrowUpIcon))),
        h('div', { className: 'bt-rn-mini-chips' },
          h('span', { className: 'bt-rn-mini-chip bt-rn-mini-chip-on' }, t('Direct apply')),
          h('span', { className: 'bt-rn-mini-chip' }, t('Appearance')),
          h('span', { className: 'bt-rn-mini-chip' }, t('Models')),
          h('span', { className: 'bt-rn-mini-chip' }, t('Extensions')))),
      h('div', { className: 'bt-rn-mini-legacy' },
        h('div', { className: 'bt-rn-mini-legacy-nav' },
          h('span', { className: 'bt-rn-mini-nav-row bt-rn-mini-nav-on' }, h('span', { className: 'bt-rn-mini-dot' }), t('General')),
          h('span', { className: 'bt-rn-mini-nav-row' }, h('span', { className: 'bt-rn-mini-dot' }), t('Appearance')),
          h('span', { className: 'bt-rn-mini-nav-row' }, h('span', { className: 'bt-rn-mini-dot' }), t('Models')),
          h('span', { className: 'bt-rn-mini-nav-row' }, h('span', { className: 'bt-rn-mini-dot' }), t('Extensions')),
          h('span', { className: 'bt-rn-mini-nav-row' }, h('span', { className: 'bt-rn-mini-dot' }), t('About'))),
        h('div', { className: 'bt-rn-mini-legacy-body' },
          h('span', { className: 'bt-rn-mini-sec-title' }, t('General')),
          h('div', { className: 'bt-rn-mini-row' },
            h('span', { className: 'bt-rn-mini-row-label' }, t('Always open full settings')),
            h('span', { className: 'bt-rn-mini-sw bt-rn-mini-sw-on' })),
          h('div', { className: 'bt-rn-mini-row' },
            h('span', { className: 'bt-rn-mini-row-label' }, t('Automatic updates')),
            h('span', { className: 'bt-rn-mini-sw bt-rn-mini-sw-on' })),
          h('div', { className: 'bt-rn-mini-row' },
            h('span', { className: 'bt-rn-mini-row-label' }, t('Enter sends message')),
            h('span', { className: 'bt-rn-mini-sw' }))))))
}

function ExtensionsHubPreview() {
  const tiles = [
    { tone: 'accent', active: true },
    { tone: 'green', active: true },
    { tone: 'star', active: false },
    { tone: 'muted', active: false },
  ]
  return h('div', { className: 'bt-rn-preview bt-rn-preview-ext', 'aria-hidden': true },
    h('div', { className: 'bt-rn-mini-ext' },
      h('div', { className: 'bt-rn-mini-ext-head' },
        h('div', { className: 'bt-rn-mini-ext-search' },
          h(SearchIcon),
          h('span', { className: 'bt-rn-skel bt-rn-skel-w55' }),
          h('span', { className: 'bt-rn-mini-kbd' }, '⌘K')),
        h('div', { className: 'bt-rn-mini-ext-tabs' },
          h('span', { className: 'bt-rn-mini-chip bt-rn-mini-chip-on' }, t('Plugins')),
          h('span', { className: 'bt-rn-mini-chip' }, t('Connectors')))),
      h('div', { className: 'bt-rn-mini-ext-grid' },
        tiles.map((tile, idx) => h('div', { key: idx, className: 'bt-rn-mini-ext-tile' },
          h('span', { className: `bt-rn-mini-ext-badge bt-rn-tone-${tile.tone}` }),
          h('div', { className: 'bt-rn-mini-ext-lines' },
            h('span', { className: 'bt-rn-skel bt-rn-skel-w70' }),
            h('span', { className: 'bt-rn-skel bt-rn-skel-w55' })),
          h('span', { className: tile.active ? 'bt-rn-mini-ext-state bt-rn-mini-ext-state-on' : 'bt-rn-mini-ext-state' }))))))
}

function CodeModePreview() {
  return h('div', { className: 'bt-rn-preview bt-rn-preview-code', 'aria-hidden': true },
    h('div', { className: 'bt-rn-mini-code-wrap' },
      h('div', { className: 'bt-rn-mini-code-pane' },
        h('div', { className: 'bt-rn-mini-code-bar' },
          h('span', { className: 'bt-rn-mini-ext-state bt-rn-mini-ext-state-on' }),
          h('span', { className: 'bt-rn-skel bt-rn-skel-w55' })),
        h('div', { className: 'bt-rn-mini-code-lines' },
          h('span', { className: 'bt-rn-mini-code-line bt-rn-mini-code-accent' }),
          h('span', { className: 'bt-rn-mini-code-line bt-rn-skel-w70' }),
          h('span', { className: 'bt-rn-mini-code-line bt-rn-skel-w55' }),
          h('span', { className: 'bt-rn-mini-code-line bt-rn-mini-code-green' }))),
      h('div', { className: 'bt-rn-mini-code-stack' },
        h('span', { className: 'bt-rn-mini-code-node' }, h('span', { className: 'bt-rn-mini-dot bt-rn-tone-accent' }), h('span', { className: 'bt-rn-skel bt-rn-skel-w70' })),
        h('span', { className: 'bt-rn-mini-code-node' }, h('span', { className: 'bt-rn-mini-dot bt-rn-tone-green' }), h('span', { className: 'bt-rn-skel bt-rn-skel-w64' })),
        h('span', { className: 'bt-rn-mini-code-node' }, h('span', { className: 'bt-rn-mini-dot bt-rn-tone-star' }), h('span', { className: 'bt-rn-skel bt-rn-skel-w55' })))))
}

function AlphaChannelPreview({ value, version }) {
  const mode = value === 'alpha' ? 'alpha' : 'stable'
  const clean = typeof version === 'string' && version.trim() !== '' ? version.trim().replace(/^v/u, '') : '0.5.0'
  const core = clean.replace(/-.*$/u, '') || '0.5.0'
  const badgeText = mode === 'alpha'
    ? (clean.includes('-alpha.') ? `v${clean}` : `v${core}-alpha`)
    : `v${core}`
  return h('div', { className: 'bt-rn-preview bt-rn-preview-channel', 'data-mode': mode, 'aria-hidden': true },
    h('div', { className: 'bt-rn-mini-channel' },
      h('div', { className: 'bt-rn-mini-ch-head' },
        h('span', { className: 'bt-rn-mini-ch-label' }, t('Update channel')),
        h('span', { className: `bt-rn-mini-ch-ver ${mode === 'alpha' ? 'bt-rn-mini-ch-ver-alpha' : 'bt-rn-mini-ch-ver-stable'}` }, badgeText)),
      h('div', { className: 'bt-rn-mini-ch-grid' },
        h('div', { className: 'bt-rn-mini-ch-tile', 'data-track': 'stable', 'data-selected': mode === 'stable' ? 'true' : 'false' },
          h('div', { className: 'bt-rn-mini-ch-row' },
            h('span', { className: 'bt-rn-mini-ch-dot bt-rn-mini-ch-dot-stable' }),
            h('span', { className: 'bt-rn-mini-ch-name' }, t('Stable')),
            h('span', { className: 'bt-rn-mini-ch-check' })),
          h('span', { className: 'bt-rn-mini-ch-desc' }, t('Tested releases')),
          h('div', { className: 'bt-rn-mini-ch-rail' },
            h('span', { className: 'bt-rn-mini-ch-line' }),
            h('span', { className: 'bt-rn-mini-ch-nodes bt-rn-mini-ch-nodes-stable' },
              h('span', { className: 'bt-rn-mini-ch-node' }),
              h('span', { className: 'bt-rn-mini-ch-node bt-rn-mini-ch-node-head' })))),
        h('div', { className: 'bt-rn-mini-ch-tile', 'data-track': 'alpha', 'data-selected': mode === 'alpha' ? 'true' : 'false' },
          h('div', { className: 'bt-rn-mini-ch-row' },
            h('span', { className: 'bt-rn-mini-ch-dot bt-rn-mini-ch-dot-alpha' }),
            h('span', { className: 'bt-rn-mini-ch-name' }, t('Alpha')),
            h('span', { className: 'bt-rn-mini-ch-check' })),
          h('span', { className: 'bt-rn-mini-ch-desc' }, t('Early features')),
          h('div', { className: 'bt-rn-mini-ch-rail' },
            h('span', { className: 'bt-rn-mini-ch-line bt-rn-mini-ch-line-alpha' }),
            h('span', { className: 'bt-rn-mini-ch-nodes bt-rn-mini-ch-nodes-alpha' },
              h('span', { className: 'bt-rn-mini-ch-node' }),
              h('span', { className: 'bt-rn-mini-ch-node' }),
              h('span', { className: 'bt-rn-mini-ch-node' }),
              h('span', { className: 'bt-rn-mini-ch-node bt-rn-mini-ch-node-head' })))))))
}

function FallbackPreview() {
  return h('div', { className: 'bt-rn-preview bt-rn-preview-fallback', 'aria-hidden': true },
    h('div', { className: 'bt-rn-mini-orb' }))
}

const PREVIEW_RENDERERS = Object.freeze(Object.assign(Object.create(null), {
  'settings-layout': SettingsLayoutPreview,
  'extensions-hub': ExtensionsHubPreview,
  'code-mode': CodeModePreview,
  'alpha-channel': AlphaChannelPreview,
}))

function resolveActionBinding(action) {
  if (!action || action.type === 'navigate') return null
  if (!Object.prototype.hasOwnProperty.call(FEATURE_ACTION_REGISTRY, action.key)) return null
  const binding = FEATURE_ACTION_REGISTRY[action.key]
  if (!binding || binding.kind !== action.type) return null
  return binding
}

function FeatureCardSlide({ card, version, changelogHref, active, leaving, prefs, updateChannel, readOnly, actions, onClose }) {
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

  // Optimistic local state keeps the preview morph responsive while persistence runs,
  // and relinquishes control as soon as an authoritative update arrives after settle.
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
      .then(() => {
        if (!mountedRef.current) return
        setSaving(false)
        setPending(cur => (cur === commitToken ? { ...cur, settled: true } : cur))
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

  const Preview = Object.prototype.hasOwnProperty.call(PREVIEW_RENDERERS, card.preview)
    ? PREVIEW_RENDERERS[card.preview]
    : FallbackPreview
  const tabIndex = active ? undefined : -1

  return h('article', {
    className: 'bt-rn-slide',
    'data-card-id': card.id,
    'data-active': active ? 'true' : 'false',
    'aria-hidden': active ? undefined : true,
  },
  h('div', { className: 'bt-rn-stage' },
    h(Preview, { value: displayValue, active, version }),
    h('div', { className: 'bt-rn-stage-fade', 'aria-hidden': true })),
  h('div', { className: action?.type === 'navigate' || showFallbackLink ? 'bt-rn-card-panel bt-rn-card-panel-nav' : 'bt-rn-card-panel' },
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
  version = null,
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
    version,
    changelogHref,
    active: idx === safeIndex,
    leaving,
    prefs,
    updateChannel,
    readOnly,
    actions,
    onClose,
  }))),
  hasMultiple
    ? h('button', {
        type: 'button',
        className: 'bt-rn-nav bt-rn-nav-prev',
        'aria-label': t('Previous feature'),
        disabled: !canPrev,
        onClick: () => step(-1),
      }, h(ChevronLeftIcon))
    : null,
  hasMultiple
    ? h('button', {
        type: 'button',
        className: 'bt-rn-nav bt-rn-nav-next',
        'aria-label': t('Next feature'),
        disabled: !canNext,
        onClick: () => step(1),
      }, h(ChevronRightIcon))
    : null),
  hasMultiple
    ? h('div', { className: 'bt-rn-dots', role: 'group', 'aria-label': t('Feature highlights') },
        cards.map((card, idx) => h('button', {
          key: card.id,
          type: 'button',
          className: 'bt-rn-dot-btn',
          'aria-label': t('Slide {current} of {total}', { current: idx + 1, total: count }),
          'aria-current': idx === safeIndex ? 'true' : undefined,
          onClick: () => { if (!leaving) setIndex(idx) },
        }, h('span', { className: 'bt-rn-dot-pill', 'aria-hidden': true }))))
    : null)
}

export const RELEASE_NOTES_CARDS_CSS = `
.bt-rn-dialog-rich{width:min(516px,100%);max-height:min(700px,calc(100vh - 48px))}
.bt-rn-carousel-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}
.bt-rn-carousel{position:relative;border-radius:12px;border:.5px solid var(--bt-line-2);background:var(--bt-card);box-shadow:var(--bt-card-shadow);overflow:hidden;touch-action:pan-y}
.bt-rn-track{display:flex;width:100%;will-change:transform;transition:${spring(SPRING_SLIDE, 'transform')}}
.bt-rn-slide{flex:0 0 100%;width:100%;min-width:0;display:flex;flex-direction:column;background:var(--bt-card)}
.bt-rn-stage{position:relative;height:178px;overflow:hidden;display:flex;align-items:center;justify-content:center;background:radial-gradient(120% 90% at 50% 0%,color-mix(in srgb,var(--bt-accent) 13%,transparent),transparent 68%),linear-gradient(180deg,color-mix(in srgb,var(--bt-sidebar) 65%,var(--bt-main)),var(--bt-sidebar))}
.bt-rn-stage::before{content:"";position:absolute;inset:0;background-image:radial-gradient(color-mix(in srgb,var(--bt-ink) 12%,transparent) 1px,transparent 1px);background-size:16px 16px;opacity:.52;pointer-events:none}
.bt-rn-stage-fade{position:absolute;inset:auto 0 0 0;height:38px;background:linear-gradient(180deg,transparent,var(--bt-card));pointer-events:none;z-index:3}
.bt-rn-preview{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:12px 44px 16px}
.bt-rn-mini-app{position:absolute;inset:14px 18px 0;border-radius:10px 10px 0 0;border:1px solid var(--bt-line);border-bottom:none;background:color-mix(in srgb,var(--bt-main) 72%,transparent);display:grid;grid-template-columns:58px 1fr;opacity:.62;pointer-events:none}
.bt-rn-mini-app-side{border-right:1px solid var(--bt-line);padding:10px 8px;display:flex;flex-direction:column;gap:6px}
.bt-rn-mini-app-main{padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.bt-rn-skel{display:block;height:5px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 13%,transparent)}
.bt-rn-skel-w70{width:70%}
.bt-rn-skel-w64{width:64%}
.bt-rn-skel-w55{width:55%}
.bt-rn-skel-bubble{display:block;height:16px;width:60%;border-radius:6px;background:color-mix(in srgb,var(--bt-ink) 7%,transparent)}
.bt-rn-skel-bubble-me{align-self:flex-end;width:44%;background:color-mix(in srgb,var(--bt-accent) 16%,transparent)}
.bt-rn-skel-bubble-short{width:46%}
.bt-rn-mini-surface{position:relative;z-index:2;background:var(--bt-card);border:.5px solid var(--bt-line-2);box-shadow:0 12px 30px rgba(0,0,0,.14),0 1px 2px rgba(0,0,0,.06);overflow:hidden;transition:${spring(SPRING_SHAPE, 'width')},${spring(SPRING_SHAPE, 'height')},${spring(SPRING_SHAPE, 'border-radius')},${spring(SPRING_SHAPE, 'transform')}}
body[data-ds-dark-theme] .bt-rn-mini-surface{box-shadow:0 14px 36px rgba(0,0,0,.44),0 1px 2px rgba(0,0,0,.24)}
.bt-rn-preview-settings[data-mode=intent] .bt-rn-mini-surface{width:296px;height:78px;border-radius:16px;transform:translateY(-4px)}
.bt-rn-preview-settings[data-mode=legacy] .bt-rn-mini-surface{width:348px;height:132px;border-radius:10px;transform:translateY(4px)}
.bt-rn-mini-intent,.bt-rn-mini-legacy{position:absolute;inset:0;transition:opacity .2s ease,${spring(SPRING_SHAPE, 'transform')}}
.bt-rn-mini-intent{padding:10px 12px;display:flex;flex-direction:column;justify-content:space-between}
.bt-rn-preview-settings[data-mode=intent] .bt-rn-mini-intent{opacity:1;transform:scale(1)}
.bt-rn-preview-settings[data-mode=legacy] .bt-rn-mini-intent{opacity:0;transform:scale(.96);pointer-events:none}
.bt-rn-mini-intent-bar{display:flex;align-items:center;gap:8px}
.bt-rn-mini-intent-ico{flex:none;width:18px;height:18px;border-radius:6px;background:var(--bt-accent-soft);color:var(--bt-accent);display:inline-flex;align-items:center;justify-content:center}
.bt-rn-mini-intent-ico svg{width:11px;height:11px}
.bt-rn-mini-intent-text{flex:1;min-width:0;font-size:11px;line-height:16px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-rn-mini-caret{display:inline-block;width:1.5px;height:11px;margin-left:1px;vertical-align:-2px;background:var(--bt-accent);animation:bt-rn-caret 1.1s steps(2,end) infinite}
@keyframes bt-rn-caret{50%{opacity:0}}
.bt-rn-mini-send{flex:none;width:20px;height:20px;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);display:inline-flex;align-items:center;justify-content:center}
.bt-rn-mini-send svg{width:11px;height:11px}
.bt-rn-mini-chips{display:flex;align-items:center;gap:5px;overflow:hidden}
.bt-rn-mini-chip{flex:none;font-size:10px;line-height:14px;padding:2px 7px;border-radius:999px;background:var(--bt-sidebar);border:.5px solid var(--bt-line);color:var(--bt-ink-2);white-space:nowrap}
.bt-rn-mini-chip-on{background:var(--bt-accent-soft);border-color:color-mix(in srgb,var(--bt-accent) 28%,transparent);color:var(--bt-accent);font-weight:500}
.bt-rn-mini-legacy{display:grid;grid-template-columns:88px 1fr}
.bt-rn-preview-settings[data-mode=legacy] .bt-rn-mini-legacy{opacity:1;transform:scale(1)}
.bt-rn-preview-settings[data-mode=intent] .bt-rn-mini-legacy{opacity:0;transform:scale(.96);pointer-events:none}
.bt-rn-mini-legacy-nav{background:color-mix(in srgb,var(--bt-sidebar) 80%,var(--bt-card));border-right:1px solid var(--bt-line);padding:8px 6px;display:flex;flex-direction:column;gap:4px}
.bt-rn-mini-nav-row{height:18px;padding:0 6px;border-radius:6px;display:flex;align-items:center;gap:5px;font-size:10px;line-height:14px;color:var(--bt-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-rn-mini-nav-on{background:var(--bt-accent-soft);color:var(--bt-accent);font-weight:600}
.bt-rn-mini-dot{flex:none;width:5px;height:5px;border-radius:999px;background:currentColor;opacity:.8}
.bt-rn-mini-legacy-body{padding:9px 11px;display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-rn-mini-sec-title{font-size:10px;line-height:14px;font-weight:600;color:var(--bt-ink)}
.bt-rn-mini-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;border-radius:6px;border:1px solid var(--bt-line);background:var(--bt-main)}
.bt-rn-mini-row-label{font-size:10px;line-height:14px;color:var(--bt-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-rn-mini-sw{flex:none;width:22px;height:12px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 18%,transparent);position:relative}
.bt-rn-mini-sw::after{content:"";position:absolute;top:1.5px;left:1.5px;width:9px;height:9px;border-radius:999px;background:var(--bt-knob)}
.bt-rn-mini-sw-on{background:var(--bt-accent)}
.bt-rn-mini-sw-on::after{left:auto;right:1.5px}
.bt-rn-mini-ext{position:relative;z-index:2;width:344px;border-radius:10px;border:.5px solid var(--bt-line-2);background:var(--bt-card);box-shadow:0 12px 30px rgba(0,0,0,.13);padding:10px 11px;display:flex;flex-direction:column;gap:9px}
body[data-ds-dark-theme] .bt-rn-mini-ext{box-shadow:0 14px 34px rgba(0,0,0,.42)}
.bt-rn-mini-ext-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-rn-mini-ext-search{flex:1;min-width:0;height:22px;padding:0 7px;border-radius:6px;border:1px solid var(--bt-line);background:var(--bt-main);display:flex;align-items:center;gap:6px;color:var(--bt-ink-3)}
.bt-rn-mini-ext-search svg{width:11px;height:11px;flex:none}
.bt-rn-mini-kbd{margin-left:auto;font-family:var(--bt-mono);font-size:9px;line-height:12px;padding:1px 4px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink)}
.bt-rn-mini-ext-tabs{display:flex;align-items:center;gap:4px;flex:none}
.bt-rn-mini-ext-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}
.bt-rn-mini-ext-tile{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:8px;border:1px solid var(--bt-line);background:var(--bt-main)}
.bt-rn-mini-ext-badge{flex:none;width:20px;height:20px;border-radius:6px}
.bt-rn-tone-accent{background:color-mix(in srgb,var(--bt-accent) 20%,transparent);color:var(--bt-accent)}
.bt-rn-tone-green{background:color-mix(in srgb,var(--bt-green) 20%,transparent);color:var(--bt-green)}
.bt-rn-tone-star{background:color-mix(in srgb,var(--bt-star) 20%,transparent);color:var(--bt-star)}
.bt-rn-tone-muted{background:var(--bt-tag-bg);color:var(--bt-ink-3)}
.bt-rn-mini-ext-lines{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.bt-rn-mini-ext-state{flex:none;width:6px;height:6px;border-radius:999px;background:var(--bt-line-2)}
.bt-rn-mini-ext-state-on{background:var(--bt-green)}
.bt-rn-mini-code-wrap{position:relative;z-index:2;width:344px;display:grid;grid-template-columns:1.15fr .85fr;gap:10px;align-items:center}
.bt-rn-mini-code-pane{border-radius:10px;border:.5px solid var(--bt-line-2);background:var(--bt-card);box-shadow:0 10px 26px rgba(0,0,0,.12);padding:9px 10px;display:flex;flex-direction:column;gap:8px}
.bt-rn-mini-code-bar{display:flex;align-items:center;gap:6px}
.bt-rn-mini-code-lines{display:flex;flex-direction:column;gap:6px}
.bt-rn-mini-code-line{display:block;height:5px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 14%,transparent)}
.bt-rn-mini-code-accent{width:82%;background:color-mix(in srgb,var(--bt-accent) 45%,transparent)}
.bt-rn-mini-code-green{width:64%;background:color-mix(in srgb,var(--bt-green) 42%,transparent)}
.bt-rn-mini-code-stack{display:flex;flex-direction:column;gap:7px}
.bt-rn-mini-code-node{display:flex;align-items:center;gap:7px;padding:7px 9px;border-radius:8px;border:.5px solid var(--bt-line-2);background:var(--bt-card);box-shadow:var(--bt-card-shadow)}
.bt-rn-mini-channel{position:relative;z-index:2;width:344px;border-radius:10px;border:.5px solid var(--bt-line-2);background:var(--bt-card);box-shadow:0 12px 30px rgba(0,0,0,.13);padding:10px 11px;display:flex;flex-direction:column;gap:9px}
body[data-ds-dark-theme] .bt-rn-mini-channel{box-shadow:0 14px 34px rgba(0,0,0,.42)}
.bt-rn-mini-ch-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-rn-mini-ch-label{font-size:10.5px;line-height:14px;font-weight:600;color:var(--bt-ink)}
.bt-rn-mini-ch-ver{font-family:var(--bt-mono);font-size:9.5px;line-height:14px;font-weight:500;padding:1px 7px;border-radius:999px;transition:background-color .2s ease,color .2s ease,border-color .2s ease}
.bt-rn-mini-ch-ver-stable{background:color-mix(in srgb,var(--bt-green) 14%,transparent);border:.5px solid color-mix(in srgb,var(--bt-green) 30%,transparent);color:color-mix(in srgb,var(--bt-green) 76%,var(--bt-ink))}
body[data-ds-dark-theme] .bt-rn-mini-ch-ver-stable{color:var(--bt-green)}
.bt-rn-mini-ch-ver-alpha{background:var(--bt-accent-soft);border:.5px solid color-mix(in srgb,var(--bt-accent) 32%,transparent);color:var(--bt-accent)}
.bt-rn-mini-ch-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.bt-rn-mini-ch-tile{display:flex;flex-direction:column;gap:6px;padding:8px 9px;border-radius:8px;border:1px solid var(--bt-line);background:var(--bt-main);opacity:.72;transition:opacity .2s ease,border-color .2s ease,background-color .2s ease,${spring(SPRING_SHAPE, 'transform')}}
.bt-rn-mini-ch-tile[data-selected=true]{opacity:1;border-color:color-mix(in srgb,var(--bt-accent) 44%,var(--bt-line-2));background:color-mix(in srgb,var(--bt-accent) 6%,var(--bt-main));transform:translateY(-1px)}
.bt-rn-mini-ch-tile[data-track=stable][data-selected=true]{border-color:color-mix(in srgb,var(--bt-green) 42%,var(--bt-line-2));background:color-mix(in srgb,var(--bt-green) 5%,var(--bt-main))}
.bt-rn-mini-ch-row{display:flex;align-items:center;gap:6px;min-width:0}
.bt-rn-mini-ch-dot{flex:none;width:6px;height:6px;border-radius:999px}
.bt-rn-mini-ch-dot-stable{background:var(--bt-green)}
.bt-rn-mini-ch-dot-alpha{background:var(--bt-accent)}
.bt-rn-mini-ch-name{font-size:11px;line-height:14px;font-weight:600;color:var(--bt-ink);white-space:nowrap}
.bt-rn-mini-ch-check{margin-left:auto;width:12px;height:12px;border-radius:999px;border:1px solid var(--bt-line-2);background:transparent;position:relative;transition:border-color .2s ease,background-color .2s ease}
.bt-rn-mini-ch-tile[data-selected=true] .bt-rn-mini-ch-check{border-color:var(--bt-accent);background:var(--bt-accent)}
.bt-rn-mini-ch-tile[data-track=stable][data-selected=true] .bt-rn-mini-ch-check{border-color:var(--bt-green);background:var(--bt-green)}
.bt-rn-mini-ch-tile[data-selected=true] .bt-rn-mini-ch-check::after{content:"";position:absolute;inset:3px;border-radius:999px;background:var(--bt-accent-ink)}
.bt-rn-mini-ch-desc{font-size:9.5px;line-height:13px;color:var(--bt-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-rn-mini-ch-rail{position:relative;height:12px;display:flex;align-items:center;margin-top:1px}
.bt-rn-mini-ch-line{position:absolute;inset:50% 4px auto;height:1.5px;transform:translateY(-50%);border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 14%,transparent)}
.bt-rn-mini-ch-line-alpha{background:color-mix(in srgb,var(--bt-accent) 28%,transparent)}
.bt-rn-mini-ch-nodes{position:relative;z-index:1;width:100%;display:flex;align-items:center;justify-content:space-between;padding:0 2px}
.bt-rn-mini-ch-node{width:5px;height:5px;border-radius:999px;background:var(--bt-line-2);border:1.5px solid var(--bt-main)}
.bt-rn-mini-ch-nodes-stable .bt-rn-mini-ch-node-head{width:7px;height:7px;background:var(--bt-green)}
.bt-rn-mini-ch-nodes-alpha .bt-rn-mini-ch-node{background:color-mix(in srgb,var(--bt-accent) 48%,var(--bt-line-2))}
.bt-rn-mini-ch-nodes-alpha .bt-rn-mini-ch-node-head{width:7px;height:7px;background:var(--bt-accent);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-rn-mini-orb{width:64px;height:64px;border-radius:999px;background:radial-gradient(circle at 35% 35%,color-mix(in srgb,var(--bt-accent) 32%,transparent),color-mix(in srgb,var(--bt-accent) 8%,transparent));border:.5px solid color-mix(in srgb,var(--bt-accent) 26%,transparent)}
.bt-rn-card-panel{flex:1;position:relative;z-index:4;padding:10px 14px 14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;background:var(--bt-card)}
.bt-rn-card-panel-nav{justify-content:center}
.bt-rn-card-top{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.bt-rn-card-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-rn-card-title{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.bt-rn-card-summary{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-rn-card-status{flex:none;align-self:flex-start;margin-top:1px;font-size:11px;line-height:16px;font-weight:500;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:color-mix(in srgb,var(--bt-green) 76%,var(--bt-ink));white-space:nowrap}
body[data-ds-dark-theme] .bt-rn-card-status{color:var(--bt-green)}
.bt-rn-card-seg{width:100%}
.bt-rn-card-seg button{flex:1 1 0;min-width:0;min-height:32px;line-height:32px;font-size:12.5px}
.bt-rn-card-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;border-radius:10px;background:var(--bt-sidebar);border:.5px solid var(--bt-line)}
.bt-rn-card-toggle-label{font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-rn-card-cta{flex:none;display:inline-flex;align-items:center;gap:5px;height:32px;padding:0 12px;border-radius:8px;border:.5px solid var(--bt-line-2);background:var(--bt-sidebar);color:var(--bt-ink);font-size:12.5px;font-weight:500;white-space:nowrap;text-decoration:none}
.bt-rn-card-cta:hover:not(:disabled){background:var(--bt-hover)}
.bt-rn-card-cta svg{width:13px;height:13px;flex:none}
.bt-rn-card-error{margin:0;font-size:12px;line-height:16px;color:var(--bt-danger)}
.bt-rn-nav{position:absolute;top:74px;z-index:5;width:30px;height:30px;padding:0;border-radius:999px;border:.5px solid var(--bt-line-2);background:var(--bt-glass-bg);color:var(--bt-ink);box-shadow:var(--bt-btn-shadow);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background-color .15s ease,opacity .15s ease,border-color .15s ease,${spring(SPRING_TAP, 'scale')}}
.bt-rn-nav-prev{left:10px}
.bt-rn-nav-next{right:10px}
.bt-rn-nav:hover:not(:disabled){background:var(--bt-card);border-color:color-mix(in srgb,var(--bt-ink) 24%,transparent)}
.bt-rn-nav:active:not(:disabled){scale:.94}
.bt-rn-nav:disabled{opacity:.3;cursor:default}
.bt-rn-nav:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-rn-dots{display:flex;align-items:center;justify-content:center;gap:2px}
.bt-rn-dot-btn{appearance:none;border:0;background:transparent;padding:0;width:24px;height:20px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;border-radius:999px}
.bt-rn-dot-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-rn-dot-pill{display:block;width:6px;height:6px;border-radius:999px;background:color-mix(in srgb,var(--bt-ink) 20%,transparent);transition:background-color .18s ease,${spring(SPRING_SHAPE, 'width')}}
.bt-rn-dot-btn:hover .bt-rn-dot-pill{background:color-mix(in srgb,var(--bt-ink) 38%,transparent)}
.bt-rn-dot-btn[aria-current=true] .bt-rn-dot-pill{width:20px;background:var(--bt-accent)}
@media (max-width:480px){
  .bt-rn-preview{padding:10px 36px 14px}
  .bt-rn-preview-settings[data-mode=intent] .bt-rn-mini-surface{width:240px}
  .bt-rn-preview-settings[data-mode=legacy] .bt-rn-mini-surface,.bt-rn-mini-ext,.bt-rn-mini-code-wrap,.bt-rn-mini-channel{width:270px}
}
body[data-bt-effects=reduced] .bt-rn-mini-caret,body[data-bt-effects=off] .bt-rn-mini-caret{animation:none}
body[data-bt-effects=off] .bt-rn-track,body[data-bt-effects=off] .bt-rn-mini-surface,body[data-bt-effects=off] .bt-rn-mini-intent,body[data-bt-effects=off] .bt-rn-mini-legacy,body[data-bt-effects=off] .bt-rn-mini-ch-tile,body[data-bt-effects=off] .bt-rn-mini-ch-ver,body[data-bt-effects=off] .bt-rn-mini-ch-check,body[data-bt-effects=off] .bt-rn-nav,body[data-bt-effects=off] .bt-rn-dot-pill{transition:none}
@media (prefers-reduced-motion:reduce){
  .bt-rn-track,.bt-rn-mini-surface,.bt-rn-mini-intent,.bt-rn-mini-legacy,.bt-rn-mini-ch-tile,.bt-rn-mini-ch-ver,.bt-rn-mini-ch-check,.bt-rn-nav,.bt-rn-dot-pill{transition:none}
  .bt-rn-mini-caret{animation:none}
}
`
