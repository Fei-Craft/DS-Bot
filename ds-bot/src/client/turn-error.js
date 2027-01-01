import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { currentPart, isHiddenTurn } from './text.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon } from './icons.js'
import { SPRING_SLIDE, spring } from './motion.js'
import { ModelKeyCard, manageModels } from './model-menu.js'
import { extractProviderReason, failureLabelWithStatus, isAuthLikeFailure, knownFailure, shouldShowProviderReason } from './diagnostics.js'
import { hostText, t } from './i18n.js'
import { useRosterPick } from './memo.js'
import { DeepViewRow } from './ui/deep-view.js'
import { isConsecutiveRecoverableCode } from '../shared/failure-recovery.js'
import { formatGroupNewPartOutcome } from './new-part-model.js'

export { isConsecutiveRecoverableCode }

// -------------------------------------------------------------------------
// A failed turn in a Bot's chat: what went wrong and what the user can do about it,
// in place of DSH's row. The copy and the fixes go by DSH's stable failure code, never
// by the provider's message, which shows only under Technical details. The chat node
// carries no HTTP status or request id; the host keeps them, with the failing route's
// provider, on the Bot as `blocked` while a credential or balance failure stands.

const OFFICIAL = 'deepseek-official'
const ACCOUNT = 'deepseek-account'
const TOP_UP_URL = 'https://platform.deepseek.com/top_up'
// How long a sign-in started here waits for the account's models before the user picks.
const ACCOUNT_MODELS_WAIT_MS = 20_000
const SIGNED_OUT = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
// Failures of an API key route; the account route never has them.
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
// Until the credentials change the host keeps these on the Bot, and a retry would fail
// the same way, so Retry waits for the fix.
const CREDENTIAL_CODES = new Set([...KEY_CODES, ...SIGNED_OUT])
const PAUSED_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])
const INPUT_CONTENT_BLOCKED = 'INPUT_CONTENT_BLOCKED'
const REQUEST_TOO_LARGE = 'REQUEST_TOO_LARGE'
const TOOL_HISTORY_INVALID = 'TOOL_HISTORY_INVALID'

// The sentence for one failure. `status` is the HTTP status, when the host has it.
export function failureText(code, { name, provider, status }) {
  switch (code) {
    case 'MISSING_CREDENTIAL': return t("{name}'s model has no API key yet.", { name })
    case 'INVALID_CREDENTIAL': return t('This API key is not in the right format.')
    case 'AUTH': return status === undefined
      ? t('{provider} did not accept the current API key.', { provider })
      : t('{provider} did not accept the current API key ({status}).', { provider, status })
    case 'CONTENT_POLICY': return status === undefined
      ? t('{provider} blocked this request with its content filter. The API key is not the problem; edit the input or start a new chat.', { provider })
      : t('{provider} blocked this request with its content filter ({status}). The API key is not the problem; edit the input or start a new chat.', { provider, status })
    case 'CONTENT_REFUSED': return status === undefined
      ? t('{provider} refused this request under its content safety policy. Edit the input or start a new chat.', { provider })
      : t('{provider} refused this request under its content safety policy ({status}). Edit the input or start a new chat.', { provider, status })
    case INPUT_CONTENT_BLOCKED: return t('The model service blocked this input.')
    case 'QUOTA': return status === undefined
      ? t('{provider} is out of balance or quota.', { provider })
      : t('{provider} is out of balance or quota ({status}).', { provider, status })
    case 'ACCOUNT_QUOTA': return t('The DeepSeek account balance is too low.')
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_SIGNED_OUT':
    case 'ACCOUNT_TOKEN_INVALID': return t('The DeepSeek account sign-in has expired.')
    case 'TRANSPORT':
    case 'TIMEOUT': return t('Could not reach the model service.')
    case 'RATE_LIMIT': return status === undefined
      ? t('Too many requests. Wait a moment, then try again.')
      : t('Too many requests ({status}). Wait a moment, then try again.', { status })
    case 'SERVER': return status === undefined
      ? t('The model service failed.')
      : t('{provider} failed ({status}).', { provider, status })
    case 'INVALID_REQUEST':
    case 'BAD_REQUEST': return status === undefined
      ? t('The model service refused the request.')
      : t('{provider} refused this request ({status}).', { provider, status })
    case 'INTERRUPTED': return t('DeepSeek Harness stopped before this turn finished.')
    case 'CONTEXT_WINDOW_EXCEEDED': return t('This conversation no longer fits in the context window. Start a new part to continue.')
    case 'IMAGE_REQUEST_TOO_LARGE': return t('Image too large for {provider}. Send a smaller image or switch models.', { provider })
    case REQUEST_TOO_LARGE: return status === undefined
      ? t('This request is too large for {provider}. Start a new part or send less content.', { provider })
      : t('{provider} rejected this request because it is too large ({status}). Start a new part or send less content.', { provider, status })
    case TOOL_HISTORY_INVALID: return t('This conversation has an incomplete tool call in its history. Start a new part to continue.')
    case 'INVALID_REPLAY_STATE': return t('The conversation history could not be replayed. Start a new part to continue.')
    case 'UNKNOWN_MODEL': return t('This model is unavailable or not found. Pick another model.')
    case 'MODEL_UNSUPPORTED': return t('This model is not supported by {provider}. Pick another model.', { provider })
    case 'UNSUPPORTED_CONTENT': return t('This model does not support part of this message (such as an image or attachment).')
    case 'UNSUPPORTED_OPTION': return t('This model does not support one of the current request settings.')
    case 'UNSUPPORTED_REASONING_EFFORT': return t('This model does not support the chosen thinking level.')
    case 'EMPTY_RESPONSE': return t('The model returned an empty reply. Try again.')
    case 'STREAM_CLOSED': return t('The connection closed before the model finished. Try again.')
    case 'INVALID_TOOL_ARGUMENTS':
    case 'MALFORMED_RESPONSE': return t('The model returned an unreadable reply. Try again.')
    case 'INVALID_CONFIG': return t('The model configuration is invalid. Check model settings or pick another model.')
    case 'CLIENT_UPGRADE_REQUIRED': return t('DS Bot needs to be updated to use this model service.')
    case 'LOCAL_AGENT_MISSING': return t('The local agent is not available. Check its installation or pick another model.')
    case 'LOCAL_AGENT_SIGNIN': return t('The local agent needs a sign-in before it can run.')
    case 'LOCAL_AGENT_QUOTA': return t('The local agent is out of quota.')
    case 'LOCAL_AGENT_BUSY': return t('The local agent is busy right now. Wait a moment, then try again.')
    case 'LOCAL_AGENT_EXIT': return t('The local agent closed unexpectedly. Try again.')
    case 'LOCAL_AGENT_ERROR': return t('The local agent ran into an error.')
    case 'LOCAL_AGENT_MODEL': return t('The local agent could not switch to that model. Pick another model.')
    case 'LOCAL_AGENT_MODE': return t('The local agent could not switch to the selected permission mode.')
    case 'MODEL_SWITCH_COMPACTION_FAILED': return t("The conversation could not be compacted for this model. Try again or choose another model.")
    case 'TURN_PAUSED_LOOP': return t('{name} paused because tool calls kept failing or repeating. Reply with guidance or click Continue.', { name })
    case 'TURN_PAUSED_SWITCH_LIMIT': return t('{name} paused after switching conversation parts several times without stopping. Reply with guidance or click Continue.', { name })
    default: return knownFailure(code) ?? t('This turn failed.')
  }
}

// The fixes one failure offers, the one to try first leading. Each is offered only
// where this window can carry it out. A Bot moved onto the account route since a key
// failure has nothing left to fix there.
export function fixesFor(code, { canSignIn, official, topUp, onAccount = false }) {
  if (onAccount && KEY_CODES.has(code)) return []
  if (SIGNED_OUT.has(code)) return canSignIn ? ['sign-in-again'] : ['model']
  switch (code) {
    case 'MISSING_CREDENTIAL': return ['key', canSignIn ? 'sign-in' : null, 'model'].filter(Boolean)
    case 'INVALID_CREDENTIAL': return ['rekey', 'model']
    case 'AUTH': return ['rekey', canSignIn ? 'use-account' : null, 'model'].filter(Boolean)
    // A content audit or refusal is about the input, not the credentials; no key action helps.
    case 'CONTENT_POLICY':
    case 'CONTENT_REFUSED': return []
    case 'QUOTA': return official ? ['top-up'] : []
    case 'ACCOUNT_QUOTA': return topUp ? ['top-up'] : []
    case 'NO_ADAPTER':
    case 'UNKNOWN_MODEL':
    case 'MODEL_UNSUPPORTED':
    case 'UNSUPPORTED_CONTENT':
    case 'UNSUPPORTED_REASONING_EFFORT':
    case 'LOCAL_AGENT_MISSING':
    case 'LOCAL_AGENT_MODEL': return ['model']
    case INPUT_CONTENT_BLOCKED:
    case TOOL_HISTORY_INVALID:
    case 'INVALID_REPLAY_STATE': return ['new-part']
    case 'CONTEXT_WINDOW_EXCEEDED':
    case 'IMAGE_REQUEST_TOO_LARGE':
    case REQUEST_TOO_LARGE: return ['new-part', 'model']
    case 'INVALID_CONFIG':
    case 'UNSUPPORTED_OPTION':
    case 'MODEL_SWITCH_COMPACTION_FAILED': return ['model', 'model-settings']
    default: return []
  }
}

export const retryShown = (code, blocked) => code !== INPUT_CONTENT_BLOCKED && (!CREDENTIAL_CODES.has(code) || blocked === undefined)

const FIX_LABELS = {
  key: () => t('Enter API key'),
  'model-settings': () => t('Open model settings'),
  rekey: () => t('Enter the key again'),
  'sign-in': signedIn => (signedIn ? t('Use the DeepSeek account') : t('Sign in with a DeepSeek account')),
  'use-account': () => t('Use a DeepSeek account instead'),
  'sign-in-again': () => t('Sign in again'),
  'new-part': code => code === INPUT_CONTENT_BLOCKED ? t('Start a clean part') : t('Start a new part'),
  model: () => t('Pick another model'),
  'top-up': () => t('Top up ↗'),
}

const NO_SUBSCRIBE = () => () => {}
const NO_VIEW = () => null

// The shell account plugin's view of the DeepSeek account: its sign-in status and links.
function useAccountView(actions, active = true) {
  const entry = active ? (actions?.signInEntry?.() ?? null) : null
  const ops = useMemo(() => entry?.inject?.() ?? {}, [entry])
  const source = active ? ops.hooks?.account : undefined
  const read = source ? () => source.getSnapshot()?.view ?? null : NO_VIEW
  return useSyncExternalStore(source?.subscribe ?? NO_SUBSCRIBE, read, read)
}

function useSignInAttempt(actions, active = true) {
  const subscribe = active && typeof actions?.watchSignIn === 'function' ? actions.watchSignIn : NO_SUBSCRIBE
  const read = active && typeof actions?.signInAttempt === 'function' ? () => actions.signInAttempt() ?? null : NO_VIEW
  return useSyncExternalStore(subscribe, read, read)
}

// The DeepSeek account's own top-up page.
const topUpOf = (view) => {
  const url = view?.links?.topUpUrl
  return typeof url === 'string' && url.startsWith('https://') ? url : undefined
}

// The account route's model for a Bot moved onto it: the DSH default when it is one,
// else the first one listed. The account lists its models only once it is signed in,
// a moment after the sign-in itself.
export function accountModel(roster) {
  const models = (roster?.models ?? []).filter(model => model.provider === ACCOUNT)
  return (models.find(model => model.ref === roster?.defaultModel) ?? models[0])?.ref
}

const providerOf = (bot, roster) => {
  const ref = bot?.model ?? bot?.appliedModel
  if (!ref) return undefined
  return (roster?.models ?? []).find(model => model.ref === ref)?.provider ?? ref.split('/')[0]
}
// A provider without a key may not be in the catalog yet, so DeepSeek's own two routes
// keep a readable name instead of their id.
const KNOWN_PROVIDERS = { 'deepseek-official': 'DeepSeek', 'deepseek-account': 'DeepSeek account' }
const providerName = (roster, provider) => (provider === undefined
  ? t('The model service')
  : (roster?.models ?? []).find(model => model.provider === provider)?.providerName
    ?? (KNOWN_PROVIDERS[provider] ? t(KNOWN_PROVIDERS[provider]) : provider))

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

export function TechnicalDetails({ facts }) {
  const [copied, setCopied] = useState(false)
  if (facts.length === 0) return null
  const copy = () => {
    const text = facts.map(([name, , value]) => `${name}: ${value}`).join('\n')
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1000) }).catch(() => {})
  }
  return h('details', { className: 'bt-fail-tech' },
    h('summary', null,
      h('span', { className: 'bt-fail-tech-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
      t('Technical details')),
    h('dl', null, facts.map(([name, label, value]) => [h('dt', { key: `${name}:t` }, label), h('dd', { key: `${name}:d` }, value)])),
    h('button', { type: 'button', className: 'bt-mini bt-fail-copy', onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon), copied ? t('Copied') : t('Copy')))
}

const FAILURE_ROSTER_FIELDS = ['byId', 'rooms', 'models', 'defaultModel', 'exchangeTurns']

export function blockedForFailure(bot, code, sessionId) {
  const blocked = bot?.blocked
  return blocked != null && blocked.code === code && (blocked.sessionId === undefined || blocked.sessionId === sessionId)
    ? blocked : undefined
}

export function retryShownForFailure(bot, code, sessionId) {
  const blocked = CREDENTIAL_CODES.has(code) && bot?.blocked?.code === code ? bot.blocked : blockedForFailure(bot, code, sessionId)
  return retryShown(code, blocked)
}

function renderRepeatBadge(count, key) {
  if (!Number.isInteger(count) || count <= 1) return null
  const label = t('Repeated {count} times', { count })
  return h('span', { ...(key !== undefined ? { key } : {}), className: 'bt-fail-count', title: label },
    h('span', { 'aria-hidden': true }, `×${count}`),
    h('span', { className: 'bt-sr' }, label))
}

function groupFailureOwner(roster, sessionId) {
  for (const room of roster.rooms ?? []) {
    const member = Object.entries(room.memberSessions ?? {}).find(([, current]) => current === sessionId)
    if (member !== undefined) return { bot: roster.byId?.[member[0]], roomId: room.id }
  }
  return undefined
}

export function FailureCell({ node, sessionId, useRoster, useTurnClock, actions, dataAttrs = null }) {
  const roster = useRosterPick(useRoster, FAILURE_ROSTER_FIELDS)
  const failRow = node?.data ?? {}
  const chatBot = roster.byId?.[sessionId]
  const groupOwner = chatBot === undefined ? groupFailureOwner(roster, sessionId) : undefined
  const bot = chatBot ?? groupOwner?.bot
  // The host corrects a failure DSH classified from the status alone (a 403 content
  // audit arrives as AUTH) and keeps the upstream message and request id. Its record
  // for this part and turn wins over the row's for the copy and Technical details.
  const host = bot?.failures?.[sessionId]
  const data = host !== undefined && host.turn === failRow.turn ? { ...failRow, ...host } : failRow
  // A later turn, or a later part of the Bot's chat, has moved past this failure.
  const later = useTurnClock(state => Object.keys(state[sessionId] ?? {}).some(turn => Number(turn) > data.turn))
  const account = useAccountView(actions)
  const signedIn = account?.status === 'credential-stored'
  const topUp = topUpOf(account)
  const [keying, setKeying] = useState(false)
  const [retry, setRetry] = useState('idle')
  const [switching, setSwitching] = useState('idle')
  const [error, setError] = useState('')
  // A sign-in started here to leave a failing key route, with the model the Bot was on.
  const [joining, setJoining] = useState(null)
  const blocked = blockedForFailure(bot, data.code, sessionId)
  const provider = blocked?.provider ?? host?.provider ?? providerOf(bot, roster)
  const status = data.status ?? blocked?.status
  const text = failureText(data.code, { name: bot?.name ?? t('This Bot'), provider: providerName(roster, provider), status })
  const extractedReason = shouldShowProviderReason(data.code, status, data.message) ? extractProviderReason(data.message, data.code, status) : ''
  const reason = extractedReason !== '' && extractedReason !== text ? extractedReason : ''
  const facts = failureFacts(data, blocked)
  const current = bot !== undefined && (currentPart(bot) === sessionId || groupOwner !== undefined) && !later
  // The key route never takes the account's credential, so a sign-in alone leaves the Bot
  // failing; it moves onto the account route. With no account model listed yet, the
  // user picks one.
  const moveToAccount = () => {
    const model = accountModel(roster)
    if (model === undefined) { actions.showDetails?.(sessionId); return }
    if (model === bot.model) return
    setError('')
    void Promise.resolve(actions.updateBot(bot.id, { model })).catch(failure => setError(hostText(failure?.message ?? String(failure))))
  }
  const listed = accountModel(roster)
  useEffect(() => {
    if (joining === null || !signedIn) return undefined
    // A model the user picked meanwhile stands.
    if (bot === undefined || bot.model !== joining.from) { setJoining(null); return undefined }
    if (listed !== undefined) { setJoining(null); moveToAccount(); return undefined }
    // The account's models come with the next listing; without them for a while, the
    // user picks.
    void actions.refreshModels?.()
    const timer = setTimeout(() => { setJoining(null); actions.showDetails?.(sessionId) }, ACCOUNT_MODELS_WAIT_MS)
    return () => clearTimeout(timer)
  }, [joining, signedIn, listed])
  const mergedRepeat = Number.isInteger(data.repeatCount) && data.repeatCount > 1 ? data.repeatCount : 1
  const repeatBadge = renderRepeatBadge(mergedRepeat)
  const settled = () => h('div', { className: 'bt-fail', 'data-settled': '', role: 'status', ...dataAttrs },
    h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-dot', 'aria-hidden': true }), h('span', { className: 'bt-fail-text' }, text), repeatBadge),
    reason ? h('div', { className: 'bt-fail-reason', 'data-provider-reason': '' }, reason) : null,
    h(TechnicalDetails, { facts }))
  if (!current) return settled()
  const official = provider === OFFICIAL
  const canSignIn = typeof actions.signIn === 'function' && actions.canSignIn?.() === true
  const keyHere = typeof actions.setProviderKey === 'function' && provider !== undefined
  const keyElsewhere = official && actions.openHarnessOnboarding ? () => actions.openHarnessOnboarding(OFFICIAL) : manageModels(actions)
  const viaAccount = () => {
    if (signedIn) { moveToAccount(); return }
    setJoining({ from: bot.model })
    actions.signIn()
  }
  const startNewPart = (options) => {
    setSwitching('busy')
    setError('')
    const request = options === undefined ? actions.newPart(bot.id, sessionId) : actions.newPart(bot.id, sessionId, options)
    void Promise.resolve(request)
      .then(() => setSwitching('sent'), (failure) => { setSwitching('idle'); setError(hostText(failure?.message ?? String(failure))) })
  }
  const runs = {
    key: keyHere ? () => setKeying(value => !value) : keyElsewhere,
    rekey: keyHere ? () => setKeying(value => !value) : keyElsewhere,
    'sign-in': viaAccount,
    'use-account': viaAccount,
    'sign-in-again': () => actions.signIn(),
    'new-part': typeof actions.newPart === 'function' ? startNewPart : undefined,
    model: actions.showDetails ? () => actions.showDetails(sessionId) : undefined,
    'model-settings': manageModels(actions),
  }
  const fixes = fixesFor(data.code, { canSignIn, official, topUp: topUp !== undefined, onAccount: provider === ACCOUNT }).filter(fix => fix === 'top-up' || runs[fix] !== undefined)
  const repeatedCount = Math.max(Number.isInteger(data.consecutive) ? data.consecutive : 1, mergedRepeat)
  const repeatedCleanPart = !fixes.includes('new-part')
    && repeatedCount >= 2
    && isConsecutiveRecoverableCode(data.code, status)
    && typeof actions.newPart === 'function'
  // A turn another Bot asked for answers that Bot, which was already told it failed.
  // Retry would answer the user's last message instead, so it is not offered.
  const asked = isHiddenTurn(roster, sessionId, data.turn)
  const retrying = !asked && typeof actions.resume === 'function' && retryShownForFailure(bot, data.code, sessionId)
  // Once a credential failure is fixed, going on is the next step.
  const retryFirst = retrying && (fixes.length === 0 || CREDENTIAL_CODES.has(data.code))
  const resume = () => {
    setRetry('busy')
    setError('')
    void Promise.resolve(actions.resume(bot.id, { sessionId, roomId: groupOwner?.roomId }))
      .then(() => setRetry('sent'), (failure) => { setRetry('idle'); setError(hostText(failure?.message ?? String(failure))) })
  }
  const button = (fix, primary) => {
    const className = primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm'
    if (fix === 'top-up') {
      return h('a', { key: fix, className: `${className} bt-fail-link`, href: data.code === 'ACCOUNT_QUOTA' ? topUp : TOP_UP_URL, target: '_blank', rel: 'noopener noreferrer' }, FIX_LABELS[fix]())
    }
    if (fix === 'new-part') {
      return h('button', { key: fix, type: 'button', className, disabled: switching !== 'idle', onClick: () => startNewPart() }, switching === 'idle' ? FIX_LABELS[fix](data.code) : t('Starting a new part…'))
    }
    const toggles = keyHere && (fix === 'key' || fix === 'rekey')
    return h('button', { key: fix, type: 'button', className, 'aria-expanded': toggles ? keying : undefined, onClick: () => runs[fix]() }, FIX_LABELS[fix](signedIn))
  }
  const paused = PAUSED_CODES.has(data.code)
  const retryButton = primary => h('button', { key: 'retry', type: 'button', className: primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm', disabled: retry !== 'idle', onClick: resume }, retry === 'idle' ? (paused ? t('Continue') : t('Retry')) : (paused ? t('Continuing…') : t('Retrying…')))
  const cleanPartButton = repeatedCleanPart
    ? h('button', {
        key: 'new-part',
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: switching !== 'idle',
        onClick: () => startNewPart({ clean: true }),
      }, switching === 'idle' ? t('Start a clean part') : t('Starting a new part…'))
    : null
  const row = retryFirst
    ? [retryButton(true), ...fixes.map(fix => button(fix, false)), cleanPartButton]
    : [...fixes.map((fix, index) => button(fix, index === 0)), retrying ? retryButton(false) : null, cleanPartButton]
  // With nothing to do here the card reads as one a later turn moved past.
  if (!row.some(Boolean)) return settled()
  return h('div', { className: 'bt-fail', role: 'status', ...dataAttrs },
    h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-dot', 'aria-hidden': true }), h('span', { className: 'bt-fail-text' }, text), repeatBadge),
    reason ? h('div', { className: 'bt-fail-reason', 'data-provider-reason': '' }, reason) : null,
    repeatedCleanPart ? h('div', { className: 'bt-fail-hint' }, t('Failed {count} times in a row. Starting a clean part can clear stuck context or upstream blocks.', { count: repeatedCount })) : null,
    h('div', { className: 'bt-fail-actions' }, row),
    keying && keyHere ? h(ModelKeyCard, { model: { provider, providerName: providerName(roster, provider) }, actions, onSaved: () => setKeying(false) }) : null,
    error ? h('div', { className: 'bt-fail-error', role: 'alert' }, error) : null,
    h(TechnicalDetails, { facts }))
}

function groupFailureHint(code) {
  switch (code) {
    case 'MISSING_CREDENTIAL':
    case 'INVALID_CREDENTIAL':
    case 'AUTH': return t('Check its model API key in Settings.')
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_SIGNED_OUT':
    case 'ACCOUNT_TOKEN_INVALID': return t('Sign in to the DeepSeek account again.')
    case 'QUOTA':
    case 'ACCOUNT_QUOTA':
    case 'LOCAL_AGENT_QUOTA': return t('Top up the account or switch its model.')
    case 'CONTEXT_WINDOW_EXCEEDED': return t('Switch to a larger-context model or start a new part.')
    case 'IMAGE_REQUEST_TOO_LARGE':
    case 'REQUEST_TOO_LARGE': return t('Send less content or switch its model.')
    case 'TOOL_HISTORY_INVALID':
    case 'INVALID_REPLAY_STATE': return t('Start a new part for this Bot to continue.')
    case 'INPUT_CONTENT_BLOCKED':
    case 'CONTENT_POLICY':
    case 'CONTENT_REFUSED': return t('Edit the input or start a clean part.')
    case 'UNKNOWN_MODEL':
    case 'MODEL_UNSUPPORTED':
    case 'NO_ADAPTER':
    case 'UNSUPPORTED_CONTENT':
    case 'UNSUPPORTED_OPTION':
    case 'UNSUPPORTED_REASONING_EFFORT':
    case 'INVALID_CONFIG':
    case 'LOCAL_AGENT_MODEL': return t('Switch its model in Bot settings.')
    case 'RATE_LIMIT':
    case 'LOCAL_AGENT_BUSY': return t('Wait a moment, then ask it to go on.')
    case 'TIMEOUT':
    case 'TRANSPORT':
    case 'SERVER':
    case 'STREAM_CLOSED':
    case 'EMPTY_RESPONSE':
    case 'INVALID_TOOL_ARGUMENTS':
    case 'MALFORMED_RESPONSE':
    case 'INTERRUPTED':
    case 'LOCAL_AGENT_EXIT':
    case 'LOCAL_AGENT_ERROR': return t('Ask it to go on, or switch its model.')
    case 'LOCAL_AGENT_MISSING':
    case 'LOCAL_AGENT_SIGNIN':
    case 'LOCAL_AGENT_MODE': return t('Check its local agent settings or switch its model.')
    case 'CLIENT_UPGRADE_REQUIRED': return t('Update DS Bot to use this model service.')
    default: return t('Switch its model or ask it to go on.')
  }
}

const DISMISSED_GROUP_FAILURES_KEY = 'ds-bot.dismissed-group-failures.v1'
const DISMISSED_GROUP_FAILURES_MAX = 200
const dismissedGroupFailuresFallback = new Set()
const dismissedStorageCache = new WeakMap()

function storageOf(name) {
  try {
    const store = globalThis[name]
    if (typeof store?.getItem === 'function' && typeof store?.setItem === 'function') {
      return store
    }
  } catch { /* storage unavailable */ }
  return null
}

function readDismissedSetFrom(storage) {
  if (storage === null) return null
  try {
    const raw = storage.getItem(DISMISSED_GROUP_FAILURES_KEY)
    if (!raw) return null
    const cached = dismissedStorageCache.get(storage)
    if (cached !== undefined && cached.raw === raw) return cached.set
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const set = new Set()
    for (const item of parsed) {
      if (typeof item === 'string' && item !== '') set.add(item)
    }
    dismissedStorageCache.set(storage, { raw, set })
    return set
  } catch {
    return null
  }
}

function writeDismissedKeysTo(storage, keys) {
  if (storage === null) return false
  try {
    const next = new Set(readDismissedSetFrom(storage) ?? [])
    for (const key of keys) {
      if (!key) continue
      next.delete(key)
      next.add(key)
    }
    const list = Array.from(next).slice(-DISMISSED_GROUP_FAILURES_MAX)
    const raw = JSON.stringify(list)
    storage.setItem(DISMISSED_GROUP_FAILURES_KEY, raw)
    dismissedStorageCache.set(storage, { raw, set: new Set(list) })
    return true
  } catch {
    return false
  }
}

function isGroupFailureDismissed(key) {
  if (!key) return false
  if (dismissedGroupFailuresFallback.has(key)) return true
  if (readDismissedSetFrom(storageOf('localStorage'))?.has(key) === true) return true
  if (readDismissedSetFrom(storageOf('sessionStorage'))?.has(key) === true) return true
  return false
}

function recordDismissedGroupFailures(keys) {
  const unique = []
  for (const key of keys) {
    if (key && !unique.includes(key)) unique.push(key)
  }
  if (unique.length === 0) return
  const pending = dismissedGroupFailuresFallback.size > 0
    ? [...Array.from(dismissedGroupFailuresFallback).filter(item => !unique.includes(item)), ...unique]
    : unique
  if (writeDismissedKeysTo(storageOf('localStorage'), pending)) {
    dismissedGroupFailuresFallback.clear()
    return
  }
  if (writeDismissedKeysTo(storageOf('sessionStorage'), pending)) {
    dismissedGroupFailuresFallback.clear()
    return
  }
  for (const key of unique) {
    dismissedGroupFailuresFallback.delete(key)
    dismissedGroupFailuresFallback.add(key)
  }
  while (dismissedGroupFailuresFallback.size > DISMISSED_GROUP_FAILURES_MAX) {
    const oldest = dismissedGroupFailuresFallback.values().next().value
    if (oldest === undefined) break
    dismissedGroupFailuresFallback.delete(oldest)
  }
}

function replyTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function groupBlockedForFailure(bot, reply, roomId, memberSessionId) {
  const blocked = bot?.blocked
  if (blocked == null || blocked.code !== reply?.code) return undefined
  const roomMatches = roomId !== undefined && (blocked.roomId === roomId
    || (blocked.roomId === undefined && memberSessionId !== undefined && blocked.sessionId === memberSessionId))
  if (!roomMatches) return undefined
  const replySessionId = typeof reply?.sessionId === 'string' && reply.sessionId !== '' ? reply.sessionId : undefined
  const expectedSessionId = replySessionId ?? memberSessionId
  if (expectedSessionId !== undefined && blocked.sessionId !== undefined && blocked.sessionId !== expectedSessionId) {
    return undefined
  }
  if (reply?.status !== undefined && blocked.status !== undefined && blocked.status !== reply.status) {
    return undefined
  }
  if (reply?.requestId && blocked.requestId && blocked.requestId !== reply.requestId) {
    return undefined
  }
  const confirmedByRequest = Boolean(reply?.requestId && blocked.requestId === reply.requestId)
  const replyTime = replyTimestampMs(reply?.time)
  const blockedAt = typeof blocked.at === 'number' && Number.isFinite(blocked.at) ? blocked.at : undefined
  if (!confirmedByRequest && replyTime !== undefined && blockedAt !== undefined && blockedAt > replyTime) {
    return undefined
  }
  const confirmedBySession = expectedSessionId !== undefined && blocked.sessionId === expectedSessionId
  const confirmedByTime = replyTime !== undefined && blockedAt !== undefined && blockedAt <= replyTime
  if (!confirmedBySession && !confirmedByRequest && !confirmedByTime) return undefined
  return blocked
}

export function GroupFailureEvent({ reply, bot, room, sessionId, roster, actions, liveFailure = false, callId, replyIndex, onWake }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [keyingTarget, setKeyingTarget] = useState(null)
  const [retry, setRetry] = useState('idle')
  const [switching, setSwitching] = useState('idle')
  const [dismissing, setDismissing] = useState('idle')
  const [dismissedKey, setDismissedKey] = useState(null)
  const [dismissedToken, setDismissedToken] = useState(null)
  const [joining, setJoining] = useState(null)
  const [error, setError] = useState('')
  const repeatCount = Number.isInteger(reply.repeatCount) && reply.repeatCount > 1 ? reply.repeatCount : 1
  const replySessionId = typeof reply.sessionId === 'string' && reply.sessionId !== '' ? reply.sessionId : undefined
  const currentMemberSession = room?.memberSessions?.[bot?.id] ?? room?.sessions?.[bot?.id]
  const staleSession = replySessionId !== undefined && currentMemberSession !== undefined && currentMemberSession !== replySessionId
  const memberInRoom = !Array.isArray(room?.members) || room.members.includes(bot?.id)
  const canInteract = liveFailure
    && !staleSession
    && room?.id !== undefined
    && bot?.id !== undefined
    && memberInRoom
    && !roster?.readOnly
    && actions !== undefined
    && actions !== null
  const account = useAccountView(actions, canInteract)
  const signedIn = account?.status === 'credential-stored'
  const signInAttempt = useSignInAttempt(actions, canInteract && joining !== null)
  const tracksSignIn = typeof actions?.watchSignIn === 'function' && typeof actions?.signInAttempt === 'function'
  const topUp = topUpOf(account)
  const hasReliableTime = (typeof reply.time === 'number' && Number.isFinite(reply.time))
    || (typeof reply.time === 'string' && reply.time.trim() !== '')
  const hasRoomSeq = Number.isInteger(reply.roomSeq)
  const hasRequestId = typeof reply.requestId === 'string' && reply.requestId.trim() !== ''
  const hasEventIdentity = hasReliableTime || hasRequestId
  const hasRowIdentity = callId !== undefined && callId !== '' && Number.isInteger(replyIndex)
  const hasNonSeqIdentity = hasEventIdentity || hasRowIdentity
  const rowIdentityPart = !hasEventIdentity && hasRowIdentity ? `${callId}#${replyIndex}` : ''
  const baseFailureToken = `${replySessionId ?? ''}:${reply.code ?? ''}:${hasReliableTime ? reply.time : ''}:${hasRequestId ? reply.requestId : ''}:${rowIdentityPart}:${repeatCount}`
  const failureToken = `${hasRoomSeq ? reply.roomSeq : ''}:${baseFailureToken}`
  const interactionToken = hasNonSeqIdentity ? baseFailureToken : failureToken
  const activeTokenRef = useRef(interactionToken)
  activeTokenRef.current = interactionToken
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const isCurrentToken = token => mountedRef.current && activeTokenRef.current === token
  const canPersistDismiss = hasRoomSeq || hasNonSeqIdentity
  const dismissKey = room?.id !== undefined && bot?.id !== undefined && canPersistDismiss
    ? `${room.id}:${bot.id}:${failureToken}`
    : null
  const fallbackDismissKey = room?.id !== undefined && bot?.id !== undefined && hasRoomSeq && hasNonSeqIdentity
    ? `${room.id}:${bot.id}::${baseFailureToken}`
    : null
  const dismissed = canInteract && (
    (dismissKey !== null && (dismissedKey === dismissKey || isGroupFailureDismissed(dismissKey)))
    || (fallbackDismissKey !== null && (dismissedKey === fallbackDismissKey || isGroupFailureDismissed(fallbackDismissKey)))
    || dismissedToken === interactionToken
  )
  const interactive = canInteract && !dismissed
  const knownMemberSessionId = replySessionId ?? currentMemberSession
  const blocked = interactive ? groupBlockedForFailure(bot, reply, room?.id, knownMemberSessionId) : undefined
  const memberSessionId = knownMemberSessionId ?? blocked?.sessionId
  const host = interactive && memberSessionId ? bot?.failures?.[memberSessionId] : undefined
  const currentProvider = providerOf(bot, roster)
  const provider = blocked?.provider ?? currentProvider ?? host?.provider
  const keyTarget = `${interactionToken}:${room?.id ?? ''}:${bot?.id ?? ''}:${memberSessionId ?? ''}:${provider ?? ''}`
  const keying = interactive && keyingTarget === keyTarget
  const status = interactive ? (reply.status ?? blocked?.status) : reply.status
  const requestId = interactive ? (reply.requestId ?? blocked?.requestId) : reply.requestId
  const reason = failureLabelWithStatus(reply.code, status, reply.text)
  const hint = groupFailureHint(reply.code)
  const extracted = shouldShowProviderReason(reply.code, status, reply.text) ? extractProviderReason(reply.text, reply.code, status) : ''
  const detail = extracted !== '' && extracted !== reason ? extracted : ''
  const facts = failureFacts({
    code: reply.code,
    status,
    requestId,
    message: reply.text,
  }, blocked)
  const title = [reply.code, status, isAuthLikeFailure(reply.code, status) ? '' : reply.text].filter(Boolean).join(' · ') || undefined
  const copy = () => {
    const text = facts.map(([name, , value]) => `${name}: ${value}`).join('\n')
    const writer = navigator.clipboard?.writeText
    if (typeof writer !== 'function') return
    void Promise.resolve(writer.call(navigator.clipboard, text)).then(() => {
      if (!mountedRef.current) return
      setCopied(true)
      setTimeout(() => { if (mountedRef.current) setCopied(false) }, 1000)
    }).catch(() => {})
  }
  const moveToAccount = () => {
    const model = accountModel(roster)
    if (model === undefined) { actions?.showDetails?.(bot?.id ?? sessionId); return }
    if (model === bot?.model || typeof actions?.updateBot !== 'function') return
    const token = interactionToken
    setError('')
    void Promise.resolve(actions.updateBot(bot.id, { model })).catch((failure) => {
      if (!isCurrentToken(token)) return
      setError(hostText(failure?.message ?? String(failure)))
    })
  }
  const listed = accountModel(roster)
  useEffect(() => {
    setRetry('idle')
    setSwitching('idle')
    setDismissing('idle')
    setJoining(null)
    setKeyingTarget(null)
    setError('')
  }, [interactionToken])
  useEffect(() => {
    setKeyingTarget(null)
  }, [keyTarget])
  useEffect(() => {
    if (!interactive) {
      setJoining(null)
      setKeyingTarget(null)
    }
  }, [interactive])
  useEffect(() => {
    if (joining === null) return undefined
    if (!interactive || joining.token !== interactionToken) { setJoining(null); return undefined }
    if (joining.attempt !== null && signInAttempt !== null && signInAttempt !== joining.attempt) {
      setJoining(null)
      return undefined
    }
    if (!signedIn) {
      if (joining.attempt !== null && signInAttempt !== joining.attempt) setJoining(null)
      return undefined
    }
    if (bot === undefined || bot.model !== joining.from) { setJoining(null); return undefined }
    if (listed !== undefined) { setJoining(null); moveToAccount(); return undefined }
    void actions?.refreshModels?.()
    const timer = setTimeout(() => { setJoining(null); actions?.showDetails?.(bot.id ?? sessionId) }, ACCOUNT_MODELS_WAIT_MS)
    return () => clearTimeout(timer)
  }, [joining, interactive, interactionToken, signInAttempt, signedIn, listed, bot?.model])
  const label = t('{name} stopped: {reason}. {hint}', { name: bot.name, reason, hint })
  const settled = () => {
    const failBadges = [
      renderRepeatBadge(repeatCount, 'repeat'),
      facts.length > 0
        ? h('span', { key: 'toggle', className: 'bt-fail-row-toggle-label' }, open ? t('Hide details') : t('Details'))
        : null,
    ].filter(Boolean)
    return h(DeepViewRow, {
      className: 'bt-event bt-event-error bt-fail-row',
      headClassName: facts.length > 0 ? 'bt-fail-row-toggle' : '',
      isError: true,
      label,
      summary: detail && !open ? h('span', { className: 'bt-fail-row-reason', 'data-provider-reason': '' }, detail) : null,
      summaryTitle: detail || undefined,
      badges: failBadges.length > 0 ? failBadges : null,
      hasBody: facts.length > 0,
      expanded: open,
      onToggle: facts.length > 0 ? () => setOpen(value => !value) : null,
      dataAttrs: { role: 'status', title },
    },
    h('div', { className: 'bt-fail-row-details' },
      h('dl', null, facts.map(([name, labelText, value]) => [h('dt', { key: `${name}:t` }, labelText), h('dd', { key: `${name}:d` }, value)])),
      h('button', { type: 'button', className: 'bt-fail-copy', onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon), copied ? t('Copied') : t('Copy'))))
  }
  if (!interactive) return settled()

  const official = provider === OFFICIAL
  const canSignIn = typeof actions.signIn === 'function' && actions.canSignIn?.() === true
  const keyHere = typeof actions.setProviderKey === 'function' && provider !== undefined
  const keyElsewhere = official && actions.openHarnessOnboarding ? () => actions.openHarnessOnboarding(OFFICIAL) : manageModels(actions)
  const viaAccount = () => {
    if (signedIn) { moveToAccount(); return }
    const returned = actions.signIn()
    const attempt = typeof returned === 'number' ? returned : actions.signInAttempt?.()
    setJoining({
      from: bot.model,
      token: interactionToken,
      attempt: tracksSignIn && typeof attempt === 'number' ? attempt : null,
    })
  }
  const cancelJoining = fn => (typeof fn === 'function'
    ? (...args) => {
        setJoining(null)
        return fn(...args)
      }
    : undefined)
  const toggleKeying = () => {
    setJoining(null)
    setKeyingTarget(value => (value === keyTarget ? null : keyTarget))
  }
  const withBotName = (list) => (Array.isArray(list)
    ? list.map(entry => (entry && typeof entry === 'object' && !entry.name && bot?.name ? { ...entry, name: bot.name } : entry))
    : [])
  const startCleanPart = () => {
    if (switching !== 'idle' || typeof actions.groupNewPart !== 'function') return
    const token = interactionToken
    setJoining(null)
    setSwitching('busy')
    setError('')
    void Promise.resolve(actions.groupNewPart(room.id, { botIds: [bot.id] }))
      .then((result) => {
        if (!isCurrentToken(token)) return
        const switched = Array.isArray(result?.switched) ? result.switched : []
        if (switched.length > 0) {
          setSwitching('sent')
          return
        }
        const normalized = result && typeof result === 'object'
          ? {
              ...result,
              alreadyClean: withBotName(result.alreadyClean),
              skipped: withBotName(result.skipped),
            }
          : result
        setSwitching('idle')
        setError(formatGroupNewPartOutcome(normalized).text)
      }, (failure) => {
        if (!isCurrentToken(token)) return
        setSwitching('idle')
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  const runs = {
    key: keyHere ? toggleKeying : cancelJoining(keyElsewhere),
    rekey: keyHere ? toggleKeying : cancelJoining(keyElsewhere),
    'sign-in': viaAccount,
    'use-account': viaAccount,
    'sign-in-again': cancelJoining(() => actions.signIn()),
    'new-part': typeof actions.groupNewPart === 'function' ? startCleanPart : undefined,
    model: typeof actions.showDetails === 'function' ? () => { setJoining(null); actions.showDetails(bot.id) } : undefined,
    'model-settings': cancelJoining(manageModels(actions)),
  }
  const fixes = fixesFor(reply.code, { canSignIn, official, topUp: topUp !== undefined, onAccount: provider === ACCOUNT })
    .filter(fix => fix === 'top-up' || runs[fix] !== undefined)
  const repeatedCleanPart = !fixes.includes('new-part')
    && repeatCount >= 2
    && isConsecutiveRecoverableCode(reply.code, status)
    && typeof actions.groupNewPart === 'function'
  const hasResumeTarget = memberSessionId !== undefined || blocked?.code === 'PART_SWITCH_FAILED'
  const retrying = reply.delegated !== true
    && hasResumeTarget
    && typeof actions.resume === 'function'
    && retryShownForFailure(bot, reply.code, memberSessionId)
  const retryFirst = retrying && (fixes.length === 0 || CREDENTIAL_CODES.has(reply.code))
  const resume = () => {
    if (retry !== 'idle') return
    const token = interactionToken
    setJoining(null)
    setRetry('busy')
    setError('')
    void Promise.resolve(actions.resume(bot.id, { ...(memberSessionId === undefined ? {} : { sessionId: memberSessionId }), roomId: room.id }))
      .then((result) => {
        if (!isCurrentToken(token)) return
        if (result === false || result?.resumed === false) {
          setRetry('idle')
          return
        }
        setRetry('sent')
        onWake?.()
      }, (failure) => {
        if (!isCurrentToken(token)) return
        setRetry('idle')
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  const markDismissed = (token = interactionToken, primaryKey = dismissKey, fallbackKey = fallbackDismissKey) => {
    const keysToPersist = [primaryKey, fallbackKey].filter(Boolean)
    if (keysToPersist.length > 0) {
      recordDismissedGroupFailures(keysToPersist)
    }
    if (!isCurrentToken(token)) return
    setJoining(null)
    setKeyingTarget(null)
    if (primaryKey !== null) {
      setDismissedKey(primaryKey)
    } else {
      setDismissedToken(token)
    }
  }
  const dismiss = () => {
    if (dismissing !== 'idle') return
    const token = interactionToken
    const primaryKey = dismissKey
    const fallbackKey = fallbackDismissKey
    setJoining(null)
    setKeyingTarget(null)
    if (blocked === undefined || typeof actions.dismissBlocked !== 'function') {
      markDismissed(token, primaryKey, fallbackKey)
      return
    }
    setDismissing('busy')
    setError('')
    void Promise.resolve(actions.dismissBlocked(bot.id, blocked.at))
      .then(() => {
        if (isCurrentToken(token)) setDismissing('idle')
        markDismissed(token, primaryKey, fallbackKey)
      }, (failure) => {
        if (!isCurrentToken(token)) return
        setDismissing('idle')
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  const button = (fix, primary) => {
    const className = primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm'
    if (fix === 'top-up') {
      return h('a', { key: fix, className: `${className} bt-fail-link`, href: reply.code === 'ACCOUNT_QUOTA' ? topUp : TOP_UP_URL, target: '_blank', rel: 'noopener noreferrer' }, FIX_LABELS[fix]())
    }
    if (fix === 'new-part') {
      return h('button', { key: fix, type: 'button', className, disabled: switching !== 'idle', onClick: startCleanPart }, switching === 'idle' ? FIX_LABELS[fix](reply.code) : t('Starting a new part…'))
    }
    const toggles = keyHere && (fix === 'key' || fix === 'rekey')
    return h('button', { key: fix, type: 'button', className, 'aria-expanded': toggles ? keying : undefined, onClick: () => runs[fix]() }, FIX_LABELS[fix](signedIn))
  }
  const paused = PAUSED_CODES.has(reply.code)
  const retryButton = primary => h('button', {
    key: 'retry',
    type: 'button',
    className: primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm',
    disabled: retry !== 'idle',
    onClick: resume,
  }, retry === 'idle' ? (paused ? t('Continue') : t('Retry')) : (paused ? t('Continuing…') : t('Retrying…')))
  const cleanPartButton = repeatedCleanPart
    ? h('button', {
        key: 'new-part',
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: switching !== 'idle',
        onClick: startCleanPart,
      }, switching === 'idle' ? t('Start a clean part') : t('Starting a new part…'))
    : null
  const dismissButton = h('button', {
    key: 'dismiss',
    type: 'button',
    className: 'bt-soft bt-soft-sm bt-fail-dismiss',
    disabled: dismissing !== 'idle',
    onClick: dismiss,
  }, t('Dismiss'))
  const actionRow = retryFirst
    ? [retryButton(true), ...fixes.map(fix => button(fix, false)), cleanPartButton, dismissButton]
    : [...fixes.map((fix, index) => button(fix, index === 0)), retrying ? retryButton(false) : null, cleanPartButton, dismissButton]

  return h('div', { className: 'bt-fail bt-group-fail', role: 'status', title },
    h('div', { className: 'bt-fail-head' },
      h('span', { className: 'bt-fail-dot', 'aria-hidden': true }),
      h('span', { className: 'bt-fail-text' }, label),
      renderRepeatBadge(repeatCount, 'repeat')),
    detail ? h('div', { className: 'bt-fail-reason', 'data-provider-reason': '' }, detail) : null,
    repeatedCleanPart ? h('div', { className: 'bt-fail-hint' }, t('Failed {count} times in a row. Starting a clean part can clear stuck context or upstream blocks.', { count: repeatCount })) : null,
    h('div', { className: 'bt-fail-actions' }, actionRow),
    keying && keyHere ? h(ModelKeyCard, { key: keyTarget, model: { provider, providerName: providerName(roster, provider) }, actions, onSaved: () => setKeyingTarget(null) }) : null,
    error ? h('div', { className: 'bt-fail-error', role: 'alert' }, error) : null,
    facts.length > 0
      ? h('div', { className: 'bt-fail-tech bt-group-fail-tech' },
          h('button', {
            type: 'button',
            className: 'bt-fail-tech-toggle',
            'aria-expanded': open,
            onClick: () => setOpen(value => !value),
          },
          h('span', { className: 'bt-fail-tech-chev', 'aria-hidden': true }, h(open ? ChevronDownIcon : ChevronRightIcon)),
          h('span', null, open ? t('Hide details') : t('Details'))),
          open
            ? h('div', { className: 'bt-group-fail-details' },
                h('dl', null, facts.map(([name, labelText, value]) => [h('dt', { key: `${name}:t` }, labelText), h('dd', { key: `${name}:d` }, value)])),
                h('button', { type: 'button', className: 'bt-mini bt-fail-copy', onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon), copied ? t('Copied') : t('Copy')))
            : null)
      : null)
}

export const TURN_ERROR_CSS = `
.bt-fail{display:flex;flex-direction:column;gap:10px;margin:4px 0 6px;width:max-content;max-width:min(550px,86%);padding:12px 14px;border-radius:16px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);box-sizing:border-box;color:var(--bt-ink);font-size:14px;line-height:20px}
.bt-fail[data-settled]{gap:4px;margin:2px 0 4px;padding:8px 12px;border-radius:12px;background:color-mix(in srgb,var(--bt-danger) 5%,transparent);box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--bt-danger) 20%,var(--bt-line));color:var(--bt-ink-2);font-size:13px;line-height:18px}
.bt-fail-head{display:flex;align-items:flex-start;gap:8px;min-width:0}
.bt-fail-dot{flex:none;width:7px;height:7px;margin-top:6.5px;border-radius:50%;background:var(--bt-danger)}
.bt-fail[data-settled] .bt-fail-dot{margin-top:5.5px}
.bt-fail-text{min-width:0;overflow-wrap:anywhere}
.bt-fail-count{flex:none;display:inline-flex;align-items:center;justify-content:center;height:18px;padding:0 6px;margin-top:1px;border-radius:999px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:11px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-fail[data-settled] .bt-fail-count{margin-top:0}
.bt-fail-reason{margin-left:15px;padding:6px 10px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:17px;overflow-wrap:anywhere;user-select:text}
.bt-fail[data-settled] .bt-fail-reason{background:none;padding:0;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-fail-hint{margin-left:15px;font-size:12px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-fail-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-left:15px}
.bt-fail-actions .bt-fail-go{height:28px;padding:0 12px;font:inherit;font-size:12px}
.bt-fail-link{display:inline-flex;align-items:center;box-sizing:border-box;text-decoration:none}
.bt-fail:has(.bt-model-key){width:min(480px,86%)}
.bt-fail .bt-q.bt-model-key{margin:0 0 0 15px;width:auto;padding:0;background:none;box-shadow:none;border-radius:0;animation:none}
.bt-fail-error{margin-left:15px;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-fail-tech{margin-left:15px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-fail-tech summary{display:inline-flex;align-items:center;gap:4px;min-height:24px;padding:2px 7px 2px 4px;margin-left:-4px;border-radius:6px;list-style:none;width:max-content;cursor:pointer;color:var(--bt-ink-3);transition:background-color .12s ease,color .12s ease}
.bt-fail-tech summary::-webkit-details-marker{display:none}
.bt-fail-tech summary:hover{background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-fail-tech summary:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-fail-tech-chev{flex:none;display:inline-flex;align-items:center;color:inherit;transition:${spring(SPRING_SLIDE, 'transform')}}
.bt-fail-tech-chev svg{width:12px;height:12px}
.bt-fail-tech[open] .bt-fail-tech-chev{transform:rotate(90deg)}
@supports selector(::details-content){.bt-fail-tech{interpolate-size:allow-keywords}.bt-fail-tech::details-content{overflow:hidden;block-size:0;opacity:0;transition:block-size ${SPRING_SLIDE.duration}ms ${SPRING_SLIDE.easing},opacity .15s ease,content-visibility ${SPRING_SLIDE.duration}ms allow-discrete}.bt-fail-tech[open]::details-content{block-size:auto;opacity:1}body[data-bt-effects=off] .bt-fail-tech::details-content{transition:none}@media (prefers-reduced-motion:reduce){.bt-fail-tech::details-content{transition:none}}}
@media (prefers-reduced-motion:reduce){.bt-fail-tech-chev{transition:none}}
body[data-bt-effects=off] .bt-fail-tech-chev{transition:none}
.bt-fail-tech dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;margin:6px 0}
.bt-fail-tech dt{color:var(--bt-ink-3)}
.bt-fail-tech dd{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text}
.bt-fail-copy{display:inline-flex;align-items:center;gap:4px}
.bt-fail-copy svg{width:13px;height:13px}
.bt-fail.bt-group-fail{margin:6px auto;width:min(580px,92%);max-width:min(580px,92%);box-shadow:inset 0 0 0 1px var(--bt-line),var(--bt-card-shadow)}
.bt-fail.bt-group-fail:has(.bt-model-key){width:min(580px,92%)}
.bt-fail-dismiss{background:transparent;color:var(--bt-ink-2)}
.bt-fail-dismiss:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-group-fail-tech{margin-left:0;padding-top:8px;border-top:1px solid var(--bt-line);display:flex;flex-direction:column;gap:8px}
.bt-fail-tech-toggle{display:inline-flex;align-items:center;gap:4px;min-height:28px;width:max-content;padding:2px 4px;margin-left:-4px;border:0;border-radius:6px;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer}
.bt-fail-tech-toggle:hover{color:var(--bt-ink)}
.bt-fail-tech-toggle:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-fail-tech-toggle .bt-fail-tech-chev{justify-content:center;width:14px;height:14px}
.bt-group-fail-details{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:8px 10px;border-radius:12px;background:var(--bt-hover);box-shadow:inset 0 0 0 1px var(--bt-line)}
.bt-group-fail-details dl{margin:0;min-width:0;flex:1 1 auto}
.bt-group-fail-details .bt-fail-copy{flex:none;min-height:28px;padding:0 8px;border:0;border-radius:6px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer}
.bt-group-fail-details .bt-fail-copy:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-event.bt-fail-row{margin:6px auto;max-width:min(580px,92%);text-align:left;box-sizing:border-box}
.bt-event.bt-fail-row .bt-fail-row-details{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-event.bt-fail-row .bt-fail-row-details dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;margin:0 0 6px}
.bt-event.bt-fail-row .bt-fail-row-details dt{color:var(--bt-ink-3)}
.bt-event.bt-fail-row .bt-fail-row-details dd{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text}
.bt-event.bt-fail-row .bt-fail-copy{height:24px;padding:0 8px;border:0;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer}
.bt-event.bt-fail-row .bt-fail-copy:hover{background:var(--bt-active);color:var(--bt-ink)}
`
