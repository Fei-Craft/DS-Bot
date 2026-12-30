// Lightweight global error toast for actions that fail away from any form
// (menus, the command palette). Kept separate from `feedback.js` so the desktop
// entry never lazy-loads or suspends error notifications while FeedbackPage stays lazy.
import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'

const TOAST_MS = 6000

// Ordered stack of mounted toast sinks registered by ErrorToast so components
// without an `actions` prop (such as ImageLightbox) still route into the sole
// `team-core` `ui.toast` store even if multiple ErrorToast roots unmount out of order.
const mountedToastSinks = []
let defaultCtaSuppressCount = 0
const defaultCtaListeners = new Set()

const subscribeDefaultCtaSuppressed = (listener) => {
  defaultCtaListeners.add(listener)
  return () => { defaultCtaListeners.delete(listener) }
}
const isDefaultCtaSuppressed = () => defaultCtaSuppressCount > 0

export function suppressDefaultToastAction() {
  defaultCtaSuppressCount += 1
  for (const listener of defaultCtaListeners) listener()
  let active = true
  return () => {
    if (!active) return
    active = false
    defaultCtaSuppressCount = Math.max(0, defaultCtaSuppressCount - 1)
    for (const listener of defaultCtaListeners) listener()
  }
}

export function reportGlobalToastError(error, where = 'action', options) {
  const active = mountedToastSinks[mountedToastSinks.length - 1]?.actions
  if (typeof active?.reportError === 'function') {
    active.reportError(error, where, options)
    return true
  }
  return false
}

// One failure at a time, bottom center; a newer one replaces it.
// Transient toasts auto-dismiss after 6s (pausing on hover/focus); toasts marked
// `persistent: true` or carrying an explicit interactive `action` stay visible
// until dismissed or acted on.
export function ErrorToast({ useUi, actions }) {
  const toast = useUi(state => state.toast)

  useEffect(() => {
    if (typeof actions?.reportError !== 'function') return undefined
    const entry = { actions }
    mountedToastSinks.push(entry)
    return () => {
      const idx = mountedToastSinks.lastIndexOf(entry)
      if (idx !== -1) mountedToastSinks.splice(idx, 1)
    }
  }, [actions])

  const [leaving, setLeaving] = useState(false)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    setLeaving(false)
    setPaused(false)
  }, [toast?.token])

  const tone = toast?.tone ?? 'error'
  const isError = tone === 'error'
  const persistent = toast?.persistent === true || typeof toast?.action?.run === 'function'

  useEffect(() => {
    if (!toast || (!leaving && (persistent || paused))) return undefined
    const timer = setTimeout(
      leaving ? () => actions?.dismissToast?.(toast.token) : () => setLeaving(true),
      leaving ? 190 : TOAST_MS,
    )
    return () => clearTimeout(timer)
  }, [toast?.token, persistent, paused, leaving, actions])
  const defaultCtaSuppressed = useSyncExternalStore(subscribeDefaultCtaSuppressed, isDefaultCtaSuppressed, () => false)
  if (!toast) return null
  const pause = () => setPaused(true)
  const resume = () => setPaused(false)
  const cta = typeof toast.action?.run === 'function'
    ? [toast.action.label, toast.action.run]
    : toast.action !== false && !defaultCtaSuppressed && isError && typeof actions?.openSettings === 'function'
      ? [t('Details'), () => actions.openSettings('feedback')]
      : null
  return h('div', {
    className: 'bt-toast',
    role: isError ? 'alert' : 'status',
    'data-tone': isError ? undefined : tone,
    'data-leaving': leaving || undefined,
    onMouseEnter: pause,
    onMouseLeave: resume,
    onFocus: pause,
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) resume() },
  },
    h('span', { className: 'bt-toast-text' }, toast.text),
    cta ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { actions?.dismissToast?.(toast.token); cta[1]() } }, cta[0]) : null,
    h('button', { type: 'button', className: 'bt-icon-btn bt-toast-close', 'aria-label': t('Dismiss'), onClick: () => setLeaving(true) }, h(CloseIcon)))
}
