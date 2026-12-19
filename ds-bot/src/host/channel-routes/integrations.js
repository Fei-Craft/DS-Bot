// Channel routes for secrets, connectors, external API, capabilities, schedules,
// memory, learning, IM, local agents, mobile API, DeepSeek services, and speech.
import { failError } from '../errors.js'

const delegateRoutes = (names, readOnlySet, fn) => Object.fromEntries(
  names.map(endpoint => [
    endpoint,
    {
      readOnly: readOnlySet.has(endpoint),
      handler: (req) => fn(endpoint, req),
    },
  ]),
)

export function registerIntegrationRoutes(register, rt) {
  const { ctx } = rt

  register('secrets', delegateRoutes(
    [
      'secret-set', 'secret-allow', 'secret-cancel', 'secret-update', 'secret-delete',
      'secret-store', 'secret-unlock', 'secret-encrypt', 'secret-decrypt', 'secret-refresh-external',
    ],
    new Set(['secret-store', 'secret-unlock', 'secret-refresh-external']),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.secretEndpoint(endpoint, body)
    },
  ))

  register('connectors', delegateRoutes(
    [
      'connector-connect', 'connector-disconnect', 'connector-retry', 'connector-sign-in-code',
      'connector-cancel', 'connector-client', 'connector-set', 'connector-add', 'connector-remove',
      'connector-import-scan', 'connector-import', 'connector-request-cancel',
      'mail-account-add', 'mail-account-remove', 'mail-rule-set', 'mail-send-answer', 'mail-sign-in-code',
    ],
    new Set(),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.connectorEndpoint(endpoint, body)
    },
  ))

  register('external-api', delegateRoutes(
    ['api-set', 'api-token-create', 'api-token-update', 'api-token-revoke', 'api-audit', 'api-audit-clear'],
    new Set(['api-audit']),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.apiEndpoint(endpoint, body)
    },
  ))

  register('capabilities', delegateRoutes(
    ['capability-save', 'capability-delete', 'capability-approve', 'bot-capability'],
    new Set(),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.capabilityEndpoint(endpoint, body)
    },
  ))

  register('schedules', delegateRoutes(
    ['schedules', 'schedule-enable', 'schedule-create', 'schedule-delete', 'schedule-pause'],
    new Set(['schedules']),
    async (endpoint, { body, remote }) => {
      await rt.load()
      return rt.scheduleEndpoint(endpoint, body, { remote })
    },
  ))

  register('memory', delegateRoutes(
    [
      'memory-view', 'memory-ask', 'memory-pin', 'memory-tidy-undo', 'memory-layer',
      'memory-move', 'memory-forget', 'memory-history', 'memory-restore',
    ],
    new Set(['memory-view', 'memory-history']),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.memoryEndpoint(endpoint, body)
    },
  ))

  register('learning', {
    'learning-answer': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.learningEndpoint('learning-answer', body)
      },
    },
  })

  register('mobile', {
    ...delegateRoutes(
      ['hello', 'notices', 'avatar', 'room-chat', 'usage-summary', 'memory-edit', 'memory-add'],
      new Set(['hello', 'notices', 'avatar', 'room-chat', 'usage-summary']),
      async (endpoint, { body }) => {
        await rt.load()
        return rt.mobileEndpoint(endpoint, body)
      },
    ),
    'file-download': {
      readOnly: true,
      handler: async ({ body, meta }) => {
        await rt.load()
        return rt.mobileEndpoint('file-download', body, { supportsBinary: meta?.supportsBinary === true })
      },
    },
    'markdown-image': {
      readOnly: true,
      handler: async ({ body, meta, remote }) => {
        await rt.load()
        return rt.mobileEndpoint('markdown-image', body, { allowAgentArtifacts: !remote, supportsBinary: meta?.supportsBinary === true, remote })
      },
    },
    image: {
      readOnly: true,
      handler: async ({ body, meta, remote }) => {
        if (remote && body?.parent != null && String(body.parent).trim() !== '') {
          throw failError('Session logs are read on the computer', 'bot/refused')
        }
        await rt.load()
        return rt.mobileEndpoint('image', body, { supportsBinary: meta?.supportsBinary === true, remote })
      },
    },
  })

  register('im', delegateRoutes(
    ['im-add', 'im-update', 'im-remove', 'im-pair', 'im-unpair', 'im-chat', 'im-retry', 'im-login-start', 'im-login-wait'],
    new Set(),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.imEndpoint(endpoint, body)
    },
  ))

  register('local-agents', delegateRoutes(
    [
      'local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas',
      'local-agent-refresh', 'local-agent-add', 'local-agent-update', 'local-agent-remove',
      'local-agent-profile-add', 'local-agent-profile-update', 'local-agent-profile-remove',
    ],
    new Set(['local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas']),
    async (endpoint, { body }) => {
      await rt.load()
      return rt.localAgentsEndpoint(endpoint, body)
    },
  ))

  register('deepseek-services', delegateRoutes(
    ['deepseek-services', 'deepseek-services-config', 'deepseek-synthesize'],
    new Set(['deepseek-services', 'deepseek-synthesize']),
    async (endpoint, { body, signal }) => rt.deepseekEndpoint(endpoint, body, signal),
  ))

  const speechHandler = async (endpoint, { body, signal }) => {
    const speech = ctx.get?.('speechController')
    if (!speech) throw failError('Speech recognition service is not available on this host', 'bot/unavailable')
    if (endpoint === 'speech-catalog') return speech.catalog()
    if (endpoint === 'speech-configure') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw failError('Speech config patch is required', 'bot/invalid')
      return speech.configure(body)
    }
    if (endpoint === 'speech-prepare') {
      const providerId = String(body?.providerId ?? '').trim()
      if (!providerId) throw failError('Speech provider id is required', 'bot/invalid')
      await speech.prepare(providerId, body?.options)
      return true
    }
    if (endpoint === 'speech-cancel') {
      const providerId = String(body?.providerId ?? '').trim()
      if (!providerId) throw failError('Speech provider id is required', 'bot/invalid')
      return speech.cancelPreparation(providerId)
    }
    const audioBase64 = typeof body?.audioBase64 === 'string' ? body.audioBase64 : ''
    if (!audioBase64) throw failError('Audio data is required', 'bot/invalid')
    const rawProviderId = typeof body?.providerId === 'string' ? body.providerId.trim() : ''
    const normalizedProviderId = rawProviderId !== '' ? rawProviderId : undefined
    const rawLanguage = typeof body?.language === 'string' ? body.language.trim() : ''
    const normalizedLanguage = rawLanguage !== '' ? rawLanguage : undefined
    const req = {
      audioBase64,
      ...(normalizedProviderId === undefined ? {} : { providerId: normalizedProviderId }),
      ...(normalizedLanguage === undefined ? {} : { language: normalizedLanguage }),
    }
    if (rt.isDeepseekAsrDisabled?.() === true) {
      let effectiveProvider = req.providerId
      if (effectiveProvider === undefined) {
        const rawCatalog = typeof speech.catalog === 'function'
          ? await Promise.resolve().then(() => speech.catalog()).catch(() => null)
          : null
        const catalog = rawCatalog && typeof rawCatalog === 'object'
          ? (typeof rawCatalog.ok === 'boolean'
              ? (rawCatalog.ok === true && rawCatalog.value && typeof rawCatalog.value === 'object'
                  ? rawCatalog.value
                  : null)
              : rawCatalog)
          : null
        const providers = Array.isArray(catalog?.providers) ? catalog.providers : []
        const usablePhases = new Set(['ready', 'standby', 'waking'])
        const isUsableNonDeepseek = (item) => (
          typeof item?.id === 'string'
          && item.id.trim() !== ''
          && item.id.trim() !== 'deepseek-asr'
          && (item.preparation === undefined || usablePhases.has(item.preparation?.phase))
        )
        const selectedId = typeof catalog?.selection?.providerId === 'string' ? catalog.selection.providerId.trim() : ''
        const isAuto = catalog?.selection?.mode === 'auto'
        if (selectedId !== '') {
          const matched = providers.find(item => typeof item?.id === 'string' && item.id.trim() === selectedId)
          if (selectedId === 'deepseek-asr') {
            if (isAuto) {
              effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
            } else {
              effectiveProvider = 'deepseek-asr'
            }
          } else if (providers.length === 0) {
            effectiveProvider = selectedId
          } else if (matched !== undefined && isUsableNonDeepseek(matched)) {
            effectiveProvider = matched.id.trim()
          } else if (isAuto) {
            effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
          }
        } else {
          effectiveProvider = providers.find(isUsableNonDeepseek)?.id.trim()
        }
      }
      if (!effectiveProvider || effectiveProvider === 'deepseek-asr') {
        throw failError('DeepSeek speech recognition is off. Turn it on in DS Bot settings before using this recognizer.', 'bot/refused')
      }
      req.providerId = effectiveProvider
    }
    return speech.transcribe(req, signal ?? new AbortController().signal)
  }

  register('speech', delegateRoutes(
    ['speech-catalog', 'speech-configure', 'speech-prepare', 'speech-cancel', 'speech-transcribe'],
    new Set(['speech-catalog']),
    speechHandler,
  ))
}
