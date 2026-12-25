/**
 * Shared relay error classification and user-facing copy.
 * Keeps wire protocol codes unchanged for backwards compatibility while turning
 * raw capacity / traffic limit codes into clear messages on every surface.
 */
export const RELAY_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  RATE_LIMITED: 'The relay server is busy right now due to high traffic. Please try again later.',
  SERVER_FULL: 'The relay server is currently at capacity. Please try again later.',
  HOST_BUSY: 'The computer has too many remote connections right now. Please try again shortly.',
  SLOW_CONSUMER: 'The relay connection was interrupted by heavy traffic. Please try again shortly.',
}

const RELAY_CAPACITY_CODES = new Set(Object.keys(RELAY_ERROR_MESSAGES))

const RELAY_BACKOFF_CODES = new Set([
  'RATE_LIMITED',
  'SERVER_FULL',
  'SLOW_CONSUMER',
])

const KNOWN_CLOSE_REASON_CODES = new Set([
  ...RELAY_CAPACITY_CODES,
  'ACCOUNT_AUTH_REQUIRED',
  'ACCOUNT_AUTH_EXPIRED',
  'ACCOUNT_AUTH_INVALID',
])

const ACCOUNT_AUTH_FALLBACK_MESSAGES: Readonly<Record<string, string>> = {
  ACCOUNT_AUTH_REQUIRED: 'Sign in with your DS Bot account to use this Relay Server.',
  ACCOUNT_AUTH_EXPIRED: 'Your DS Bot session expired. Sign in again.',
  ACCOUNT_AUTH_INVALID: 'Your DS Bot session is no longer valid. Sign in again.',
}

export function relayErrorMessage(code: string, fallback?: string): string {
  const friendly = RELAY_ERROR_MESSAGES[code]
  if (friendly !== undefined) return friendly
  if (fallback !== undefined && fallback !== '') return fallback
  return ACCOUNT_AUTH_FALLBACK_MESSAGES[code] ?? code
}

export function relayErrorCodeFromText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return KNOWN_CLOSE_REASON_CODES.has(trimmed) ? trimmed : undefined
}

export function relayCapacityCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && RELAY_CAPACITY_CODES.has(code)) return code
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined
  if (typeof message === 'string') {
    const trimmed = message.trim()
    if (RELAY_CAPACITY_CODES.has(trimmed)) return trimmed
  }
  return undefined
}

export function isRelayCapacityError(error: unknown): boolean {
  return relayCapacityCode(error) !== undefined
}

export function isRelayBackoffCode(code: string | undefined): boolean {
  return code !== undefined && RELAY_BACKOFF_CODES.has(code)
}
