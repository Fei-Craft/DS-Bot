import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { frameLayout, FALLBACK_SIDEBAR_WIDTH } from './frame-layout.js'
import { reducedMotion, useLinger } from './motion.js'
import { openingModel } from './opening-model.js'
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

    const onFocusIn = () => {
      queueMicrotask(() => { if (!disposed) sync() })
    }

    const onKeyDown = (event) => {
      if (event.key !== 'Tab') return
      if (hasHigherModalThan(container, doc)) return
      sync()
      const controls = collectFocusableControls(allowedRoots, doc)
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
    let observer = null
    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(sync)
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
const topEscapeLayer = () => {
  let top = null
  for (const layer of escapeLayers) {
    if (top === null || layer.priority >= top.priority) top = layer
  }
  return top
}
export function topEscapePriority() {
  const top = topEscapeLayer()
  return top === null ? -Infinity : top.priority
}
const isEscapeEvent = (event) => !event.defaultPrevented && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229

// Transient menus, popovers, selects, shortcuts, lightboxes, and shortcut recording
// handle Escape during `document` capture so they run BEFORE DSH's `Modal` (`useModalLayer`
// listens on `document` bubble in plugin mode). Lower dialog/tour/panel layers stay on
// `window` bubble so a DSH `Modal` or `Menu` opened above Settings still closes first.
const onCaptureEscapeKey = (event) => {
  if (!isEscapeEvent(event)) return
  const top = topEscapeLayer()
  if (!top || top.priority < CAPTURE_ESCAPE_MIN_PRIORITY) return
  event.preventDefault?.()
  event.stopPropagation?.()
  top.ref.current()
}
const onBubbleEscapeKey = (event) => {
  if (!isEscapeEvent(event)) return
  const top = topEscapeLayer()
  if (!top) return
  event.preventDefault?.()
  event.stopPropagation?.()
  top.ref.current()
}
let listening = false
let captureTarget = null
const attachEscapeListeners = () => {
  if (listening) return
  listening = true
  captureTarget = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
  if (captureTarget) captureTarget.addEventListener('keydown', onCaptureEscapeKey, true)
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onBubbleEscapeKey, false)
  }
}
const detachEscapeListeners = () => {
  if (!listening) return
  listening = false
  if (captureTarget) captureTarget.removeEventListener('keydown', onCaptureEscapeKey, true)
  captureTarget = null
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('keydown', onBubbleEscapeKey, false)
  }
}
export function useEscape(onClose, active = true, { priority = 0 } = {}) {
  const ref = useRef(onClose)
  ref.current = onClose
  useEffect(() => {
    if (!active) return undefined
    const layer = { ref, priority }
    if (escapeLayers.length === 0) attachEscapeListeners()
    escapeLayers.push(layer)
    return () => {
      const index = escapeLayers.indexOf(layer)
      if (index !== -1) escapeLayers.splice(index, 1)
      if (escapeLayers.length === 0) detachEscapeListeners()
    }
  }, [active, priority])
}

// Separate close-surface stack for Cmd/Ctrl+W (lightboxes, modals, drawers) so transient
// menus, popovers, inline editors, and the blanket right-panel Escape handler never hijack
// granular tab/overlay closing.
const closeLayers = []
export function hasCloseLayer() {
  return closeLayers.length > 0
}
export function closeTopCloseLayer() {
  let top = null
  for (const layer of closeLayers) {
    if (top === null || layer.priority >= top.priority) top = layer
  }
  if (!top) return false
  top.ref.current?.()
  return true
}
export function useCloseLayer(onClose, active = true, { priority = 0 } = {}) {
  const ref = useRef(onClose)
  ref.current = onClose
  useEffect(() => {
    if (!active) return undefined
    const layer = { ref, priority }
    closeLayers.push(layer)
    return () => {
      const index = closeLayers.indexOf(layer)
      if (index !== -1) closeLayers.splice(index, 1)
    }
  }, [active, priority])
}

// How long a closing dialog, menu, or panel stays mounted for its exit animation.
const DIALOG_EXIT_MS = 160
const MENU_EXIT_MS = 120
const DEFAULT_PANEL_LINGER_MS = 300

const useDefaultFrame = () => ({ viewport: typeof window === 'undefined' ? 0 : window.innerWidth, sidebarWidth: FALLBACK_SIDEBAR_WIDTH, collapsedWidth: 0 })
const useDefaultSidebarPref = () => 'open'
const useDefaultFalse = () => false
const useDefaultNull = () => null

// Shared overlay state controller used by both plugin (overlays.js) and desktop
// lazy (overlays-lazy.js) hosts so panel folding, linger timers, opening cover,
// telemetry notice, and auto release notes stay in lockstep across surfaces.
export function useOverlayState({
  useRoster,
  useUi,
  useSessions,
  useRegistry,
  useUpdate,
  useFrame,
  useSidebarPref,
  useSettingsShellHeld,
  actions,
  panelLingerMs = DEFAULT_PANEL_LINGER_MS,
}) {
  const roster = useRoster(value => value)
  const ui = useUi(value => value)
  const groupActivity = ui.groupActivity
  const activityRoom = roster.roomsById[groupActivity?.roomId]
  const activityBot = roster.byId[groupActivity?.botId]
  useRegistry(value => value)
  const useReadFrame = useFrame ?? useDefaultFrame
  const useReadSidebarPref = useSidebarPref ?? useDefaultSidebarPref
  const useReadSettingsShellHeld = useSettingsShellHeld ?? useDefaultFalse
  const useReadUpdate = useUpdate ?? useDefaultNull
  const frameSnap = useReadFrame(value => value)
  const pref = useReadSidebarPref(value => value)
  const updateNotesUrl = useReadUpdate(value => value?.notesUrl ?? null)
  const current = useSessions(list => Object.values(list.byId).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)

  // An open panel follows the conversation in the main view. Only a change of the
  // main view moves it, so opening details for another id (Rename) is not undone.
  const previous = useRef(current)
  useEffect(() => {
    if (previous.current === current) return
    previous.current = current
    if (current) actions.followPanel?.(current)
  }, [current])

  const open = ui.details ? { id: ui.details, view: ui.view ?? 'details', renaming: ui.renaming, tab: ui.tab, side: ui.side, task: ui.task, fileTab: ui.fileTab } : null
  // A panel that no longer fits folds away: its state stays open, it just is not
  // mounted — the usual exit plays and the webview goes with it — until the room
  // returns and it shows again on its own.
  const layout = frameLayout({
    viewport: frameSnap.viewport, sidebarWidth: frameSnap.sidebarWidth,
    pref, drawer: ui.leftDrawer === true,
    panel: open ? { view: open.view, yielded: ui.panelYield === true } : null,
  })
  const shown = open !== null && layout.panel !== 'folded' ? open : null
  const [kept, setKept] = useState(shown)
  useEffect(() => {
    if (shown) { setKept(shown); return undefined }
    const timer = setTimeout(() => setKept(null), reducedMotion() ? 0 : panelLingerMs)
    return () => clearTimeout(timer)
  }, [ui.details, ui.view, ui.renaming, ui.tab, ui.side, ui.task, ui.fileTab, shown === null, panelLingerMs])
  const pane = shown ?? kept

  // The settings shell draws the dialog while DS Bot holds the seat.
  const shellHeld = useReadSettingsShellHeld(value => value)
  const [settings, settingsLeaving] = useLinger(shellHeld ? null : ui.settings, DIALOG_EXIT_MS)
  // The memory dialog shows a Bot's memory or a group chat's.
  const memoryOwner = (id) => {
    const bot = roster.byId[id]
    if (bot) return { id: bot.id, name: bot.name }
    const room = roster.roomsById[id]
    return room ? { id: room.id, name: room.name, group: true } : null
  }
  const [memory, memoryLeaving] = useLinger(ui.memory && memoryOwner(ui.memory) ? ui.memory : null, DIALOG_EXIT_MS)
  const owner = memory ? memoryOwner(memory) : null
  const [menu, menuLeaving] = useLinger(ui.menu, MENU_EXIT_MS)
  const [pageVisible, setPageVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden))
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const sync = () => setPageVisible(!document.hidden)
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [])
  // A Session the Host made a moment ago is not in the shell's list yet: the asked-for
  // Bot fills the conversation area instead of the chat that was there before.
  const opening = openingModel({ pending: ui.pendingOpen ?? null, current, roster })
  const [autoReleaseNotes, setAutoReleaseNotes] = useState(null)
  const [settledClaimVersion, setSettledClaimVersion] = useState(null)
  const claimedVersionRef = useRef(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const rnState = roster.releaseNotes
  const rnCurrent = typeof rnState?.current === 'string' ? rnState.current : null
  const rnPending = Array.isArray(rnState?.pending) ? rnState.pending : []
  // While SettingsShell holds the seat, it renders manual release notes (including in Classic
  // Agent mode where Overlays is unmounted). Overlays still owns post-upgrade auto-pop and
  // handles manual release notes whenever SettingsShell is not mounted.
  const manualReleaseNotes = shellHeld ? null : ui.releaseNotes
  const releaseNotesTarget = manualReleaseNotes ?? autoReleaseNotes
  const [releaseNotesOpen, releaseNotesLeaving] = useLinger(releaseNotesTarget, DIALOG_EXIT_MS)
  const closeReleaseNotes = () => {
    if (manualReleaseNotes) actions.closeReleaseNotes?.()
    else setAutoReleaseNotes(null)
  }

  const [noticeDismissed, setNoticeDismissed] = useState(false)
  const releaseNotesPendingHere = roster.ready === true
    && !roster.readOnly
    && rnCurrent !== null
    && rnPending.length > 0
    && settledClaimVersion !== rnCurrent
    && typeof actions.claimReleaseNotes === 'function'
  const showNotice = roster.ready === true && roster.telemetryPrompt === true && !noticeDismissed
    && !settings && !ui.settings && !ui.signIn && !owner && !ui.newChat && !ui.palette && !ui.inbox && !ui.voice && !ui.exchange && !ui.groupSearch && !ui.shortcuts && !opening
    && !ui.groupActivity && !ui.releaseNotes && !releaseNotesOpen && !releaseNotesTarget && !releaseNotesPendingHere
  const [noticeOpen, noticeLeaving] = useLinger(showNotice ? 'notice' : null, DIALOG_EXIT_MS)

  const canAutoRelease = roster.ready === true
    && !roster.readOnly
    && pageVisible
    && rnCurrent !== null
    && rnPending.length > 0
    && !settings
    && !ui.settings
    && !ui.signIn
    && !owner
    && !ui.newChat
    && !ui.inbox
    && !ui.palette
    && !ui.groupSearch
    && !ui.exchange
    && !ui.groupActivity
    && !ui.voice
    && !ui.shortcuts
    && !opening
    && !noticeOpen
    && !ui.releaseNotes
    && autoReleaseNotes === null
    && claimedVersionRef.current !== rnCurrent
    && typeof actions.claimReleaseNotes === 'function'
  useEffect(() => {
    if (!canAutoRelease) return undefined
    const version = rnCurrent
    // Let the desktop start-window whale handoff glide finish before rising the card.
    const delayMs = globalThis.dsBotApp ? 650 : 0
    let cancelled = false
    let timer = null
    let observer = null
    const stopWait = () => {
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (observer !== null) { observer.disconnect(); observer = null }
    }
    const run = () => {
      if (cancelled || !mountedRef.current || claimedVersionRef.current === version) return
      if (!settingsOwnsKeyboard(null)) {
        // Wait for any active host modal/alertdialog to leave before claiming, so we neither
        // stack over it nor abandon the upgrade notice (or stall TelemetryNotice) once it closes.
        if (observer === null && typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
          observer = new MutationObserver(() => {
            if (!cancelled && settingsOwnsKeyboard(null)) {
              stopWait()
              run()
            }
          })
          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['aria-modal', 'role', 'data-leaving'],
          })
        } else if (observer === null && timer === null) {
          timer = setTimeout(() => { timer = null; run() }, 250)
        }
        return
      }
      stopWait()
      claimedVersionRef.current = version
      // Note: claimReleaseNotes triggers a state pull that clears rnPending before resolving,
      // which re-runs this effect's cleanup. Guard with mountedRef (component unmount only)
      // so the winning claim still opens the dialog after the pull updates roster.releaseNotes.
      void Promise.resolve(actions.claimReleaseNotes(version))
        .then((result) => {
          if (!mountedRef.current) return
          setSettledClaimVersion(version)
          if (result?.claimed === true) {
            setAutoReleaseNotes({ mode: 'auto', current: version })
          }
        })
        .catch(() => {
          if (mountedRef.current) setSettledClaimVersion(version)
        })
    }
    if (delayMs === 0) {
      run()
    } else {
      timer = setTimeout(() => { timer = null; run() }, delayMs)
    }
    return () => {
      cancelled = true
      stopWait()
    }
  }, [canAutoRelease, rnCurrent, actions])

  const paletteToken = ui.palette?.token
  const groupSearchToken = ui.groupSearch?.token

  return {
    roster,
    ui,
    groupActivity,
    activityRoom,
    activityBot,
    updateNotesUrl,
    layout,
    shown,
    pane,
    settings,
    settingsLeaving,
    owner,
    memoryLeaving,
    menu,
    menuLeaving,
    opening,
    rnCurrent,
    releaseNotesOpen,
    releaseNotesLeaving,
    closeReleaseNotes,
    noticeOpen,
    noticeLeaving,
    dismissNotice: () => setNoticeDismissed(true),
    paletteToken,
    groupSearchToken,
  }
}
