// Pure turn-failure copy and facts formatters kept in their own module so bundlers
// can place them in lazy turn-error chunks while `turn-error-model.js` and
// `turn-error-lazy.js` still re-export them as a single source of truth.
import { isAuthLikeFailure, knownFailure } from './diagnostics.js'
import { t } from './i18n.js'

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

// The sentence for one failure. `status` is the HTTP status, when the host has it.
export function failureText(code, { name, provider, status } = {}) {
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
    case 'INPUT_CONTENT_BLOCKED': return t('The model service blocked this input.')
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
    case 'REQUEST_TOO_LARGE': return status === undefined
      ? t('This request is too large for {provider}. Start a new part or send less content.', { provider })
      : t('{provider} rejected this request because it is too large ({status}). Start a new part or send less content.', { provider, status })
    case 'TOOL_HISTORY_INVALID': return t('This conversation has an incomplete tool call in its history. Start a new part to continue.')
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
