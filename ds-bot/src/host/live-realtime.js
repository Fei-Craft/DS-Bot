// Host-side Live voice bridge:
// 1) Prefix-cache-safe per-turn Live voice & workspace context formatting.
// 2) Official-origin-isolated ephemeral session minting for optional native
//    Realtime front-ends (OpenAI Realtime WebRTC & Gemini Live WebSocket).
// Permanent API keys stay strictly on the host and never reach the renderer.

const OPENAI_ORIGIN = 'https://api.openai.com'
const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com'
const DEFAULT_OPENAI_MODEL = 'gpt-4o-realtime-preview'
const DEFAULT_GEMINI_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025'
const GEMINI_LIVE_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained'
const TOKEN_TIMEOUT_MS = 20_000

const MAX_FIELD = 240
const MAX_SELECTION = 400

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const unavailable = message => Object.assign(new Error(message), { code: 'bot/unavailable' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

const isRef = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
const toStringList = value => (Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []))
  .filter(item => typeof item === 'string' && item !== '')
const clipLine = (value, max = MAX_FIELD) => {
  const s = typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : ''
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

// Formats a single-line per-turn Live voice header prepended to the user turn.
// Kept out of the static system prompt so prefix caching remains byte-stable.
export function formatLiveContextHeader(liveContext) {
  if (!liveContext || typeof liveContext !== 'object' || liveContext.active !== true) return ''
  const parts = [
    'Live voice mode: reply conversationally, lead with the conclusion in short spoken sentences, and never read code blocks, stack traces, or long file paths aloud (write details in chat or the workspace and refer to them briefly).',
  ]
  const ws = liveContext.workspace
  if (ws && typeof ws === 'object') {
    const wsBits = []
    const filePath = clipLine(ws.filePath)
    if (filePath) {
      const loc = Number.isInteger(ws.line) && ws.line > 0
        ? (Number.isInteger(ws.endLine) && ws.endLine >= ws.line ? `${filePath}:${ws.line}-${ws.endLine}` : `${filePath}:${ws.line}`)
        : filePath
      wsBits.push(`file=${loc}`)
    }
    const browserTitle = clipLine(ws.browserTitle, 120)
    const browserUrl = clipLine(ws.browserUrl, 200)
    if (browserTitle || browserUrl) {
      wsBits.push(`browser=${browserTitle ? `${browserTitle} (${browserUrl})` : browserUrl}`)
    }
    const tab = clipLine(ws.tab, 40)
    if (tab && wsBits.length === 0) wsBits.push(`panel=${tab}`)
    const selection = clipLine(ws.selection, MAX_SELECTION)
    if (selection) wsBits.push(`selection="${selection}"`)
    if (wsBits.length > 0) parts.push(`Visible workspace: ${wsBits.join('; ')}`)
  }
  return `[Live voice · ${parts.join(' ')}]\n`
}

function originOf(url) {
  if (typeof url !== 'string' || url.trim() === '') return undefined
  try { return new URL(url.trim()).origin } catch { return 'unparseable' }
}

// Resolve an official provider API key with gateway isolation (matching
// deepseek-services.js): inspect profile.baseURL, entry.baseURLEnv, baseUrlEnv,
// and entry.defaultBaseURL across every matching provider entry; block any
// credential ref bound to a non-official origin so proxy keys never leave for
// official OpenAI/Google endpoints.
function resolveProviderKeySpec(ctx, { providerIds, defaultRefs, officialOrigin, baseUrlEnv }) {
  const entries = ctx.llm?.listConfigurableProviders?.() ?? []
  const settings = ctx.get?.('settings')
  const sections = settings?.describe
    ? new Map(settings.describe({ redactSecrets: true }).map(section => [section.ns, section]))
    : null
  const launchEnvironment = ctx.get?.('launchEnvironment')
  const envGet = key => launchEnvironment?.get?.(key)?.value
  // `launchEnvironment.get()` returns only the highest-precedence layer. The local
  // credential provider can still fall back to a LOWER layer for a credential while a
  // higher layer's official base URL masks a lower layer's gateway URL, so check every
  // launch-environment layer explicitly: process -> credential source 'env', and the
  // project/user .env files -> 'project-env' / 'user-env'.
  const ENV_URL_LAYERS = ['process', 'project-env', 'user-env']
  const envGetLayers = (key) => {
    if (typeof launchEnvironment?.getFrom === 'function') {
      const values = []
      for (const layer of ENV_URL_LAYERS) {
        const value = launchEnvironment.getFrom(key, [layer])?.value
        if (typeof value === 'string' && value.trim() !== '') values.push(value)
      }
      return values
    }
    // Lightweight test doubles may expose only the aggregate get().
    const value = envGet(key)
    return typeof value === 'string' && value.trim() !== '' ? [value] : []
  }

  const baseUrlEnvList = toStringList(baseUrlEnv)
  const matched = entries.filter(item => item && providerIds.includes(item.provider))
  const blockedRefs = new Set()
  const explicitOfficialRefs = []
  const explicitEnvBaseRefs = []
  let sawDefaultOfficialProfile = false
  let blockReason = ''

  for (const entry of matched) {
    const profile = sections && Array.isArray(entry.settingsPath)
      ? entry.settingsPath.reduce((val, k) => val?.[k], sections.get(entry.settingsNs)?.value)
      : undefined
    const hasConfiguredProfile = profile !== undefined && profile !== null && typeof profile === 'object'
    const explicitKeyRef = isRef(profile?.apiKeyEnv) ? profile.apiKeyEnv : null

    const envUrlNames = [...toStringList(entry.baseURLEnv), ...baseUrlEnvList]
    const envBase = envUrlNames
      .map(name => envGet(name))
      .find(val => typeof val === 'string' && val.trim() !== '')
    const profileBase = typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== ''
      ? profile.baseURL.trim()
      : (typeof profile?.baseUrl === 'string' && profile.baseUrl.trim() !== '' ? profile.baseUrl.trim() : undefined)
    const entryDefaultBase = typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim() !== ''
      ? entry.defaultBaseURL.trim()
      : (typeof entry.defaultBaseUrl === 'string' && entry.defaultBaseUrl.trim() !== '' ? entry.defaultBaseUrl.trim() : undefined)
    const effectiveBase = profileBase ?? (envBase !== undefined ? envBase.trim() : entryDefaultBase)
    const configuredOrigin = originOf(effectiveBase)

    if (configuredOrigin !== undefined && configuredOrigin !== officialOrigin) {
      if (explicitKeyRef) {
        blockedRefs.add(explicitKeyRef)
      } else {
        // Without an explicit apiKeyEnv on a non-official route, block EVERY
        // default ref (e.g. both GEMINI_API_KEY and GOOGLE_API_KEY) so a
        // secondary gateway credential can never leak to the official origin.
        for (const ref of defaultRefs) blockedRefs.add(ref)
      }
      if (!blockReason) {
        blockReason = `The configured ${entry.provider} endpoint points to a custom gateway; official Realtime requires an official API key.`
      }
      continue
    }
    if (explicitKeyRef) {
      if (!explicitOfficialRefs.includes(explicitKeyRef)) explicitOfficialRefs.push(explicitKeyRef)
      // Without an explicit profile.baseURL, the route depends on env base URL layers
      // (including when a higher env layer sets an empty/whitespace placeholder over a
      // lower layer's gateway URL). Scope this named ref under the env-layer gate so
      // env-sourced credentials fail closed whenever any layer has a gateway URL.
      if (profileBase === undefined && !explicitEnvBaseRefs.includes(explicitKeyRef)) {
        explicitEnvBaseRefs.push(explicitKeyRef)
      }
    } else if (hasConfiguredProfile) {
      sawDefaultOfficialProfile = true
    }
  }

  const blockedEnvRefs = new Set()
  const explicitUsesDefault = explicitOfficialRefs.some(ref => defaultRefs.includes(ref))
  const hasOfficialClaim = ref => explicitOfficialRefs.includes(ref) || (sawDefaultOfficialProfile && defaultRefs.includes(ref))

  // Cross-provider credential isolation: scan ALL configurable provider entries
  // (not only `providerIds`) using effective endpoint precedence
  // (`profile.baseURL` > `entry.baseURLEnv` > `entry.defaultBaseURL`).
  for (const entry of entries) {
    if (!entry || providerIds.includes(entry.provider)) continue
    const profile = sections && Array.isArray(entry.settingsPath)
      ? entry.settingsPath.reduce((val, k) => val?.[k], sections.get(entry.settingsNs)?.value)
      : undefined
    const explicitKeyRef = isRef(profile?.apiKeyEnv) ? profile.apiKeyEnv : null
    const fallbackRefs = explicitKeyRef === null
      ? [...new Set([...toStringList(entry.nativeAuth?.env), ...toStringList(entry.defaultApiKeyEnv)].filter(isRef))]
      : []
    if (!explicitKeyRef && fallbackRefs.length === 0) continue

    const entryEnvUrlNames = toStringList(entry.baseURLEnv)
    const envBase = entryEnvUrlNames
      .map(name => envGet(name))
      .find(val => typeof val === 'string' && val.trim() !== '')
    const profileBase = typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== ''
      ? profile.baseURL.trim()
      : (typeof profile?.baseUrl === 'string' && profile.baseUrl.trim() !== '' ? profile.baseUrl.trim() : undefined)
    const entryDefaultBase = typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim() !== ''
      ? entry.defaultBaseURL.trim()
      : (typeof entry.defaultBaseUrl === 'string' && entry.defaultBaseUrl.trim() !== '' ? entry.defaultBaseUrl.trim() : undefined)
    const effectiveBase = profileBase ?? (envBase !== undefined ? envBase.trim() : entryDefaultBase)
    const effectiveOrigin = originOf(effectiveBase)
    const envLayerGateway = entryEnvUrlNames.some(name =>
      envGetLayers(name).some((value) => {
        const origin = originOf(value)
        return origin !== undefined && origin !== officialOrigin
      }))
    const effectiveNonOfficial = effectiveOrigin !== undefined && effectiveOrigin !== officialOrigin

    if (explicitKeyRef) {
      if (effectiveNonOfficial) {
        blockedRefs.add(explicitKeyRef)
        if (!blockReason && defaultRefs.includes(explicitKeyRef)) {
          blockReason = `Provider "${entry.provider}" shares ${explicitKeyRef} with a custom gateway; official Realtime requires a dedicated official API key.`
        }
      } else if (profileBase === undefined && envLayerGateway) {
        blockedEnvRefs.add(explicitKeyRef)
      }
      continue
    }

    if (effectiveNonOfficial || envLayerGateway) {
      for (const ref of fallbackRefs) {
        // Fallback env declarations (`nativeAuth.env` / `defaultApiKeyEnv`) scope to
        // env-sourced credentials when an official provider profile claims `ref`,
        // preserving official persistent `file` credentials. Without an official
        // profile claim, fail closed across all sources.
        if (effectiveNonOfficial && !hasOfficialClaim(ref)) {
          blockedRefs.add(ref)
        } else {
          blockedEnvRefs.add(ref)
        }
        if (!blockReason && defaultRefs.includes(ref)) {
          blockReason = `Provider "${entry.provider}" shares ${ref} with a custom gateway; official Realtime requires a dedicated official API key.`
        }
      }
    }
  }

  // Check launchEnvironment across EVERY env var name (baseUrlEnv + all matched
  // entries' entry.baseURLEnv): if ANY points at a non-official gateway, defaultRefs
  // in launchEnvironment belong to that gateway and must NEVER be read as official
  // credentials even when a Settings profile overrides baseURL to the official origin.
  const allEnvUrlNames = [...new Set([
    ...baseUrlEnvList,
    ...matched.flatMap(entry => toStringList(entry.baseURLEnv)),
  ])]
  const gatewayEnvName = allEnvUrlNames.find((name) =>
    envGetLayers(name).some((value) => {
      const origin = originOf(value)
      return origin !== undefined && origin !== officialOrigin
    }))
  const envGatewayActive = gatewayEnvName !== undefined
  if (envGatewayActive) {
    for (const ref of [...defaultRefs, ...explicitEnvBaseRefs]) blockedEnvRefs.add(ref)
  }
  if (envGatewayActive && !sawDefaultOfficialProfile && !explicitUsesDefault) {
    for (const ref of defaultRefs) blockedRefs.add(ref)
    if (!blockReason) {
      blockReason = `${gatewayEnvName} points to a custom gateway; official Realtime requires an official API key.`
    }
  }

  // Try explicit official refs first, then fall back to unblocked default refs.
  const orderedCandidates = [
    ...explicitOfficialRefs,
    ...defaultRefs.filter(ref => !explicitOfficialRefs.includes(ref)),
  ]
  const allowedRefs = orderedCandidates.filter(ref => !blockedRefs.has(ref))
  if (allowedRefs.length === 0) {
    return {
      blocked: true,
      ref: defaultRefs[0],
      reason: blockReason || `Configured endpoint points to a custom gateway; official Realtime requires an official API key.`,
    }
  }
  return { blocked: false, refs: allowedRefs, blockedEnvRefs }
}

// The launch environment snapshot has three source layer ids (see
// @deepseek-ai/dsh-credentials-local's local provider): the inherited process env and
// the project/user .env fallbacks. When a gateway base URL is active in any layer, a
// credential ref scoped to that environment carries that gateway's key and must not be
// sent to the official Realtime origins.
const ENV_LAYER_CREDENTIAL_SOURCES = new Set(['env', 'project-env', 'user-env'])

const isAllowedCredentialSource = (ref, source, blockedEnvRefs) => {
  if (!blockedEnvRefs.has(ref)) return true
  // Fail closed when a gateway env URL is active: reject every launch-environment
  // source layer ('env', 'project-env', 'user-env') as well as missing, empty, or
  // whitespace-only sources. Non-env persistent credential stores (e.g. 'file' or
  // read-only enterprise secret stores) remain usable.
  const cleanSource = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return cleanSource !== '' && !ENV_LAYER_CREDENTIAL_SOURCES.has(cleanSource)
}

async function describeCredential(ctx, refs, blockedEnvRefs = new Set()) {
  const credentials = ctx.get?.('credentials')
  for (const ref of refs) {
    if (!isRef(ref)) continue
    try {
      if (typeof credentials?.describe === 'function') {
        const info = await credentials.describe(ref)
        if (info?.configured === true && isAllowedCredentialSource(ref, info?.source, blockedEnvRefs)) {
          return { ref, configured: true }
        }
      } else if (typeof credentials?.get === 'function' && !blockedEnvRefs.has(ref)) {
        const value = await credentials.get(ref)
        if (typeof value === 'string' && value.trim() !== '') return { ref, configured: true }
      }
    } catch {}
    if (!blockedEnvRefs.has(ref)) {
      const envVal = ctx.get?.('launchEnvironment')?.get?.(ref)?.value
      if (typeof envVal === 'string' && envVal.trim() !== '') {
        return { ref, configured: true }
      }
    }
  }
  return null
}

async function resolveCredential(ctx, refs, blockedEnvRefs = new Set()) {
  const credentials = ctx.get?.('credentials')
  for (const ref of refs) {
    if (!isRef(ref)) continue
    try {
      if (typeof credentials?.resolve === 'function') {
        const resolved = await credentials.resolve(ref)
        if (
          typeof resolved?.value === 'string'
          && resolved.value.trim() !== ''
          && isAllowedCredentialSource(ref, resolved?.source, blockedEnvRefs)
        ) {
          return { ref, value: resolved.value.trim() }
        }
      } else if (typeof credentials?.get === 'function' && !blockedEnvRefs.has(ref)) {
        const value = await credentials.get(ref)
        if (typeof value === 'string' && value.trim() !== '') {
          return { ref, value: value.trim() }
        }
      }
    } catch {}
    if (!blockedEnvRefs.has(ref)) {
      const envVal = ctx.get?.('launchEnvironment')?.get?.(ref)?.value
      if (typeof envVal === 'string' && envVal.trim() !== '') {
        return { ref, value: envVal.trim() }
      }
    }
  }
  return null
}

async function describeRealtimeProvider(ctx, kind, { resolveSecret = false } = {}) {
  const spec = kind === 'openai'
    ? resolveProviderKeySpec(ctx, {
        providerIds: ['openai', 'openai-official'],
        defaultRefs: ['OPENAI_API_KEY'],
        officialOrigin: OPENAI_ORIGIN,
        baseUrlEnv: 'OPENAI_BASE_URL',
      })
    : resolveProviderKeySpec(ctx, {
        providerIds: ['google', 'gemini', 'google-gemini'],
        defaultRefs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
        officialOrigin: GEMINI_ORIGIN,
        baseUrlEnv: ['GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'],
      })

  const model = kind === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_GEMINI_MODEL
  if (spec.blocked) {
    return { configured: false, model, reason: spec.reason, ref: spec.ref }
  }
  if (!resolveSecret) {
    const info = await describeCredential(ctx, spec.refs, spec.blockedEnvRefs)
    if (!info) {
      return {
        configured: false,
        model,
        ref: spec.refs[0],
        reason: `API key (${spec.refs[0]}) is not configured under Settings → Models`,
      }
    }
    return { configured: true, model, ref: info.ref }
  }
  const found = await resolveCredential(ctx, spec.refs, spec.blockedEnvRefs)
  if (!found) {
    return {
      configured: false,
      model,
      ref: spec.refs[0],
      reason: `API key (${spec.refs[0]}) is not configured under Settings → Models`,
    }
  }
  return { configured: true, model, ref: found.ref, _secret: found.value }
}

function buildRealtimeInstructions(rt, sessionId) {
  const selfId = rt.selfOf?.(sessionId) ?? sessionId
  const bot = rt.botOf?.(selfId)
  const name = bot?.name || 'DS Bot'
  const role = bot?.role ? ` (${bot.role})` : ''
  return [
    `You are the live voice front-end for ${name}${role} inside DS Bot.`,
    'Keep spoken replies natural, concise, and conclusion-first. Never read code blocks, stack traces, or long file paths aloud.',
    'Whenever the user asks to edit files, run commands, search code, browse the web, or do multi-step work, call dispatch_work (or steer_current_work if already running) so the main Bot executes it with full tools and memory, then briefly confirm what you dispatched.',
    'Only call read_workspace_context when the user asks about something open on screen; respect when workspace context sharing is disabled.',
    'Never claim you approved a permission or entered a secret on the user\'s behalf; remind them to confirm on screen.',
  ].join(' ')
}

const MAX_RESPONSE_BYTES = 256 * 1024

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  const reader = response?.body?.getReader?.()
  if (!reader) {
    const text = typeof response?.text === 'function' ? await response.text() : ''
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw refused('Upstream Realtime response exceeded maximum allowed size')
    }
    return text
  }
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        throw refused('Upstream Realtime response exceeded maximum allowed size')
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
}

async function readBoundedJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response?.body?.getReader && typeof response?.json === 'function' && typeof response?.text !== 'function') {
    return response.json().catch(() => null)
  }
  const text = await readBoundedText(response, maxBytes)
  try { return JSON.parse(text) } catch { return null }
}

export function liveVoiceRoutes(rt, { fetchImpl = globalThis.fetch, signal: hostSignal = null } = {}) {
  const { ctx } = rt

  return {
    'live-realtime-status': {
      readOnly: true,
      handler: async () => {
        const [openai, gemini] = await Promise.all([
          describeRealtimeProvider(ctx, 'openai'),
          describeRealtimeProvider(ctx, 'gemini'),
        ])
        const pub = entry => ({
          configured: entry.configured === true,
          model: entry.model,
          ...(entry.reason ? { reason: entry.reason } : {}),
        })
        return { providers: { openai: pub(openai), gemini: pub(gemini) } }
      },
    },
    'live-realtime-session': {
      readOnly: false,
      handler: async ({ body, signal }) => {
        await rt.load?.()
        const provider = body?.provider === 'openai' || body?.provider === 'gemini' ? body.provider : ''
        if (!provider) throw invalid('Realtime provider must be "openai" or "gemini"')
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : ''
        const described = await describeRealtimeProvider(ctx, provider, { resolveSecret: true })
        if (!described.configured || !described._secret) {
          throw unavailable(described.reason || `${provider} Realtime API key is not configured`)
        }
        const instructions = buildRealtimeInstructions(rt, sessionId)
        const timeout = AbortSignal.timeout(TOKEN_TIMEOUT_MS)
        const signals = [timeout]
        if (hostSignal) signals.push(hostSignal)
        if (signal) signals.push(signal)
        const reqSignal = AbortSignal.any(signals)

        if (provider === 'openai') {
          const rawModel = typeof body?.model === 'string' ? body.model.trim() : ''
          const model = rawModel && /^[a-z0-9][a-z0-9._-]{1,95}$/i.test(rawModel) ? rawModel : DEFAULT_OPENAI_MODEL
          const voice = typeof body?.voice === 'string' && /^[a-z0-9_-]{2,24}$/i.test(body.voice) ? body.voice : 'verse'
          const response = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime/sessions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${described._secret}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ model, voice, instructions }),
            signal: reqSignal,
            redirect: 'error',
          })
          if (!response.ok) {
            void response.body?.cancel?.().catch(() => {})
            throw refused(`OpenAI Realtime session creation failed (HTTP ${response.status})`)
          }
          const json = await readBoundedJson(response)
          const token = json?.client_secret?.value
          if (typeof token !== 'string' || token === '') {
            throw refused('OpenAI Realtime returned no ephemeral session token')
          }
          // When the client supplies a WebRTC SDP offer, perform the SDP exchange on
          // the host so strict desktop renderer CSP (`connect-src 'self' blob:`) is
          // preserved and the ephemeral token never even needs to cross to the renderer.
          const offerSdp = typeof body?.sdp === 'string' && body.sdp.trim() !== '' ? body.sdp : ''
          if (offerSdp) {
            const sdpRes = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime?model=${encodeURIComponent(model)}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/sdp',
              },
              body: offerSdp,
              signal: reqSignal,
              redirect: 'error',
            })
            if (!sdpRes.ok) {
              void sdpRes.body?.cancel?.().catch(() => {})
              throw refused(`OpenAI Realtime SDP exchange failed (HTTP ${sdpRes.status})`)
            }
            const answerSdp = await readBoundedText(sdpRes)
            if (!answerSdp) {
              throw refused('OpenAI Realtime returned an empty SDP answer')
            }
            return {
              provider: 'openai',
              answerSdp,
              expiresAt: json?.client_secret?.expires_at ?? null,
              model,
              voice,
              instructions,
            }
          }
          return {
            provider: 'openai',
            token,
            expiresAt: json?.client_secret?.expires_at ?? null,
            model,
            voice,
            instructions,
          }
        }

        // Gemini Live ephemeral auth token (v1alpha/auth_tokens).
        // Note: `@google/genai`'s `createAuthTokenConfigToMldev` hoists `uses`/`expireTime`
        // to top-level REST JSON fields and deletes `body.config` before POSTing.
        const rawModel = typeof body?.model === 'string' ? body.model.trim() : ''
        const geminiModelMatch = /^(?:models\/)?([a-z0-9][a-z0-9._-]{1,95})$/i.exec(rawModel)
        const model = geminiModelMatch ? `models/${geminiModelMatch[1]}` : DEFAULT_GEMINI_MODEL
        const expireTime = new Date(Date.now() + 10 * 60_000).toISOString()
        const response = await fetchImpl(`${GEMINI_ORIGIN}/v1alpha/auth_tokens`, {
          method: 'POST',
          headers: {
            'x-goog-api-key': described._secret,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ uses: 1, expireTime }),
          signal: reqSignal,
          redirect: 'error',
        })
        if (!response.ok) {
          void response.body?.cancel?.().catch(() => {})
          throw refused(`Gemini Live token creation failed (HTTP ${response.status})`)
        }
        const json = await readBoundedJson(response)
        const token = typeof json?.name === 'string' ? json.name : (typeof json?.token === 'string' ? json.token : '')
        if (!token) {
          throw refused('Gemini Live returned no ephemeral auth token')
        }
        return {
          provider: 'gemini',
          token,
          expiresAt: json?.expireTime ?? expireTime,
          model,
          wsUrl: GEMINI_LIVE_WS,
          instructions,
        }
      },
    },
  }
}
