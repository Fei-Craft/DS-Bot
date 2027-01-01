// On-demand diagnostics report helpers (Settings → Feedback, connectors, turn-error, task-board).
// Re-exported from `diagnostics.js` and split into the `ds-bot-on-demand` chunk on desktop.
import { language, localAgentHostText, t } from './i18n.js'
import {
  FAILURE_SHORT_LABELS as FAILURES,
  LOCAL_AGENT_HOST_REASON_CODES,
  PROVIDER_REASON_MAX as PROVIDER_REASON_MAX_CLIENT,
  extractFailureReason,
  isAuthLikeFailure,
} from '../shared/failure-reason.js'

const knownFailure = code => (Object.hasOwn(FAILURES, code ?? '') ? t(FAILURES[code]) : undefined)

function extractReason(raw, code, status) {
  if (isAuthLikeFailure(code, status) || typeof raw !== 'string') return ''
  const extracted = extractFailureReason(raw, { code, max: false })
  if (extracted === '') return ''
  const text = LOCAL_AGENT_HOST_REASON_CODES.has(code) ? localAgentHostText(extracted) : extracted
  return text.length > PROVIDER_REASON_MAX_CLIENT ? `${text.slice(0, PROVIDER_REASON_MAX_CLIENT - 1).trimEnd()}…` : text
}

export function clientFacts() {
  return {
    surface: globalThis.dsBotApp ? 'DS Bot Desktop' : globalThis.dsBotPlugins ? 'DS Bot Web' : window.dshDesktop ? 'DSH Desktop' : 'DSH Web',
    language: language(),
    userAgent: navigator.userAgent,
  }
}

export function failureLabel(code, message, status) {
  if (isAuthLikeFailure(code, status)) return knownFailure('AUTH')
  return knownFailure(code) ?? (message || code || t('Unknown error'))
}

export function failureLabelWithStatus(code, status, message) {
  const authLike = isAuthLikeFailure(code, status)
  const base = authLike
    ? knownFailure('AUTH')
    : (knownFailure(code) ?? (extractReason(message, code, status) || message || code || t('Unknown error')))
  if (status === undefined || status === null || status === '') return base
  const codeText = String(status)
  return base.includes(`(${codeText})`) ? base : `${base} (${codeText})`
}

// GitHub refuses very long addresses; past this the diagnostics go by the clipboard.
const URL_LIMIT = 7000
export const WHAT_MAX = 2000
const PASTE_NOTE = 'DS Bot copied the diagnostics to the clipboard. Paste them here.'
const REST_NOTE = 'The recent errors do not fit in the link. DS Bot copied the diagnostics to the clipboard: paste them below this line.'

export function issueUrl(base, { what = '', diagnostics }) {
  const text = what.trim().slice(0, WHAT_MAX)
  const title = text.split('\n')[0].slice(0, 80)
  const build = body => `${base}?${new URLSearchParams({ template: 'bug.yml', ...(title ? { title } : {}), ...(text ? { what: text } : {}), diagnostics: body })}`
  const full = build(diagnostics)
  if (full.length <= URL_LIMIT) return { url: full, inline: true }
  // The versions table leads the report and stays short; only the errors make it
  // long, and a report that lost the versions is hard to act on.
  const facts = build(`${diagnostics.split('\n\n')[0]}\n\n${REST_NOTE}`)
  return { url: facts.length <= URL_LIMIT ? facts : build(PASTE_NOTE), inline: false }
}
