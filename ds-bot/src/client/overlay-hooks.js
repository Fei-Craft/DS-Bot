import { useEffect, useLayoutEffect, useRef } from 'react'
import { ownedPopups } from './popup-ownership.js'

const useSafeLayoutEffect = (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof useLayoutEffect === 'function')
  ? useLayoutEffect
  : useEffect

// Ref-counted inert locks shared across SettingsTour and foreground modals
// (ShortcutsDialog, PresetConfigModal, etc.) so overlapping mount/unmount and
// MutationObserver timing never clobbers another modal's background isolation.
const inertLocks = new WeakMap()

export function acquireInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (existing) {
    existing.count += 1
    element.inert = true
    return
  }
  inertLocks.set(element, { count: 1, initial: Boolean(element.inert) })
  element.inert = true
}

export function releaseInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (!existing) return
  existing.count -= 1
  if (existing.count <= 0) {
    inertLocks.delete(element)
    element.inert = existing.initial
  }
}

export function useInert(ref, active) {
  useSafeLayoutEffect(() => {
    const element = ref.current
    if (!active || !element) return undefined
    acquireInert(element)
    return () => releaseInert(element)
  }, [ref, active])
}

const FOCUSABLE_SELECTOR = 'button,input,select,textarea,a[href],[tabindex],[contenteditable],summary,audio[controls],video[controls]'

function isElementFocusable(element, doc, requireRects) {
  if (!element || typeof element.focus !== 'function') return false
  if (element.tabIndex < 0) return false
  if (typeof element.matches === 'function' && element.matches(':disabled')) return false
  if (element.disabled === true || element.hidden === true) return false
  if (typeof element.closest === 'function' && (element.closest('[inert]') || element.closest('[hidden]'))) return false
  const style = doc?.defaultView?.getComputedStyle?.(element)
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
  if (requireRects && typeof element.getClientRects === 'function' && element.getClientRects().length === 0) return false
  return true
}

export function collectFocusableControls(roots, doc) {
  const seen = new Set()
  const controls = []
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue
    const requireRects = typeof root.getClientRects === 'function' && root.getClientRects().length > 0
    const candidates = [root, ...root.querySelectorAll(FOCUSABLE_SELECTOR)]
    for (const element of candidates) {
      if (seen.has(element)) continue
      if (!isElementFocusable(element, doc, requireRects)) continue
      seen.add(element)
      controls.push(element)
    }
  }
  return controls
}

function activeModalsIn(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return []
  return [...doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')]
    .filter(modal => !(typeof modal.closest === 'function' && modal.closest('[data-leaving]')))
}

// Desktop-loaded shared modules use DS Bot's explicit `data-bt-*` contract; in DSH plugin
// mode `adapter-dsh.js` mirrors DSH's chat flow, scroll, and composer containers onto them.
// Popups registered via `registerPopupOwner()` portal onto `document.body` (or outside
// stream containers), so their mount/unmount already triggers sync via `target === doc?.body`
// or `!insideStream`.
const STREAM_MUTATION_CONTAINERS = '[data-bt-flow], [data-bt-scroll], [data-bt-composer]'
const MODAL_OR_POPUP_SELECTOR = '[aria-modal], [role="alertdialog"], [role="dialog"]'

function nodeTouchesModal(node) {
  if (!node || node.nodeType !== 1) return false
  if (typeof node.matches === 'function' && node.matches(MODAL_OR_POPUP_SELECTOR)) return true
  return node.firstElementChild !== null
    && typeof node.querySelector === 'function'
    && node.querySelector(MODAL_OR_POPUP_SELECTOR) !== null
}

// Skip high-frequency chat transcript / composer childList mutations unless an added or
// removed element carries a modal or dialog (`[aria-modal]`, `[role="alertdialog"]`,
// `[role="dialog"]`), preventing full-document
// querySelectorAll('[aria-modal="true"], [role="alertdialog"]') scans on every streamed token.
export function hasRelevantModalMutation(records, doc) {
  if (!Array.isArray(records) || records.length === 0) return true
  for (const record of records) {
    if (record.type === 'attributes') return true
    if (record.type !== 'childList') continue
    const target = record.target
    if (target === doc?.body) return true
    const insideStream = target?.nodeType === 1
      && typeof target.closest === 'function'
      && target.closest(STREAM_MUTATION_CONTAINERS) !== null
    if (!insideStream) return true
    for (const node of record.addedNodes ?? []) {
      if (nodeTouchesModal(node)) return true
    }
    for (const node of record.removedNodes ?? []) {
      if (nodeTouchesModal(node)) return true
    }
  }
  return false
}

function hasHigherModalThan(container, doc) {
  const modals = activeModalsIn(doc)
  if (modals.length === 0) return false
  let selfIdx = -1
  for (let i = 0; i < modals.length; i += 1) {
    const modal = modals[i]
    if (modal === container || (typeof container.contains === 'function' && container.contains(modal))) {
      selfIdx = i
    }
  }
  if (selfIdx < 0) return modals.length > 0
  for (let i = selfIdx + 1; i < modals.length; i += 1) {
    const modal = modals[i]
    if (modal === container || (typeof container.contains === 'function' && container.contains(modal))) continue
    return true
  }
  return false
}

// Traps Tab / Shift+Tab and isolates background siblings with ref-counted `inert`
// while a foreground modal (such as ShortcutsDialog or PresetConfigModal) is open.
export function useModalFocusTrap(containerRef, active = true, { initialFocusRef, isolateRootRef } = {}) {
  const trapActiveRef = useRef(false)
  useSafeLayoutEffect(() => {
    if (!active) return undefined
    const container = containerRef?.current ?? null
    const doc = container?.ownerDocument ?? (typeof document === 'undefined' ? null : document)
    if (!doc) return undefined

    trapActiveRef.current = true
    const returnFocus = doc.activeElement
    const restorePreviousFocus = () => {
      const activeEl = doc.activeElement
      const insideClosing = Boolean(container && typeof container.contains === 'function' && container.contains(activeEl))
      const shouldRestore = !activeEl || activeEl === doc.body || activeEl === doc.documentElement || insideClosing
      if (!shouldRestore) return
      const remainingModals = activeModalsIn(doc).filter(m => m !== container && !(container && typeof container.contains === 'function' && container.contains(m)))
      if (returnFocus && returnFocus.isConnected !== false && typeof returnFocus.focus === 'function' && !returnFocus.closest?.('[inert]')) {
        if (remainingModals.length === 0 || remainingModals.some(m => typeof m.contains === 'function' && m.contains(returnFocus))) {
          returnFocus.focus({ preventScroll: true })
          return
        }
      }
      const fallbackModal = remainingModals.at(-1)
      if (fallbackModal && !fallbackModal.closest?.('[inert]')) {
        const controls = collectFocusableControls([fallbackModal], doc)
        ;(controls[0] ?? fallbackModal).focus?.({ preventScroll: true })
      }
    }
    const restoreAfterCommit = () => {
      restorePreviousFocus()
      // React runs useLayoutEffect cleanups inside flushMutationEffects before
      // resetAfterCommit restores the pre-commit activeElement. While a closing
      // modal lingers in the DOM (e.g. exit animation), React can pull focus back
      // onto the still-connected leaving node right after cleanup; re-apply once
      // commit finishes so focus does not drop to document.body on unmount.
      if (container?.isConnected) {
        queueMicrotask(() => {
          if (trapActiveRef.current || doc.defaultView === null) return
          restorePreviousFocus()
        })
      }
    }

    if (!container || !doc.body || typeof doc.addEventListener !== 'function') {
      initialFocusRef?.current?.focus?.({ preventScroll: true })
      return () => {
        trapActiveRef.current = false
        restoreAfterCommit()
      }
    }

    const held = new Set()
    let allowedRoots = [container]
    let disposed = false

    const releaseAll = () => {
      for (const el of held) releaseInert(el)
      held.clear()
    }

    const isolateBody = (roots) => {
      const nextHeld = new Set()
      const walk = (element) => {
        if (!element || roots.includes(element)) return
        if (roots.some(root => typeof element.contains === 'function' && element.contains(root))) {
          for (const child of element.children ?? []) walk(child)
        } else {
          nextHeld.add(element)
        }
      }
      walk(doc.body)
      for (const el of nextHeld) {
        if (!held.has(el)) {
          acquireInert(el)
          held.add(el)
        }
      }
      for (const el of held) {
        if (!nextHeld.has(el)) {
          releaseInert(el)
          held.delete(el)
        }
      }
    }

    const focusInside = () => {
      const preferred = initialFocusRef?.current
      if (preferred && container.contains(preferred) && !preferred.closest?.('[inert]')) {
        preferred.focus?.({ preventScroll: true })
        return
      }
      const controls = collectFocusableControls(allowedRoots, doc)
      ;(controls[0] ?? container).focus?.({ preventScroll: true })
    }

    const isAllowed = (element) => Boolean(element) && allowedRoots.some(root => root.contains(element))

    const sync = () => {
      if (disposed) return
      if (hasHigherModalThan(container, doc)) {
        releaseAll()
        allowedRoots = [container]
        return
      }
      const popups = ownedPopups([container])
      allowedRoots = [container, ...popups]
      const isolationRoot = isolateRootRef?.current
      const isolationRoots = isolationRoot && typeof isolationRoot.contains === 'function' && isolationRoot.contains(container)
        ? [isolationRoot, ...popups]
        : allowedRoots
      isolateBody(isolationRoots)
      if (!isAllowed(doc.activeElement)) focusInside()
    }

    let syncQueued = false
    const scheduleSync = () => {
      if (disposed || syncQueued) return
      syncQueued = true
      queueMicrotask(() => {
        syncQueued = false
        if (!disposed) sync()
      })
    }

    const onFocusIn = () => {
      scheduleSync()
    }

    const onKeyDown = (event) => {
      if (!isTabKey(event) || hasHigherModalThan(container, doc) || container.querySelector?.('.bt-tour-layer:not([data-leaving])')) return
      const { handled, dismissed } = dispatchMenuTab(event)
      if (handled || event.defaultPrevented) return
      sync()
      const controls = collectFocusableControls(allowedRoots, doc)
        .filter(c => !dismissed.some(el => el === c || el.contains?.(c)))
      event.preventDefault()
      event.stopPropagation()
      if (controls.length === 0) {
        container.focus?.({ preventScroll: true })
        return
      }
      const current = controls.indexOf(doc.activeElement)
      const nextIndex = current < 0
        ? (event.shiftKey ? controls.length - 1 : 0)
        : (current + (event.shiftKey ? -1 : 1) + controls.length) % controls.length
      controls[nextIndex]?.focus?.({ preventScroll: true })
    }

    sync()
    const onMutate = (records) => {
      if (disposed || !hasRelevantModalMutation(records, doc)) return
      scheduleSync()
    }
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutate)
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-leaving', 'aria-modal', 'role'] })
    }
    const win = doc.defaultView && doc.defaultView !== doc && typeof doc.defaultView.addEventListener === 'function' ? doc.defaultView : null
    const onWinKeyDown = (event) => {
      if (event.target === win) onKeyDown(event)
    }
    doc.addEventListener('focusin', onFocusIn, true)
    doc.addEventListener('keydown', onKeyDown, true)
    win?.addEventListener('keydown', onWinKeyDown, true)

    return () => {
      disposed = true
      trapActiveRef.current = false
      observer?.disconnect()
      doc.removeEventListener('focusin', onFocusIn, true)
      doc.removeEventListener('keydown', onKeyDown, true)
      win?.removeEventListener('keydown', onWinKeyDown, true)
      releaseAll()
      restoreAfterCommit()
    }
  }, [active, containerRef, initialFocusRef, isolateRootRef])
}

// -------------------------------------------------------------------------
// Overlays: new chat, bot exchange, details drawer, context menu

// Escape closes only the newest open layer at the highest priority, so a dialog,
// menu, or inline editor over the details pane does not take the pane down with it.
export const ESCAPE_PRIORITY = {
  PANEL: -1,
  DRAWER: 0,
  DIALOG: 0,
  ISLAND: 2,
  TOUR: 5,
  PALETTE: 10,
  INLINE_ACTION: 12,
  MENU: 15,
  SHORTCUTS: 20,
  MODAL_CHILD: 30,
  SELECT_MENU: 35,
  LIGHTBOX: 40,
  ALERT: 40,
  RECORDING: 100,
}

export const CAPTURE_ESCAPE_MIN_PRIORITY = ESCAPE_PRIORITY.INLINE_ACTION

const escapeLayers = []
export function hasEscapeLayer() {
  return escapeLayers.length > 0
}

// True when Settings owns the active keyboard modal layer (not covered by another
// non-leaving modal dialog such as ShortcutsDialog, PresetModal, or a DSH modal).
export function settingsOwnsKeyboard(dialog, doc = typeof document === 'undefined' ? null : document) {
  if (dialog && dialog.isConnected === false) return false
  if (!doc || typeof doc.querySelectorAll !== 'function') return true
  for (const modal of doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')) {
    if (modal === dialog) continue
    if (dialog && typeof dialog.contains === 'function' && dialog.contains(modal)) continue
    // `dialog` may be a box inside its own modal, like the Settings window's pages.
    if (dialog && typeof modal.contains === 'function' && modal.contains(dialog)) continue
    if (typeof modal.closest === 'function' && modal.closest('[data-leaving]')) continue
    return false
  }
  return true
}
const topOf = (stack) => stack.reduce((t, l) => (!t || l.priority >= t.priority ? l : t), null)
export function topEscapePriority() {
  return topOf(escapeLayers)?.priority ?? -Infinity
}
const isEscapeEvent = (event) => !event.defaultPrevented && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229

const runEscape = (event, minPriority) => {
  if (!isEscapeEvent(event)) return
  const top = topOf(escapeLayers)
  if (!top || top.priority < minPriority) return
  event.preventDefault?.()
  event.stopPropagation?.()
  top.ref.current()
}
// Transient menus, popovers, selects, shortcuts, lightboxes, and shortcut recording
// handle Escape during `document` capture so they run BEFORE DSH's `Modal` (`useModalLayer`
// listens on `document` bubble in plugin mode). Lower dialog/tour/panel layers stay on
// `window` bubble so a DSH `Modal` or `Menu` opened above Settings still closes first.
const onCaptureEscapeKey = (event) => runEscape(event, CAPTURE_ESCAPE_MIN_PRIORITY)
const onBubbleEscapeKey = (event) => runEscape(event, -Infinity)
let listening = false
let captureTarget = null
const attachEscapeListeners = () => {
  if (listening) return
  listening = true
  captureTarget = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
  captureTarget?.addEventListener('keydown', onCaptureEscapeKey, true)
  if (typeof window !== 'undefined') window.addEventListener?.('keydown', onBubbleEscapeKey, false)
}
const detachEscapeListeners = () => {
  if (!listening) return
  listening = false
  captureTarget?.removeEventListener('keydown', onCaptureEscapeKey, true)
  captureTarget = null
  if (typeof window !== 'undefined') window.removeEventListener?.('keydown', onBubbleEscapeKey, false)
}
function useStackLayer(stack, fn, active, priority = 0, onFirst, onEmpty) {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    if (!active) return undefined
    const layer = { ref, priority }
    if (stack.length === 0) onFirst?.()
    stack.push(layer)
    return () => {
      const i = stack.indexOf(layer)
      if (i !== -1) stack.splice(i, 1)
      if (stack.length === 0) onEmpty?.()
    }
  }, [active, priority])
}

export function useEscape(onClose, active = true, { priority = 0 } = {}) {
  useStackLayer(escapeLayers, onClose, active, priority, attachEscapeListeners, detachEscapeListeners)
}

// Separate close-surface stack for Cmd/Ctrl+W (lightboxes, modals, drawers) so transient
// menus, popovers, inline editors, and the blanket right-panel Escape handler never hijack
// granular tab/overlay closing.
const closeLayers = []
export function hasCloseLayer() {
  return closeLayers.length > 0
}
export function closeTopCloseLayer() {
  const top = topOf(closeLayers)
  if (!top) return false
  top.ref.current?.()
  return true
}
export function useCloseLayer(onClose, active = true, { priority = 0 } = {}) {
  useStackLayer(closeLayers, onClose, active, priority)
}

const menuTabLayers = []
export const isTabKey = (e) => !e.defaultPrevented && e.key === 'Tab' && !e.isComposing && e.keyCode !== 229 && !e.ctrlKey && !e.metaKey && !e.altKey
export function dispatchMenuTab(event) {
  if (!isTabKey(event) || !menuTabLayers.length) return { handled: false, dismissed: [] }
  const r = menuTabLayers[menuTabLayers.length - 1]?.ref.current?.(event)
  return event.defaultPrevented ? { handled: true, dismissed: [] } : { handled: false, dismissed: r?.dismissed ?? [] }
}
const onBubbleMenuTab = (e) => { dispatchMenuTab(e) }

export function useMenuTab(onTab, active = true) {
  useStackLayer(
    menuTabLayers,
    onTab,
    active,
    0,
    () => window?.addEventListener?.('keydown', onBubbleMenuTab, false),
    () => window?.removeEventListener?.('keydown', onBubbleMenuTab, false),
  )
}
