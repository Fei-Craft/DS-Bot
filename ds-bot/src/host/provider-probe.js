// Direct HTTP and stream probing helpers for provider discovery and connection tests.
// Keeps credential redaction, bounded body reads, no-redirect enforcement, and protocol
// request shapes isolated from provider settings persistence in `providers.js`.

import { maskSecrets } from '../shared/secret-mask.js'
import { readBoundedText } from '../shared/http-bounded-text.js'
import { stableCacheKey } from './cache-key.js'
import { sanitizeMaxTokens } from './provider-schema.js'

export const PROBE_TIMEOUT_MS = 20_000
const MAX_PROBE_BODY_BYTES = 64 * 1024
const MAX_LISTING_BODY_BYTES = 4 * 1024 * 1024
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_ERROR_CHARS = 240
const TEST_MAX_TOKENS = 16
const OPENCODE_SESSION_HEADER = 'x-opencode-session'
const OPENCODE_PROVIDERS = new Set(['opencode', 'opencode-go'])
const OPENCODE_HOST = 'opencode.ai'

function isOpenCodeRoute(provider, baseURL) {
  if (typeof provider === 'string' && OPENCODE_PROVIDERS.has(provider)) return true
  if (typeof baseURL !== 'string' || baseURL === '') return false
  try {
    return new URL(baseURL).hostname === OPENCODE_HOST
  } catch {
    return false
  }
}

function probeSessionId(provider, model) {
  return stableCacheKey(
    'provider-test',
    typeof provider === 'string' && provider !== '' ? provider : 'unknown',
    typeof model === 'string' ? model : '',
  )
}

const capacity = (...candidates) => {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

const nonEmpty = (...candidates) => {
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

export const isAuthStatus = status => status === 401 || status === 403

export function sanitizeProbeError(raw, secret) {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (typeof secret === 'string' && secret.length >= 4) {
    text = text.replaceAll(secret, '[REDACTED]')
  }
  text = maskSecrets(text).replace(/\s+/g, ' ').trim()
  if (text.length > MAX_ERROR_CHARS) return `${text.slice(0, MAX_ERROR_CHARS - 1)}…`
  return text
}

const PROVIDER_ERROR_HEAD = /^\s*[^{}\r\n]{0,128}?\bapi\s+error\s*\(\s*([45]\d\d)\s*\)\s*:\s*/i
const STATUS_HEAD = /^\s*(?:provider\s+)?(?:answered|returned|status(?:\s+code)?|error\s+code|HTTP(?:\/[\d.]+)?)[:_ =]+([45]\d\d)(?:\s*:\s*|\s+|$)/i
// SDKs may prefix a JSON body or a status phrase with a bare (sometimes repeated)
// status. Don't interpret elapsed times, item counts or token limits as HTTP.
const BARE_STATUS = /^\s*([45]\d\d)(?:\s*:\s*|\s*$|\s+(?=(?:[45]\d\d\s+)?(?:[{[]|(?:bad request|unauthorized|forbidden|not found|too many requests|internal server error|unknown model|model_not_found|invalid model|no such model|(?:the (?:requested )?)?model|models(?=\/))\b)))/i

function statusHead(text) {
  return STATUS_HEAD.exec(text) ?? BARE_STATUS.exec(text)
}

export function statusFromError(error) {
  const direct = Number(error?.status ?? error?.statusCode ?? error?.failure?.status ?? error?.failure?.statusCode)
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
  const match = PROVIDER_ERROR_HEAD.exec(message)
    ?? statusHead(message)
    ?? /^HTTP_([45]\d\d)$/i.exec(String(error?.code ?? ''))
    ?? /\b(?:(?:answered|returned|status(?:\s+code)?|error\s+code|HTTP(?:\/[\d.]+)?)[:_ =]+)([45]\d\d)\b/i.exec(message)
  return match ? Number(match[1]) : undefined
}

export function codeFromStatus(status, mode = 'model') {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 404) return mode === 'model' ? 'UNKNOWN_MODEL' : 'NOT_FOUND'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 422) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return 'HTTP_ERROR'
}

function isRedirectError(error) {
  const msg = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.toLowerCase()
  return msg.includes('redirect')
}

function isTimeoutError(error, signal) {
  if (signal?.aborted) {
    const reason = signal.reason
    if (reason?.code === 'TIMEOUT' || reason?.name === 'TimeoutError' || reason?.name === 'AbortError') return true
    return true
  }
  return error?.code === 'TIMEOUT' || error?.name === 'TimeoutError' || error?.name === 'AbortError'
}

const FIRST_SSE_EVENT_RE = /(?:^|\r?\n)data:\s*\S[\s\S]*?\r?\n\r?\n/

function detailMessage(detail) {
  return nonEmpty(detail, detail?.message, detail?.detail)
}

function errorFromObject(parsed) {
  if (Array.isArray(parsed)) return errorFromObject(parsed[0])
  if (!parsed || typeof parsed !== 'object') return undefined
  if (parsed.error && typeof parsed.error === 'object') {
    return nonEmpty(parsed.error.message, detailMessage(parsed.error.detail), parsed.error.status, parsed.error.type)
  }
  if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error.trim()
  if (parsed.type === 'error') return nonEmpty(parsed.message, detailMessage(parsed.detail))
  return undefined
}

function extractApiError(text, { requireErrorKey = false } = {}) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return undefined
  try {
    const parsed = JSON.parse(trimmed)
    const explicit = errorFromObject(parsed)
    if (explicit !== undefined) return explicit
    if (!requireErrorKey && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return nonEmpty(parsed.message, detailMessage(parsed.detail))
    }
    return undefined
  } catch {
    return undefined
  }
}

// A status alone cannot distinguish a missing model from a missing API route.
function identifiesMissingModel(status, detail, code, type, parameterError, model) {
  if (status !== undefined && status !== 400 && status !== 404) return false
  if (/^(?:model_not_found|unknown_model|no_such_model)$/i.test(code)) return true
  if (parameterError?.param === 'model' && /^(?:invalid_value|not_found|invalid_model)$/i.test(code)) return true
  const message = String(detail ?? '').trim()
  if (String(type ?? '').toLowerCase() === 'not_found_error' && /^model:\s+\S+/i.test(message)) return true
  // In "endpoint for this model is not found", the missing resource is the route.
  if (/(?<![\w-])(?:endpoints?|routes?|paths?|urls?|methods?)(?![\w-])[^\r\n.!?]{0,80}\bmodels?\b/i.test(message)) return false
  // Some providers return only a parameter and a generic error type on 404.
  // Keep these together: a gateway can wrap an unrelated parameter error.
  if (status === 404 && parameterError?.param === 'model' &&
    [parameterError.type, parameterError.code].some(value => /^(?:not_found_error|invalid_request_error)$/i.test(value))) return true
  // Without quotes, "model endpoint not found" can describe the route.
  // Only accept a bare identifier when it is the model we probed.
  const bare = /\bmodel\s+([\w./:-]{1,200})\s+(?:does not exist|not exist|(?:(?:is|was)\s+)?not found)\b/i.exec(message)
  if (bare && bare[1] === (typeof model === 'string' ? model : model?.id)) return true
  if (/^(?:invalid model:\s*\S|no such model\b)|\bmodel\s+[\w./:-]+\s+is unknown\b/i.test(message)) return true
  return /^\s*unknown model(?:\s*[:.]\s*|\s*$)|\bmodel_not_found\b|\bmodel(?:\s+['"\x60][^'"\x60\r\n]{1,200}['"\x60])?\s+(?:does not exist|not exist|(?:(?:is|was)\s+)?not found)\b|(?<![\w/-])models\/[\w./:-]+\s+(?:is\s+)?not found\b/i.test(message)
}

function modelMissingFromBody(status, text, model, rawCode, rawType) {
  if (status !== undefined && status !== 400 && status !== 404) return false
  // Responses SDKs may echo the same status in both the wrapper and plain-text body.
  for (let i = 0; i < 2; i++) {
    const head = statusHead(text)
    if (!head) break
    if (Number(head[1]) !== status) return false
    text = text.slice(head[0].length)
  }
  let parsed
  try { parsed = JSON.parse(text) } catch { /* plain text is supported below */ }
  if (Array.isArray(parsed)) parsed = parsed[0]
  // Only inspect known error envelopes. A nested denial takes priority over model hints.
  const error = parsed?.error
  const fields = [error?.detail, parsed?.detail, error, parsed]
    .filter(value => value && typeof value === 'object' && !Array.isArray(value))
  let detail = extractApiError(text) ?? (parsed === undefined ? text : undefined)
  // Gateways can wrap SDK-prefixed errors in a successful JSON or SSE response.
  for (let i = 0; i < 2; i++) {
    const prefix = statusHead(detail)
    if (!prefix) break
    if (prefix[1] !== '400' && prefix[1] !== '404') return false
    detail = detail.slice(prefix[0].length)
  }
  const embedded = statusFromError({ message: detail })
  if (embedded !== undefined && embedded !== 400 && embedded !== 404) return false
  for (const field of [...fields, { code: rawCode, type: rawType }]) {
    for (const value of [field.status, field.statusCode, field.code, field.type]) {
      const http = /^(?:HTTP_)?([1-5]\d\d)$/i.exec(value)
      if (http && !['400', '404'].includes(http[1])) return false
      if (/^(?:permission_denied|unauthenticated|resource_exhausted|unavailable|internal)$/i.test(value)) return false
      if (/^(?:authentication|permission|rate_limit|overloaded|api|server|quota|authorization|billing|timeout)(?:_error)?$/i.test(value)) return false
    }
  }
  const first = key => fields.find(field => field[key] != null)?.[key]
  return identifiesMissingModel(status, detail, first('code') ?? rawCode, first('type') ?? rawType, fields.find(field => field.param != null), model)
}

function modelMissingFromStream(status, failure, model) {
  const code = String(failure?.code ?? '')
  if (/^(?:AUTH|RATE_LIMIT|QUOTA|TIMEOUT|TRANSPORT|ABORTED)$/i.test(code)) return false
  // Without either signal, the caller reports a transport or generic server failure.
  if (status === undefined && (!code || /^SERVER$/i.test(code))) return false
  let message = String(failure?.message ?? (typeof failure === 'string' ? failure : ''))
  const envelope = PROVIDER_ERROR_HEAD.exec(message)
  if (envelope) {
    if (Number(envelope[1]) !== status) return false
    message = message.slice(envelope[0].length)
  }
  // SERVER is a generic adapter classification, not the provider's error code.
  return modelMissingFromBody(status, message, model, /^SERVER$/i.test(code) ? undefined : code, failure?.type)
}

function extractSseError(text, model) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    const found = extractApiError(payload, { requireErrorKey: true })
    if (found !== undefined) return { detail: found, modelMissing: modelMissingFromBody(undefined, payload, model) }
  }
  return undefined
}

function formatHttpFailure(status, bodyText, secret) {
  const detail = extractApiError(bodyText)
  if (detail !== undefined) return sanitizeProbeError(`HTTP ${status}: ${detail}`, secret)
  if (isAuthStatus(status)) return `HTTP ${status}: check the API key`
  return `HTTP ${status}`
}

function parseDeepSeekListing(body) {
  const rows = Array.isArray(body?.data)
    ? body.data.map(raw => ({ raw }))
    : (body?.models && typeof body.models === 'object' && !Array.isArray(body.models)
        ? Object.entries(body.models)
            .filter(([, raw]) => raw !== null && typeof raw === 'object' && !Array.isArray(raw))
            .map(([key, raw]) => ({ key, raw }))
        : null)
  if (rows === null) {
    throw Object.assign(new Error('The endpoint model listing has no "data" array; add models by id.'), { code: 'DISCOVERY_FAILED' })
  }
  const seen = new Set()
  const out = []
  for (const { key, raw } of rows) {
    if (!raw || typeof raw !== 'object') continue
    const id = nonEmpty(key, raw.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : undefined
    const name = nonEmpty(raw.name, raw.display_name, raw.displayName)
    const contextWindow = capacity(caps?.context_window, caps?.contextWindow, raw.contextWindow, raw.context_window, raw.context_length, raw.max_input_tokens)
    const maxTokens = sanitizeMaxTokens(contextWindow, capacity(caps?.max_output_tokens, caps?.maxOutputTokens, raw.maxOutputTokens, raw.max_output_tokens, raw.maxTokens, raw.max_tokens))
    const rawMods = caps?.input_modalities ?? caps?.inputModalities ?? raw.inputModalities ?? raw.input_modalities ?? raw.input
    const inputModalities = Array.isArray(rawMods) ? rawMods.filter(item => item === 'text' || item === 'image') : []
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(inputModalities.length > 0 ? { inputModalities } : {}),
    })
  }
  return out
}

// Queries DeepSeek's listing endpoint (`{origin}/models` with `x-api-key`, matching
// `dsh-llm-deepseek-api-key`). When that returns 404 on a same-origin Anthropic proxy
// (or mock server), falls back once to `{root}/v1/models` on the same origin.
export async function fetchDeepSeekListing({ baseURL, apiKey, signal, fetchImpl = globalThis.fetch }) {
  const origin = new URL(baseURL).origin
  const originUrl = new URL('/models', origin).href
  const trimmed = baseURL.replace(/\/+$/, '')
  const root = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed
  const v1Url = `${root}/v1/models`
  const candidates = [{ url: originUrl, extra: {} }]
  try {
    if (v1Url !== originUrl && new URL(v1Url).origin === origin) {
      candidates.push({ url: v1Url, extra: { 'anthropic-version': ANTHROPIC_VERSION } })
    }
  } catch {}
  let response
  let lastUrl = originUrl
  for (let i = 0; i < candidates.length; i += 1) {
    const { url, extra } = candidates[i]
    lastUrl = url
    const headers = new Headers({ accept: 'application/json', ...extra })
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
    try {
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal })
    } catch (error) {
      if (isTimeoutError(error, signal)) throw Object.assign(new Error('Connection timed out'), { code: 'TIMEOUT' })
      if (isRedirectError(error)) throw Object.assign(new Error('The endpoint redirected the request; enter the final URL directly'), { code: 'DISCOVERY_FAILED' })
      throw Object.assign(new Error(sanitizeProbeError(`could not reach ${url}`, apiKey)), { code: 'DISCOVERY_FAILED' })
    }
    if (response.status === 404 && i + 1 < candidates.length) {
      await response.body?.cancel?.().catch(() => {})
      continue
    }
    break
  }
  if (!response.ok) {
    const errText = await readBoundedText(response, MAX_PROBE_BODY_BYTES, { onOverflow: 'truncate' }).catch(() => '')
    throw Object.assign(new Error(formatHttpFailure(response.status, errText, apiKey)), { code: 'DISCOVERY_FAILED', status: response.status })
  }
  const text = await readBoundedText(response, MAX_LISTING_BODY_BYTES, {
    onOverflow: 'throw',
    overflowError: () => Object.assign(new Error(`Response exceeded ${MAX_LISTING_BODY_BYTES} bytes`), { code: 'DISCOVERY_FAILED' }),
  })
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw Object.assign(new Error(sanitizeProbeError(`${lastUrl} did not answer with JSON`, apiKey)), { code: 'DISCOVERY_FAILED' })
  }
  return parseDeepSeekListing(parsed)
}

function buildProbeRequest({ provider, baseURL, api, apiKey, extraHeaders, model, useMaxCompletionTokens = false }) {
  const base = baseURL.replace(/\/+$/, '')
  const headers = new Headers()
  if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (typeof value === 'string') headers.set(name, value)
    }
  }
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json')
  if (isOpenCodeRoute(provider, baseURL) && !headers.has(OPENCODE_SESSION_HEADER)) {
    const sessionId = probeSessionId(provider || OPENCODE_HOST, model)
    if (sessionId !== undefined) headers.set(OPENCODE_SESSION_HEADER, sessionId)
  }
  if (api === 'anthropic-messages') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base
    headers.set('anthropic-version', ANTHROPIC_VERSION)
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
    return {
      url: `${root}/v1/messages`,
      headers,
      body: { model, max_tokens: TEST_MAX_TOKENS, messages: [{ role: 'user', content: 'Hi' }], stream: false },
    }
  }
  if (api === 'google-generative-ai') {
    if (apiKey !== undefined) headers.set('x-goog-api-key', apiKey)
    return {
      url: `${base}/models/${encodeURIComponent(model)}:generateContent`,
      headers,
      body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }], generationConfig: { maxOutputTokens: TEST_MAX_TOKENS } },
    }
  }
  if (api === 'openai-responses') {
    if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
    return {
      url: `${base}/responses`,
      headers,
      body: { model, input: 'Hi', max_output_tokens: TEST_MAX_TOKENS, stream: false },
    }
  }
  if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
  return {
    url: `${base}/chat/completions`,
    headers,
    body: {
      model,
      messages: [{ role: 'user', content: 'Hi' }],
      ...(useMaxCompletionTokens ? { max_completion_tokens: TEST_MAX_TOKENS } : { max_tokens: TEST_MAX_TOKENS }),
      stream: false,
    },
  }
}

function shouldRetryMaxCompletionTokens(errText) {
  if (typeof errText !== 'string' || errText === '') return false
  const mentionsBoth = /\bmax_tokens\b[\s\S]{0,120}\bmax_completion_tokens\b|\bmax_completion_tokens\b[\s\S]{0,120}\bmax_tokens\b/i.test(errText)
  if (!mentionsBoth) return false
  return /unsupported|not\s+supported|use\s+['"`]?max_completion_tokens|instead/i.test(errText)
}

export async function probeHttpModel({ provider, baseURL, api, apiKey, headers: extraHeaders, model, signal, fetchImpl = globalThis.fetch }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const req = buildProbeRequest({ provider, baseURL, api, apiKey, extraHeaders, model, useMaxCompletionTokens: attempt === 1 })
    let response
    try {
      response = await fetchImpl(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (isTimeoutError(error, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
      if (isRedirectError(error)) {
        return { ok: false, code: 'TRANSPORT', error: 'The endpoint redirected the request; enter the final URL directly' }
      }
      const sysCode = typeof error?.cause?.code === 'string' && error.cause.code !== '' ? ` (${error.cause.code})` : ''
      return { ok: false, code: 'TRANSPORT', error: sanitizeProbeError(`Could not reach ${req.url}${sysCode}`, apiKey) }
    }
    const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (!response.ok) {
      const errText = await readBoundedText(response, MAX_PROBE_BODY_BYTES, { onOverflow: 'truncate' }).catch(() => '')
      if (attempt === 0 && api === 'openai-completions' && response.status === 400 && shouldRetryMaxCompletionTokens(errText) && !signal?.aborted) {
        continue
      }
      return {
        ok: false,
        status: response.status,
        code: codeFromStatus(response.status, 'model'),
        ...(modelMissingFromBody(response.status, errText, model) ? { modelMissing: true } : {}),
        error: formatHttpFailure(response.status, errText, apiKey),
      }
    }
    if (contentType.includes('text/html')) {
      await response.body?.cancel?.().catch(() => {})
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint returned HTML instead of an API response; check the endpoint URL' }
    }
    if (contentType.includes('text/event-stream')) {
      const chunkText = await readBoundedText(response, MAX_PROBE_BODY_BYTES, {
        onOverflow: 'truncate',
        stopWhen: text => FIRST_SSE_EVENT_RE.test(text),
      }).catch(() => '')
      const sseError = extractSseError(chunkText, model)
      if (sseError !== undefined) return { ok: false, code: 'SERVER', ...(sseError.modelMissing ? { modelMissing: true } : {}), error: sanitizeProbeError(sseError.detail, apiKey) }
      return { ok: true }
    }
    const bodyText = await readBoundedText(response, MAX_PROBE_BODY_BYTES, { onOverflow: 'truncate' }).catch(() => '')
    if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(bodyText)) {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint returned HTML instead of an API response; check the endpoint URL' }
    }
    let parsed
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint did not answer with a valid JSON API response; check the endpoint URL' }
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint did not answer with a valid JSON API response; check the endpoint URL' }
    }
    const embeddedError = errorFromObject(parsed)
    if (embeddedError !== undefined) {
      return { ok: false, code: 'SERVER', ...(modelMissingFromBody(undefined, bodyText, model) ? { modelMissing: true } : {}), error: sanitizeProbeError(embeddedError, apiKey) }
    }
    return { ok: true }
  }
  return { ok: false, code: 'INVALID_REQUEST', error: 'HTTP 400' }
}

export async function probeStreamModel({ llm, provider, model, signal, secret, isPiAi = false }) {
  let sawOutput = false
  let finish
  const sessionId = isPiAi === true ? probeSessionId(provider, model) : undefined
  try {
    const iterable = llm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      tools: [],
      maxTokens: TEST_MAX_TOKENS,
      ...(sessionId !== undefined ? { sessionId } : {}),
      purpose: 'provider-test',
      signal,
    })
    for await (const chunk of iterable) {
      if (chunk?.type === 'finish') {
        finish = chunk.reason
        break
      }
      if (
        chunk?.type === 'text-delta'
        || chunk?.type === 'thinking-delta'
        || chunk?.type === 'reasoning-delta'
        || (chunk?.type === 'block-start' && (chunk.blockType === 'text' || chunk.blockType === 'thinking' || chunk.blockType === 'reasoning'))
      ) {
        sawOutput = true
      }
    }
  } catch (error) {
    if (isTimeoutError(error, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
    const status = statusFromError(error)
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : (status ? codeFromStatus(status, 'model') : 'TRANSPORT')
    return {
      ok: false,
      ...(status !== undefined ? { status } : {}),
      code,
      ...(modelMissingFromStream(status, error, model) ? { modelMissing: true } : {}),
      error: sanitizeProbeError(error?.message || String(error), secret),
    }
  }
  if (finish?.kind === 'error') {
    const failure = finish.failure ?? {}
    const status = statusFromError(failure)
    const code = typeof failure.code === 'string' && failure.code !== '' ? failure.code : (status ? codeFromStatus(status, 'model') : 'SERVER')
    return {
      ok: false,
      ...(status !== undefined ? { status } : {}),
      code,
      ...(modelMissingFromStream(status, failure, model) ? { modelMissing: true } : {}),
      error: sanitizeProbeError(failure.message || code, secret),
    }
  }
  if (finish?.kind === 'aborted') {
    if (isTimeoutError(finish.failure, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
    return { ok: false, code: 'ABORTED', error: sanitizeProbeError(finish.failure?.message || 'Test aborted', secret) }
  }
  if (finish?.kind === 'stop' || finish?.kind === 'max-tokens' || finish?.kind === 'tool-calls' || finish?.kind === 'refusal' || sawOutput) {
    return { ok: true }
  }
  return { ok: false, code: 'EMPTY_RESPONSE', error: 'The model returned an empty response' }
}
