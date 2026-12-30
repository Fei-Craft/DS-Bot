// Shared desktop action-feedback helper.
// Normalizes host/client errors through `hostText`, treats boolean `false`
// results as failures when requested, and routes global toasts through the
// single `team-core` `ui.toast` channel (or skips global toasts via `silentToast`
// when the caller renders an inline error).
import { markNoted, noteClientError } from './diagnostics.js'
import { reportGlobalToastError, suppressDefaultToastAction } from './error-toast.js'
import { hostText, t } from './i18n.js'

export { suppressDefaultToastAction }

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

export function reportDesktopActionError(failure, { actions, where = 'action', fallback, action = null, persistent = false, silentToast = false, note = true } = {}) {
  const text = normalizeDesktopError(failure, fallback)
  const logged = typeof failure === 'string' ? (failure.trim() || text) : (failure ?? text)
  if (note !== false) noteClientError(where, logged)
  if (!silentToast) {
    const opts = {
      ...(persistent ? { persistent: true } : {}),
      ...(typeof action?.run === 'function' || action === false ? { action } : {}),
    }
    const hasOpts = Object.keys(opts).length > 0
    const toastError = note !== false && failure instanceof Error && failure.message === text
      ? failure
      : markNoted(new Error(text))
    if (typeof actions?.reportError === 'function') actions.reportError(toastError, where, hasOpts ? opts : undefined)
    else reportGlobalToastError(toastError, where, hasOpts ? opts : undefined)
  }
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
