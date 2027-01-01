// DeepSeek account sign-in dialog split from deepseek-account.js so cold start never
// parses modal UI and clipboard helpers until the user opens DeepSeek sign-in.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CloseIcon, CopyIcon } from '../../../ds-bot/src/client/icons.js'
import { Dialog } from '../../../ds-bot/src/client/ui/dialog.js'
import { accountBus, hasNewerStart, suppressAttempt, trackAttemptId } from './deepseek-account-bus.js'
import {
  authorizeUrlWithTheme,
  claimDesktopAttemptAutoOpen,
  clearPendingDesktopAutoOpen,
  isActivePhase,
  isDesktopAttemptSuppressed,
  isEligibleAutoOpenView,
  setPendingDesktopAutoOpen,
  syncPendingDesktopAutoOpen,
} from './deepseek-account-open.js'

const SIGNIN_INIT_POLL_MS = 300
const SIGNIN_POLL_MS = 2000
const IN_FLIGHT_PHASES = new Set(['initializing', 'waiting-browser', 'exchanging', 'committing'])

async function copyTextToClipboard(text) {
  const value = String(text ?? '')
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch { /* fall through to execCommand */ }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !document.body) return false
  const area = document.createElement('textarea')
  area.value = value
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const previous = document.activeElement
  area.focus()
  area.select()
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  area.remove()
  if (typeof HTMLElement !== 'undefined' && previous instanceof HTMLElement) previous.focus()
  return ok
}

export function DesktopDeepSeekSignInModal({ useAccount, refresh, startSignIn, cancelSignIn, complete, useApiKey: openApiKey, leaving = false }) {
  const state = useAccount(value => value)
  const view = state?.view ?? null
  const attempt = view?.attempt ?? null
  const signedIn = view?.status === 'credential-stored'
  const phase = attempt?.phase
  const signingIn = Boolean(attempt && IN_FLIGHT_PHASES.has(phase))
  const committing = phase === 'committing'
  const authorizeUrl = authorizeUrlWithTheme(attempt?.authorizeUrl)
  const [starting, setStarting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const [copyState, setCopyState] = useState('')
  const copyTimer = useRef(0)
  const closeRef = useRef(null)
  const mountedRef = useRef(true)
  const leavingRef = useRef(leaving)
  leavingRef.current = leaving
  const signedInRef = useRef(signedIn)
  signedInRef.current = signedIn
  const committingRef = useRef(committing)
  committingRef.current = committing
  const intentGenRef = useRef(0)
  const ownAttemptIdRef = useRef(null)
  const ownStartSeqRef = useRef(0)
  const seenStartSeqRef = useRef(accountBus.startSeq)

  const abandonAttempt = useCallback((explicitId = null) => {
    const busView = accountBus.state?.view
    const liveAttempt = busView?.attempt ?? null
    const liveActive = Boolean(liveAttempt?.id && busView?.status !== 'credential-stored' && isActivePhase(liveAttempt.phase))
    const ownId = ownAttemptIdRef.current
    const stillOwns = ownStartSeqRef.current !== 0 && !hasNewerStart(ownStartSeqRef.current)
    ownAttemptIdRef.current = null
    ownStartSeqRef.current = 0
    if (ownId && stillOwns) clearPendingDesktopAutoOpen(ownId)
    if (committingRef.current || signedInRef.current) return false
    const targetId = explicitId ?? (stillOwns && ownId && liveActive && liveAttempt.id === ownId ? ownId : null)
    if (!targetId || accountBus.can.has(targetId)) return false
    suppressAttempt(targetId)
    trackAttemptId(accountBus.can, targetId)
    void cancelSignIn(targetId).catch(() => {})
    return true
  }, [cancelSignIn])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      intentGenRef.current += 1
      abandonAttempt()
      clearTimeout(copyTimer.current)
    }
  }, [abandonAttempt])

  useEffect(() => { setCopyState('') }, [attempt?.id, attempt?.authorizeUrl])

  const prevAttemptIdRef = useRef(attempt?.id ?? null)
  useEffect(() => {
    const nextId = attempt?.id ?? null
    if (nextId && nextId !== prevAttemptIdRef.current && isActivePhase(attempt?.phase)) {
      setError('')
    }
    prevAttemptIdRef.current = nextId
  }, [attempt?.id, attempt?.phase])

  const dismiss = useCallback(() => {
    if (committing) return
    intentGenRef.current += 1
    const takenOver = hasNewerStart(seenStartSeqRef.current)
    abandonAttempt(!takenOver && signingIn && attempt?.id ? attempt.id : null)
    complete()
  }, [committing, signingIn, attempt?.id, abandonAttempt, complete])
  useEffect(() => {
    if (leaving) return
    void refresh().catch(() => {})
  }, [refresh, leaving])

  useEffect(() => {
    if (leaving || !signedIn) return
    intentGenRef.current += 1
    ownAttemptIdRef.current = null
    ownStartSeqRef.current = 0
    complete()
  }, [signedIn, complete, leaving])

  useEffect(() => {
    if (leaving) {
      intentGenRef.current += 1
      abandonAttempt()
      return
    }
    syncPendingDesktopAutoOpen(view)
  }, [leaving, view, abandonAttempt])

  const pollMs = phase === 'initializing' ? SIGNIN_INIT_POLL_MS : SIGNIN_POLL_MS
  useEffect(() => {
    if (leaving || !signingIn) return undefined
    const timer = setInterval(() => {
      void refresh().catch(() => {})
    }, pollMs)
    return () => clearInterval(timer)
  }, [signingIn, pollMs, refresh, leaving])

  const begin = useCallback(async () => {
    if (starting || cancelling || leavingRef.current) return
    const gen = ++intentGenRef.current
    const isIntentValid = () => mountedRef.current && !leavingRef.current && gen === intentGenRef.current
    const applyStartReply = (next, startSeq) => {
      if (!isIntentValid()) return
      if (next?.available === false) {
        setError(t('Account management is not available on this host.'))
        return
      }
      const nextView = next?.view ?? null
      const nextAttempt = nextView?.attempt ?? null
      if (!nextView || nextView.status === 'credential-stored' || !nextAttempt || isDesktopAttemptSuppressed(nextAttempt.id)) return
      if (nextAttempt.id && isActivePhase(nextAttempt.phase)) {
        ownAttemptIdRef.current = nextAttempt.id
        ownStartSeqRef.current = startSeq
      }
      if (isEligibleAutoOpenView(nextView, nextAttempt.id)) {
        claimDesktopAttemptAutoOpen(nextAttempt.id, nextAttempt.authorizeUrl)
      } else if (nextAttempt.id && (nextAttempt.phase === 'initializing' || nextAttempt.phase === 'waiting-browser')) {
        setPendingDesktopAutoOpen(nextAttempt.id)
      }
    }
    setStarting(true)
    setError('')
    ownAttemptIdRef.current = null
    ownStartSeqRef.current = 0
    const prevWinSeq = accountBus.winSeq
    try {
      let startSeq = 0
      const startPromise = startSignIn({
        isIntentValid,
        onPromote: promoted => applyStartReply(promoted, startSeq),
      })
      startSeq = accountBus.startSeq
      ownStartSeqRef.current = startSeq
      seenStartSeqRef.current = startSeq
      const next = await startPromise
      if (!isIntentValid()) return
      if (next?.stale || next?.superseded) return
      applyStartReply(next, startSeq)
    } catch (failure) {
      if (isIntentValid() && accountBus.winSeq <= prevWinSeq) {
        setError(hostText(failure?.message ?? String(failure)))
      }
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }, [starting, cancelling, startSignIn])

  const cancel = useCallback(async () => {
    if (committing || cancelling) return
    intentGenRef.current += 1
    const attemptId = attempt?.id
    if (starting || !attemptId) {
      const stillOwns = ownStartSeqRef.current !== 0 && !hasNewerStart(ownStartSeqRef.current)
      abandonAttempt(signingIn && attemptId && (stillOwns || !starting) ? attemptId : null)
      complete()
      return
    }
    ownAttemptIdRef.current = null
    ownStartSeqRef.current = 0
    clearPendingDesktopAutoOpen(attemptId)
    suppressAttempt(attemptId)
    trackAttemptId(accountBus.can, attemptId)
    setCancelling(true)
    setError('')
    try {
      await cancelSignIn(attemptId)
    } catch (failure) {
      if (mountedRef.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mountedRef.current) setCancelling(false)
    }
  }, [attempt?.id, signingIn, starting, cancelling, committing, abandonAttempt, cancelSignIn, complete])

  const switchToApiKey = useCallback(() => {
    if (committing || typeof openApiKey !== 'function') return
    intentGenRef.current += 1
    const takenOver = hasNewerStart(seenStartSeqRef.current)
    abandonAttempt(!takenOver && signingIn && attempt?.id ? attempt.id : null)
    openApiKey()
  }, [committing, signingIn, attempt?.id, abandonAttempt, openApiKey])

  const copyLink = useCallback(async () => {
    if (!authorizeUrl) return
    const ok = await copyTextToClipboard(authorizeUrl)
    if (!mountedRef.current) return
    setCopyState(ok ? 'copied' : 'failed')
    clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      if (mountedRef.current) setCopyState('')
    }, 2000)
  }, [authorizeUrl])

  const phaseStatus = phase === 'initializing'
    ? t('Starting sign in…')
    : phase === 'waiting-browser'
      ? t('Continue in your browser')
      : (phase === 'exchanging' || phase === 'committing')
        ? t('Completing sign in…')
        : ''
  const failureMessage = error
    || (phase === 'expired' ? t('Sign in expired. Try again.') : '')
    || (phase === 'failed'
      ? (attempt?.errorCode === 'no-response'
        ? t('Something went wrong. Please check your network connection and try again.')
        : (attempt?.error ? hostText(String(attempt.error)) : t('Could not sign in')))
      : '')
  const copyLabel = copyState === 'copied'
    ? t('Link copied')
    : copyState === 'failed'
      ? t('Copy failed')
      : t('Copy sign-in link')

  return h(Dialog, {
    open: true,
    leaving,
    as: 'section',
    size: 'sm',
    portal: true,
    focusTrap: true,
    initialFocusRef: closeRef,
    label: t('Sign in to DeepSeek'),
    variant: 'modal',
    scrim: 'blur',
    className: 'dsb-signin-dialog',
    onClose: dismiss,
    header: h('div', { className: 'dsb-signin-head' },
      h('h2', { className: 'dsb-signin-title' }, t('Sign in to DeepSeek')),
      h('button', {
        ref: closeRef,
        type: 'button',
        className: 'bt-icon-btn',
        disabled: committing,
        'aria-label': t('Close'),
        title: t('Close'),
        onClick: dismiss,
      }, h(CloseIcon))),
  },
  h('div', { className: 'dsb-signin-body' },
    signingIn
      ? h('p', { className: 'dsb-signin-note', role: 'status' }, phaseStatus || t('Complete sign-in in your browser'))
      : null,
    failureMessage
      ? h('p', { className: 'bt-error', role: 'alert' }, failureMessage)
      : null),
  h('div', { className: 'dsb-signin-foot' },
    typeof openApiKey === 'function'
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: committing, onClick: switchToApiKey }, t('Enter a DeepSeek API key'))
      : null,
    h('div', { className: 'dsb-signin-actions' },
      signingIn
        ? [
            authorizeUrl ? h('button', { key: 'copy', type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-copy-signin-link': '', onClick: () => { void copyLink() } }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), copyLabel) : null,
            authorizeUrl ? h('a', { key: 'open', className: 'bt-soft bt-soft-sm dsb-engine-link', href: authorizeUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in')) : null,
            h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: cancelling || committing, onClick: () => { void cancel() } }, t('Cancel')),
          ]
        : [
            h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', disabled: committing, onClick: dismiss }, t('Cancel')),
            h('button', { key: 'go', type: 'button', className: 'bt-send bt-soft-sm', disabled: starting || cancelling, onClick: () => { void begin() } }, starting ? t('Waiting for sign-in…') : (failureMessage ? t('Try again') : t('Sign in'))),
          ])))
}
