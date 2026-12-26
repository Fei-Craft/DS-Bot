// Pure turn-failure classification, retry visibility, and copy helpers shared by
// turn-error.js and the desktop lazy wrapper (single source of truth, zero UI imports).
import { isAuthLikeFailure } from './diagnostics.js'
import { t } from './i18n.js'

export { failureText } from './turn-error-text.js'

export const SIGNED_OUT = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
// Failures of an API key route; the account route never has them.
export const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
// Until the credentials change the host keeps these on the Bot, and a retry would fail
// the same way, so Retry waits for the fix.
export const CREDENTIAL_CODES = new Set([...KEY_CODES, ...SIGNED_OUT])
export const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'
export const REQUEST_TOO_LARGE = 'REQUEST_TOO_LARGE'
export const TOOL_HISTORY_INVALID = 'TOOL_HISTORY_INVALID'

export const retryShown = (code, blocked) => code !== INPUT_CONTENT_BLOCKED && (!CREDENTIAL_CODES.has(code) || blocked === undefined)

// What Technical details lists, and copies in English for a report.
export function failureFacts(data, blocked) {
  const facts = []
  if (data.code) facts.push(['Code', t('Code'), data.code])
  const status = data.status ?? blocked?.status
  if (status !== undefined) facts.push(['HTTP status', t('HTTP status'), String(status)])
  const requestId = data.requestId ?? blocked?.requestId
  if (requestId) facts.push(['Request ID', t('Request ID'), requestId])
  // DSH already blanks an AUTH message; auth-shaped statuses never show here either way.
  if (!isAuthLikeFailure(data.code, status) && data.message) facts.push(['Message', t('Provider message'), data.message])
  return facts
}

export function blockedForFailure(bot, code, sessionId) {
  const blocked = bot?.blocked
  return blocked != null && blocked.code === code && (blocked.sessionId === undefined || blocked.sessionId === sessionId)
    ? blocked : undefined
}

export function retryShownForFailure(bot, code, sessionId) {
  const blocked = CREDENTIAL_CODES.has(code) && bot?.blocked?.code === code ? bot.blocked : blockedForFailure(bot, code, sessionId)
  return retryShown(code, blocked)
}
