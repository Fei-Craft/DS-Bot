// Lazy-shared desktop DeepSeek sign-in URL, reconciliation, and single-open helpers.
// Imported only by lazy sign-in surfaces (Settings → Account, DesktopDeepSeekSignInModal)
// and loaded on demand by desktop account mutations so cold start stays minimal.
import { accountBus, isTerminalPhase, trackAttemptId } from './deepseek-account-bus.js'

const SAFE_EXTERNAL_URL = /^https?:\/\//i
const safeExternalUrl = value => (typeof value === 'string' && SAFE_EXTERNAL_URL.test(value.trim()) ? value.trim() : null)
const ACTIVE = /^(initializing|waiting-browser|exchanging|committing)$/

export const getDesktopAccountState = () => accountBus.state
export const isActivePhase = phase => ACTIVE.test(phase ?? '')

export function isStartObsolete(tok, reply) {
  const repId = reply?.view?.attempt?.id ?? null
  const curId = accountBus.state?.view?.attempt?.id ?? null
  return reply?.superseded === true
    || accountBus.epoch !== tok.epoch
    || accountBus.startSeq !== tok.seq
    || Boolean(repId && accountBus.sup.has(repId))
    || Boolean(curId && curId !== tok.preId && curId !== repId)
}

export function isMutationObsolete(epoch, targetId, reply) {
  if (accountBus.epoch !== epoch) return true
  const curView = accountBus.state?.view
  const cur = curView?.attempt
  if (targetId !== undefined) {
    if (curView?.status === 'credential-stored' || (cur?.id && cur.id !== targetId)) return true
    const rep = reply?.view?.attempt
    if (rep?.id && rep.id !== targetId) return true
    return Boolean(cur?.id === targetId && isTerminalPhase(cur.phase) && (!rep || rep.phase !== cur.phase))
  }
  return Boolean(cur?.id && (curView?.status !== 'credential-stored' || ACTIVE.test(cur.phase)))
}

export function reconcileMut(startEpoch, targetId, reply, applyReply, refresh, bump, applyMeta) {
  bump()
  if (!isMutationObsolete(startEpoch, targetId, reply)) applyReply(reply, applyMeta)
  else void refresh()
  return reply
}

export function currentColorScheme() {
  return typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true ? 'dark' : 'light'
}

export function authorizeUrlWithTheme(authorizeUrl, colorScheme = currentColorScheme()) {
  const safe = safeExternalUrl(authorizeUrl)
  if (!safe) return null
  try {
    const url = new URL(safe)
    url.searchParams.set('theme', colorScheme === 'dark' ? 'dark' : 'light')
    return url.href
  } catch {
    return null
  }
}

export function isDesktopAttemptSuppressed(attemptId) {
  return typeof attemptId === 'string' && attemptId !== '' && accountBus.sup.has(attemptId)
}

export function setPendingDesktopAutoOpen(attemptId) {
  if (
    typeof attemptId === 'string'
    && attemptId !== ''
    && !accountBus.sup.has(attemptId)
    && !accountBus.opened.has(attemptId)
  ) {
    accountBus.pending = attemptId
  } else {
    accountBus.pending = null
  }
}

export function clearPendingDesktopAutoOpen(attemptId) {
  if (attemptId === undefined || accountBus.pending === attemptId) {
    accountBus.pending = null
  }
}

export function isEligibleAutoOpenView(view, expectedAttemptId) {
  if (!view || view.status === 'credential-stored') return false
  const att = view.attempt
  if (!att || typeof att.id !== 'string' || att.id === '' || att.phase !== 'waiting-browser') return false
  if (expectedAttemptId !== undefined && att.id !== expectedAttemptId) return false
  return typeof att.authorizeUrl === 'string' && att.authorizeUrl.trim() !== ''
}

export function claimDesktopAttemptAutoOpen(attemptId, rawUrl) {
  const url = authorizeUrlWithTheme(rawUrl)
  if (!url || typeof window === 'undefined') return false
  if (typeof attemptId === 'string' && attemptId !== '') {
    if (accountBus.pending === attemptId) accountBus.pending = null
    if (accountBus.sup.has(attemptId) || accountBus.opened.has(attemptId)) {
      return false
    }
    trackAttemptId(accountBus.opened, attemptId)
  }
  window.open?.(url, '_blank', 'noopener,noreferrer')
  return true
}

export function syncPendingDesktopAutoOpen(view) {
  const pendingId = accountBus.pending
  if (!pendingId) return false
  const att = view?.attempt ?? null
  if (
    view?.status === 'credential-stored'
    || !att
    || att.id !== pendingId
    || accountBus.sup.has(att.id)
  ) {
    accountBus.pending = null
    return false
  }
  if (isEligibleAutoOpenView(view, pendingId)) {
    accountBus.pending = null
    return claimDesktopAttemptAutoOpen(att.id, att.authorizeUrl)
  }
  if (!isActivePhase(att.phase)) {
    accountBus.pending = null
  }
  return false
}
