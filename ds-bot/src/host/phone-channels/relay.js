// Built-in `builtin:custom-relay` and `builtin:official-relay` HostChannelProviders.
// Both connect outbound via `HostLink` attached to the shared `HostLinkHub` and preserve
// diagnostic redaction, cooldown dedup, and issuer-verified Cloud Auth token binding.
import { HostLink, classifyHostScope } from '../../../link.js'
import { canSendCloudTokenToRelay, isOfficialRelayUrl } from '../../shared/cloud-auth-issuer.js'
import { normalizeWsServerUrl, testRelayServer } from '../phone-transports.js'

export function createRelayInstance({
  ctx,
  targetServer,
  official,
  allowCloudAuth = true,
  endpointLabel,
  endpointScope,
  requiresVpnInterface = false,
  timeoutMs,
  getHostIdentity,
  getAccessToken,
  getHostName,
  fetchFn,
  createSocketFn,
  relayRetryMs,
  relayDiagCooldownMs,
  relayDiagStableOnlineMs,
  resolveCloudToken,
  onRelayDiagnostic,
  redactCustomRelayHost,
  redactSecrets,
  clearAuthInfoCache,
}) {
  let link = null
  let state = 'off'
  let error
  let errorCode
  let authError
  let diagnostic
  let stopped = false
  let usedCloudAuthToken = false
  let relayWasOnline = false
  let relayHadErrorSinceOnline = false
  let relayDiagStableTimer = null
  const relayDiagRecent = new Map()
  const listeners = new Set()
  const notify = () => {
    for (const fn of Array.from(listeners)) {
      try { fn() } catch {}
    }
  }

  const clearStableTimer = () => {
    if (relayDiagStableTimer !== null) {
      clearTimeout(relayDiagStableTimer)
      relayDiagStableTimer = null
    }
  }
  const resetDiagDedup = () => {
    clearStableTimer()
    relayDiagRecent.clear()
  }

  const syncFromLink = () => {
    if (link === null) return
    const nextState = link.status === 'stopped' ? 'off' : link.status
    state = nextState
    const rawError = link.error
    error = typeof rawError === 'string' && typeof redactSecrets === 'function' ? redactSecrets(rawError) : rawError
    errorCode = link.errorCode
    authError = link.authError
    const rawDiag = link.diagnostic
    diagnostic = rawDiag ? {
      kind: rawDiag.kind,
      accepted: rawDiag.accepted,
      at: rawDiag.at,
      ...(rawDiag.code !== undefined ? { code: rawDiag.code } : {}),
      ...(rawDiag.detail !== undefined ? { detail: typeof redactSecrets === 'function' ? redactSecrets(rawDiag.detail) : rawDiag.detail } : {}),
      ...(rawDiag.closeCode !== undefined ? { closeCode: rawDiag.closeCode } : {}),
      ...(rawDiag.closeReason !== undefined ? { closeReason: typeof redactSecrets === 'function' ? redactSecrets(rawDiag.closeReason) : rawDiag.closeReason } : {}),
      ...(rawDiag.wasClean !== undefined ? { wasClean: rawDiag.wasClean } : {}),
    } : undefined
  }

  return {
    async start(signal) {
      stopped = false
      if (!targetServer) {
        state = 'offline'
        error = 'Enter a custom Relay Server URL'
        errorCode = undefined
        authError = undefined
        diagnostic = undefined
        notify()
        return
      }
      if (typeof WebSocket !== 'function' && !createSocketFn) {
        state = 'offline'
        error = 'This dsh runs on a Node without WebSocket'
        notify()
        return
      }
      if (signal?.aborted) return

      const allowCloudToken = allowCloudAuth !== false && canSendCloudTokenToRelay(targetServer)
      const isOfficial = official || isOfficialRelayUrl(targetServer)
      const hostIdentity = getHostIdentity()
      const created = new HostLink({
        url: targetServer,
        identity: hostIdentity,
        accessToken: getAccessToken(),
        name: getHostName(),
        hub: ctx.hub,
        channelId: ctx.channelId,
        ...(fetchFn ? { fetch: fetchFn } : {}),
        ...(createSocketFn ? { createSocket: createSocketFn } : {}),
        ...(relayRetryMs ? { retryMs: relayRetryMs } : {}),
        ...(allowCloudToken && typeof resolveCloudToken === 'function' ? {
          getAccountToken: async (opts) => {
            const token = await resolveCloudToken(targetServer, opts)
            if (token) usedCloudAuthToken = true
            return token
          },
        } : {}),
        ...(!isOfficial && typeof redactCustomRelayHost === 'function' ? {
          redactDiagnosticText: (text) => {
            const hostRedacted = redactCustomRelayHost(text, targetServer)
            return typeof redactSecrets === 'function' ? redactSecrets(hostRedacted) : hostRedacted
          },
        } : typeof redactSecrets === 'function' ? {
          redactDiagnosticText: (text) => redactSecrets(text),
        } : {}),
        onStatus: (nextStatus) => {
          if (stopped || link !== created) return
          if (nextStatus === 'online') {
            relayWasOnline = true
            relayHadErrorSinceOnline = false
            clearStableTimer()
            if (relayDiagStableOnlineMs <= 0) {
              resetDiagDedup()
            } else {
              relayDiagStableTimer = setTimeout(() => {
                relayDiagStableTimer = null
                if (stopped || link !== created) return
                resetDiagDedup()
              }, relayDiagStableOnlineMs)
              relayDiagStableTimer.unref?.()
            }
          } else if (nextStatus === 'offline') {
            clearStableTimer()
            if (relayWasOnline && !relayHadErrorSinceOnline) resetDiagDedup()
            relayWasOnline = false
          }
          syncFromLink()
          notify()
        },
        onError: (diag) => {
          if (stopped || link !== created) return
          clearStableTimer()
          relayHadErrorSinceOnline = true
          onRelayDiagnostic?.(diag, targetServer, relayDiagRecent, relayDiagCooldownMs)
          syncFromLink()
          notify()
        },
        onAuthError: () => {
          if (stopped || link !== created) return
          clearAuthInfoCache?.()
          syncFromLink()
          notify()
        },
      })
      link = created
      created.start()
      syncFromLink()
      notify()
    },

    async stop() {
      stopped = true
      clearStableTimer()
      relayWasOnline = false
      relayHadErrorSinceOnline = false
      usedCloudAuthToken = false
      relayDiagRecent.clear()
      const current = link
      link = null
      await current?.stop().catch(() => {})
      state = 'off'
      error = undefined
      errorCode = undefined
      authError = undefined
      diagnostic = undefined
      notify()
    },

    status() {
      syncFromLink()
      return {
        state,
        ...(error !== undefined ? { error } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(authError !== undefined ? { authError } : {}),
        ...(diagnostic !== undefined ? { diagnostic } : {}),
      }
    },

    endpoints() {
      if (!targetServer) return []
      return [{
        label: endpointLabel || (official ? 'Official relay' : 'Custom relay'),
        driver: 'ws-link',
        scope: endpointScope ?? (official ? 'wan' : classifyHostScope(targetServer)),
        dial: {
          driver: 'ws-link',
          url: targetServer,
          ...(requiresVpnInterface === true ? { requiresVpnInterface: true } : {}),
        },
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        capabilities: { binary: true },
      }]
    },

    onChange(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },

    reconnectNow() {
      link?.reconnectNow()
    },

    hasActiveCloudAuthBinding() {
      return usedCloudAuthToken || authError !== undefined
    },

    targetServer() {
      return targetServer
    },

    async test() {
      if (!targetServer) return { ok: false, error: 'Enter a Relay Server URL first' }
      return await testRelayServer(targetServer, { fetchFn: fetchFn ?? fetch })
    },
  }
}

export function createCustomRelayProvider(deps) {
  return {
    type: 'builtin:custom-relay',
    name: 'Custom relay',
    description: 'Connect through your own self-hosted DS Bot Relay Server',
    defaultScope: 'wan',
    defaultPriority: 40,
    supportsWebRemote: true,
    usesCloudAuth: false,
    multiInstance: true,
    fields: [
      {
        key: 'server',
        label: 'Relay Server URL',
        type: 'url',
        required: true,
        default: '',
        placeholder: 'wss://relay.example.com/v1/link',
      },
    ],
    validateConfig(raw = {}) {
      const server = raw?.server !== undefined ? normalizeWsServerUrl(raw.server) : ''
      return { server }
    },
    create(ctx, config) {
      return createRelayInstance({
        ...deps,
        ctx,
        targetServer: config.server || '',
        official: false,
        allowCloudAuth: false,
      })
    },
  }
}

export function createOfficialRelayProvider(deps) {
  const defaultServer = deps.defaultServer
  return {
    type: 'builtin:official-relay',
    name: 'Official relay',
    description: 'End-to-end encrypted connection through the official DS Bot Relay Server',
    defaultScope: 'wan',
    defaultPriority: 50,
    supportsWebRemote: true,
    usesCloudAuth: true,
    multiInstance: false,
    fields: [],
    validateConfig() {
      return {}
    },
    create(ctx) {
      return createRelayInstance({
        ...deps,
        ctx,
        targetServer: defaultServer,
        official: true,
      })
    },
  }
}
