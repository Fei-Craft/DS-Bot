// Channel routes for external secret provider sessions (status, unlock, lock).
// These are computer-only: only the local window can read a provider's state or
// unlock/lock its in-memory session. A remote paired device never reaches them
// (shared/remote-endpoints.js classifies them computer-only), and an ordinary browser
// request must carry a loopback Host too. The implementation layer additionally
// requires `trusted === true`, so `rt.secretEndpoint` cannot reach them.

function isLoopbackHost(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  try {
    const host = new URL(`http://${raw.trim()}`).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function isLoopbackOrigin(raw) {
  if (typeof raw !== 'string' || raw === '') return false
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

// Host-internal calls (no HTTP metadata at all) are the trusted window path. Any HTTP
// request must prove it is loopback; `requestHost` is preferred because DSH's HTTP
// bridge sets a synthetic request URL while keeping the real authority in Host.
export function isTrustedSecretProviderWindow(meta) {
  if (meta === undefined || meta === null) return true
  if (meta.remote === true) return false
  if (meta.requestHost !== undefined) return isLoopbackHost(meta.requestHost)
  if (meta.requestOrigin !== undefined) return isLoopbackOrigin(meta.requestOrigin)
  return false
}

function refused(message) {
  return Object.assign(new Error(message), { code: 'bot/refused' })
}

export function secretProviderRoutes(rt) {
  const assertWindow = (remote, meta) => {
    if (remote === true) throw refused('Secret provider settings are managed in the window on the computer')
    if (!isTrustedSecretProviderWindow(meta)) throw refused('Secret provider settings are managed in the window on the computer')
  }
  return {
    'secret-provider-status': {
      readOnly: true,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        return rt.secrets.secretProviderStatus(body, { signal, trusted: true })
      },
    },
    'secret-provider-unlock': {
      readOnly: false,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        return rt.secrets.secretProviderUnlock(body, { signal, trusted: true })
      },
    },
    'secret-provider-lock': {
      readOnly: false,
      handler: async ({ body, signal, remote, meta }) => {
        assertWindow(remote, meta)
        return rt.secrets.secretProviderLock(body, { signal, trusted: true })
      },
    },
  }
}
