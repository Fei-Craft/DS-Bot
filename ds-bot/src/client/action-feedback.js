// Shared desktop action-feedback helper and module-level toast store.
// Normalizes host/client errors through `hostText`, treats boolean `false`
// results as failures when requested, and feeds `ErrorToast` even from
// components that do not receive `actions`.
import { useCallback, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'

let currentFeedback = null
let lastToken = 0
const listeners = new Set()

function emitFeedback() {
  for (const listener of listeners) listener()
}

function nextToken() {
  lastToken = Math.max(Date.now(), lastToken + 1)
  return lastToken
}

export function getActionFeedbackSnapshot() {
  return currentFeedback
}

export function subscribeActionFeedback(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function publishActionFeedback({ text, tone = 'error', action = null }) {
  const message = typeof text === 'string' ? text.trim() : ''
  if (message === '') return 0
  const token = nextToken()
  currentFeedback = {
    token,
    text: message,
    ...(tone ? { tone } : {}),
    ...(action && typeof action.run === 'function' ? { action } : {}),
  }
  emitFeedback()
  return token
}

export function dismissActionFeedback(token) {
  if (!currentFeedback) return
  if (token !== undefined && currentFeedback.token !== token) return
  currentFeedback = null
  emitFeedback()
}

export function clearActionFeedback() {
  if (!currentFeedback) return
  currentFeedback = null
  emitFeedback()
}

export function normalizeDesktopError(failure, fallback = '') {
  const raw = typeof failure === 'string'
    ? failure
    : (typeof failure?.message === 'string' ? failure.message : (failure != null ? String(failure) : ''))
  const normalized = raw.trim() !== '' && raw.trim() !== '[object Object]' ? hostText(raw.trim()) : ''
  if (typeof normalized === 'string' && normalized.trim() !== '') return normalized.trim()
  if (typeof fallback === 'string' && fallback.trim() !== '') return fallback.trim()
  return t('Something went wrong. Please check your network connection and try again.')
}

export function reportDesktopActionError(failure, { actions = null, where = 'action', fallback = '', action = null } = {}) {
  const text = normalizeDesktopError(failure, fallback)
  if (action === null && typeof actions?.reportError === 'function') {
    actions.reportError(new Error(text), where)
  } else {
    publishActionFeedback({ text, tone: 'error', action })
  }
  return text
}

export async function runDesktopAction(fn, options = {}) {
  const {
    actions = null,
    where = 'action',
    fallback = '',
    falseAsError = true,
    onError = null,
    action = null,
  } = options
  try {
    const value = await Promise.resolve().then(fn)
    if (falseAsError && value === false) {
      const text = reportDesktopActionError(null, { actions, where, fallback, action })
      onError?.(text, null)
      return { ok: false, error: text }
    }
    return { ok: true, value }
  } catch (failure) {
    const text = reportDesktopActionError(failure, { actions, where, fallback, action })
    onError?.(text, failure)
    return { ok: false, error: text }
  }
}

export function useDesktopAction(defaults = {}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inflight = useRef(false)
  const defaultsRef = useRef(defaults)
  defaultsRef.current = defaults

  const clearError = useCallback(() => { setError('') }, [])

  const run = useCallback(async (fn, overrides = {}) => {
    const opts = { ...defaultsRef.current, ...overrides }
    if (opts.dedupe !== false && inflight.current) return { ok: false, skipped: true }
    inflight.current = true
    setBusy(true)
    setError('')
    try {
      const result = await runDesktopAction(fn, {
        ...opts,
        onError: (text, failure) => {
          setError(text)
          opts.onError?.(text, failure)
        },
      })
      return result
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }, [])

  return { run, busy, error, clearError }
}
