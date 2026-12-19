// Lightweight global error toast for actions that fail away from any form
// (menus, the command palette). Kept separate from `feedback.js` so the desktop
// entry never lazy-loads or suspends error notifications while FeedbackPage stays lazy.
import { createElement as h, useEffect, useState } from 'react'
import { dismissActionFeedback, getActionFeedbackSnapshot, subscribeActionFeedback } from './action-feedback.js'
export { runDesktopAction } from './action-feedback.js'
import { t } from './i18n.js'
import { CloseIcon } from './icons.js'

const TOAST_MS = 6000

// One failure at a time, bottom center; a newer one replaces it.
// Non-blocking notices auto-dismiss; error alerts stay visible until dismissed or retried.
export function ErrorToast({ useUi, actions }) {
  const uiToast = useUi(state => state.toast)
  const [localToast, setLocalToast] = useState(getActionFeedbackSnapshot)
  useEffect(() => {
    setLocalToast(getActionFeedbackSnapshot())
    return subscribeActionFeedback(() => setLocalToast(getActionFeedbackSnapshot()))
  }, [])

  // Both team-core/actions.js (reportError/notice) and action-feedback.js issue
  // epoch-ms (Date.now()) tokens, so comparing tokens selects the most recent toast.
  const isLocal = Boolean(localToast) && (!uiToast || (localToast.token ?? 0) > (uiToast.token ?? 0))
  const toast = isLocal ? localToast : uiToast
  const dismissNow = (token) => {
    if (isLocal) dismissActionFeedback(token)
    else actions?.dismissToast?.(token)
  }

  const [leaving, setLeaving] = useState(false)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (!toast) return undefined
    setLeaving(false)
    setPaused(false)
    return undefined
  }, [toast?.token])

  const tone = toast?.tone ?? 'error'
  const isError = tone === 'error'

  useEffect(() => {
    if (!toast || isError || paused || leaving) return undefined
    const fade = setTimeout(() => setLeaving(true), TOAST_MS)
    return () => clearTimeout(fade)
  }, [toast?.token, isError, paused, leaving])
  useEffect(() => {
    if (!toast || !leaving) return undefined
    const gone = setTimeout(() => dismissNow(toast.token), 190)
    return () => clearTimeout(gone)
  }, [toast?.token, leaving, isLocal])
  if (!toast) return null
  return h('div', {
    className: 'bt-toast',
    role: isError ? 'alert' : 'status',
    'data-tone': isError ? undefined : tone,
    'data-leaving': leaving || undefined,
    onMouseEnter: () => setPaused(true),
    onMouseLeave: () => setPaused(false),
    onFocus: () => setPaused(true),
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false) },
  },
    h('span', { className: 'bt-toast-text' }, toast.text),
    toast.action && typeof toast.action.run === 'function'
      ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { dismissNow(toast.token); toast.action.run() } }, toast.action.label)
      : isError && typeof actions?.openSettings === 'function'
        ? h('button', { type: 'button', className: 'bt-toast-link', onClick: () => { dismissNow(toast.token); actions.openSettings('feedback') } }, t('Details'))
        : null,
    h('button', { type: 'button', className: 'bt-icon-btn bt-toast-close', 'aria-label': t('Dismiss'), onClick: () => setLeaving(true) }, h(CloseIcon)))
}
