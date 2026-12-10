// Desktop-only lazy wrapper for turn-error.js (~20 KB): keeps lightweight pure helpers
// (`failureFacts`, `retryShownForFailure`) synchronous while splitting `FailureCell` UI
// into an on-demand chunk loaded only when a turn actually fails.
import { createElement as h, Suspense } from 'react'
import { isAuthLikeFailure, knownFailure } from '../../../../ds-bot/src/client/diagnostics.js'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const SIGNED_OUT = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
const CREDENTIAL_CODES = new Set([...KEY_CODES, ...SIGNED_OUT])
const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'

export const retryShown = (code, blocked) => code !== INPUT_CONTENT_BLOCKED && (!CREDENTIAL_CODES.has(code) || blocked === undefined)

export function blockedForFailure(bot, code, sessionId) {
  const blocked = bot?.blocked
  return blocked != null && blocked.code === code && (blocked.sessionId === undefined || blocked.sessionId === sessionId)
    ? blocked : undefined
}

export function retryShownForFailure(bot, code, sessionId) {
  const blocked = CREDENTIAL_CODES.has(code) && bot?.blocked?.code === code ? bot.blocked : blockedForFailure(bot, code, sessionId)
  return retryShown(code, blocked)
}

export function failureFacts(data, blocked) {
  const facts = []
  if (data.code) facts.push(['Code', t('Code'), data.code])
  const status = data.status ?? blocked?.status
  if (status !== undefined) facts.push(['HTTP status', t('HTTP status'), String(status)])
  const requestId = data.requestId ?? blocked?.requestId
  if (requestId) facts.push(['Request ID', t('Request ID'), requestId])
  if (!isAuthLikeFailure(data.code, status) && data.message) facts.push(['Message', t('Provider message'), data.message])
  return facts
}

export function failureText(code) {
  return knownFailure(code) ?? t('This turn failed.')
}

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/turn-error.js'),
  /\/turn-error(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyFailureCell = createRetryableLazy(loadMod, m => m.FailureCell)

export function FailureCell(props) {
  return h(Suspense, { fallback: null }, h(LazyFailureCell, props))
}
