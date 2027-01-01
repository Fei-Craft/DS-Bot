export interface ConnectFallbackInput {
  error: string | null
  authError?: string | null
  pairingRejected?: boolean
  configBlocked?: boolean
}

export interface ConnectFallbackView {
  loading: boolean
  tone: 'danger' | 'muted'
  message: string
  primaryAction: 'pair' | 'signin' | null
}

const DEFAULT_CONNECTING = 'Connecting…'
const DEFAULT_PAIRING_REJECTED = 'The computer did not accept this phone. Show a new QR code on the computer and scan it again.'
const DEFAULT_AUTH_EXPIRED = 'Your DS Bot session expired. Sign in again.'
const DEFAULT_CONFIG_BLOCKED = 'Use wss:// for the Server. On Android, ws:// is only for private, IPv4 link-local, or loopback addresses on trusted networks.'

export function resolveConnectFallback(
  { error, authError, pairingRejected, configBlocked }: ConnectFallbackInput,
  translate: (key: string) => string = key => key,
): ConnectFallbackView {
  if (pairingRejected) {
    return {
      loading: false,
      tone: 'danger',
      message: error ?? translate(DEFAULT_PAIRING_REJECTED),
      primaryAction: 'pair',
    }
  }
  if (authError) {
    return {
      loading: false,
      tone: 'danger',
      message: error ?? translate(DEFAULT_AUTH_EXPIRED),
      primaryAction: 'signin',
    }
  }
  if (configBlocked) {
    return {
      loading: false,
      tone: 'danger',
      message: error ?? translate(DEFAULT_CONFIG_BLOCKED),
      primaryAction: 'pair',
    }
  }
  return {
    loading: true,
    tone: 'muted',
    message: error ?? translate(DEFAULT_CONNECTING),
    primaryAction: null,
  }
}
