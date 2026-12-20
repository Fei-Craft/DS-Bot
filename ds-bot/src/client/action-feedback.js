// Shared desktop action-feedback helper.
// Normalizes host/client errors through `hostText`, treats boolean `false`
// results as failures when requested, and feeds `ErrorToast` even from
// components that do not receive `actions`.
import {
  clearActionFeedback,
  dismissActionFeedback,
  getActionFeedbackSnapshot,
  publishActionFeedback,
  subscribeActionFeedback,
} from './error-toast.js'
import { hostText, t } from './i18n.js'

export {
  clearActionFeedback,
  dismissActionFeedback,
  getActionFeedbackSnapshot,
  publishActionFeedback,
  subscribeActionFeedback,
}

export function normalizeDesktopError(failure, fallback = '') {
  const raw = (typeof failure === 'string'
    ? failure
    : typeof failure?.message === 'string'
      ? failure.message
      : failure == null ? '' : String(failure)).trim()
  const out = raw && raw !== '[object Object]' ? hostText(raw) : ''
  return (typeof out === 'string' && out.trim())
    || (typeof fallback === 'string' && fallback.trim())
    || t('Something went wrong. Please check your network connection and try again.')
}

export function reportDesktopActionError(failure, { actions, where = 'action', fallback, action = null } = {}) {
  const text = normalizeDesktopError(failure, fallback)
  if (action === null && typeof actions?.reportError === 'function') actions.reportError(new Error(text), where)
  else publishActionFeedback({ text, tone: 'error', action })
  return text
}

export async function runDesktopAction(fn, opts = {}) {
  const { falseAsError = true, onError } = opts
  const fail = (err) => {
    const error = reportDesktopActionError(err, opts)
    onError?.(error, err)
    return { ok: false, error }
  }
  try {
    const value = await Promise.resolve().then(fn)
    return falseAsError && value === false ? fail(null) : { ok: true, value }
  } catch (err) {
    return fail(err)
  }
}
