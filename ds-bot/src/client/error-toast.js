// Lightweight global error toast for actions that fail away from any form
// (menus, the command palette). Kept separate from `feedback.js` so the desktop
// entry never lazy-loads or suspends error notifications while FeedbackPage stays lazy.
import { createElement as h, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'

const TOAST_MS = 6000

let currentFeedback = null
let lastFeedbackToken = 0
const feedbackListeners = new Set()
const emitFeedback = () => { for (const fn of feedbackListeners) fn() }

export const getActionFeedbackSnapshot = () => currentFeedback
export const subscribeActionFeedback = (fn) => (feedbackListeners.add(fn), () => { feedbackListeners.delete(fn) })

export function publishActionFeedback({ text, tone = 'error', action = null }) {
  const msg = typeof text === 'string' ? text.trim() : ''
  if (!msg) return 0
  currentFeedback = {
    token: (lastFeedbackToken = Math.max(Date.now(), lastFeedbackToken + 1)),
    text: msg,
    ...(tone && { tone }),
    ...(typeof action?.run === 'function' && { action }),
  }
  emitFeedback()
  return currentFeedback.token
}

export function dismissActionFeedback(token) {
  if (currentFeedback && (token === undefined || currentFeedback.token === token)) {
    currentFeedback = null
    emitFeedback()
  }
}

export const clearActionFeedback = () => dismissActionFeedback()

// One failure at a time, bottom center; a newer one replaces it.
// Non-blocking notices auto-dismiss; error alerts stay visible until dismissed or retried.
export function ErrorToast({ useUi, actions }) {
  const uiToast = useUi(state => state.toast)
  const [localToast, setLocalToast] = useState(getActionFeedbackSnapshot)
  useEffect(() => {
    const sync = () => setLocalToast(currentFeedback)
    sync()
    return subscribeActionFeedback(sync)
  }, [])

  // Both team-core/actions.js (reportError/notice) and action-feedback.js issue
  // epoch-ms (Date.now()) tokens, so comparing tokens selects the most recent toast.
  const isLocal = Boolean(localToast) && (!uiToast || (localToast.token ?? 0) > (uiToast.token ?? 0))
  const toast = isLocal ? localToast : uiToast
  const dismissNow = (token) => (isLocal ? dismissActionFeedback(token) : actions?.dismissToast?.(token))

  const [leaving, setLeaving] = useState(false)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (toast) { setLeaving(false); setPaused(false) }
  }, [toast?.token])

  const tone = toast?.tone ?? 'error'
  const isError = tone === 'error'

  useEffect(() => {
    if (!toast || (!leaving && (isError || paused))) return undefined
    const timer = setTimeout(
      leaving ? () => dismissNow(toast.token) : () => setLeaving(true),
      leaving ? 190 : TOAST_MS,
    )
    return () => clearTimeout(timer)
  }, [toast?.token, isError, paused, leaving, isLocal])
  if (!toast) return null
  const pause = () => setPaused(true)
  const resume = () => setPaused(false)
  const cta = typeof toast.action?.run === 'function'
    ? [toast.action.label, toast.action.run]
    : isError && typeof actions?.openSettings === 'function'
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
    cta ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { dismissNow(toast.token); cta[1]() } }, cta[0]) : null,
    h('button', { type: 'button', className: 'bt-icon-btn bt-toast-close', 'aria-label': t('Dismiss'), onClick: () => setLeaving(true) }, h(CloseIcon)))
}
