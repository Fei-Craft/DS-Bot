// Stable machine error codes, permission reason keys, and sensitive text redaction
// for DS Bot's native controlled CDP browser engine.

export const BROWSER_ERROR_CODES = Object.freeze({
  USER_IN_CONTROL: 'DSB_BROWSER_USER_IN_CONTROL',
  PAYMENT_HANDOFF_REQUIRED: 'DSB_BROWSER_PAYMENT_HANDOFF_REQUIRED',
  PERMISSION_HANDOFF: 'DSB_BROWSER_PERMISSION_HANDOFF',
  HANDOFF_DISABLED: 'DSB_BROWSER_HANDOFF_DISABLED',
  STALE_REF: 'DSB_BROWSER_STALE_REF',
  ELEMENT_NOT_FOUND: 'DSB_BROWSER_ELEMENT_NOT_FOUND',
  AMBIGUOUS_TARGET: 'DSB_BROWSER_AMBIGUOUS_TARGET',
  ELEMENT_DISABLED: 'DSB_BROWSER_ELEMENT_DISABLED',
  ELEMENT_OBSCURED: 'DSB_BROWSER_ELEMENT_OBSCURED',
  DIALOG_OPEN: 'DSB_BROWSER_DIALOG_OPEN',
  UNKNOWN_WRITE_LOCKED: 'DSB_BROWSER_UNKNOWN_WRITE_LOCKED',
  DELETE_CONFIRM_REQUIRED: 'DSB_BROWSER_DELETE_CONFIRM_REQUIRED',
  WRITE_DENIED: 'DSB_BROWSER_WRITE_DENIED',
  COOKIE_READ_BLOCKED: 'DSB_BROWSER_COOKIE_READ_BLOCKED',
  EXTENSION_TARGET_BLOCKED: 'DSB_BROWSER_EXTENSION_TARGET_BLOCKED',
  URL_BLOCKED: 'DSB_BROWSER_URL_BLOCKED',
  CDP_TIMEOUT: 'DSB_BROWSER_CDP_TIMEOUT',
  TARGET_CLOSED: 'DSB_BROWSER_TARGET_CLOSED',
  SCRIPT_DEADLINE: 'DSB_BROWSER_SCRIPT_DEADLINE',
  INVALID_ARGUMENT: 'DSB_BROWSER_INVALID_ARGUMENT',
})

// 18 fixed machine reason keys for structured browser permission / takeover handoffs.
export const PERMISSION_REASON_KEYS = Object.freeze([
  'notifications',
  'location',
  'camera',
  'microphone',
  'pan_tilt_zoom_microphone',
  'midi',
  'bluetooth',
  'usb',
  'serial',
  'hid',
  'protocol_handler',
  'clipboard',
  'local_network_access',
  'storage_access',
  'window_management',
  'local_fonts',
  'permission_prompt',
  'manual_takeover',
])

export const PERMISSION_REASON_SET = new Set(PERMISSION_REASON_KEYS)

const ELECTRON_PERMISSION_MAP = Object.freeze({
  notifications: 'notifications',
  geolocation: 'location',
  media: 'camera',
  camera: 'camera',
  microphone: 'microphone',
  audioCapture: 'microphone',
  videoCapture: 'camera',
  'pan-tilt-zoom': 'pan_tilt_zoom_microphone',
  midi: 'midi',
  midiSysex: 'midi',
  bluetooth: 'bluetooth',
  usb: 'usb',
  serial: 'serial',
  hid: 'hid',
  openExternal: 'protocol_handler',
  'protocol-handler': 'protocol_handler',
  'clipboard-read': 'clipboard',
  'clipboard-sanitized-write': 'clipboard',
  'clipboard-write': 'clipboard',
  clipboard: 'clipboard',
  'local-network-access': 'local_network_access',
  'storage-access': 'storage_access',
  'top-level-storage-access': 'storage_access',
  'window-management': 'window_management',
  'window-placement': 'window_management',
  'local-fonts': 'local_fonts',
  displayMedia: 'camera',
})

export function normalizePermissionReason(permission, details) {
  if (typeof permission === 'string' && PERMISSION_REASON_SET.has(permission)) return permission
  if (permission === 'media' && Array.isArray(details?.mediaTypes)) {
    const hasAudio = details.mediaTypes.includes('audio')
    const hasVideo = details.mediaTypes.includes('video')
    if (hasAudio && !hasVideo) return 'microphone'
    if (hasVideo) return 'camera'
  }
  const mapped = typeof permission === 'string' ? ELECTRON_PERMISSION_MAP[permission] : undefined
  return mapped ?? 'permission_prompt'
}

export class BrowserEngineError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryability?: 'transient' | 'permanent', details?: Record<string, any>, cause?: unknown }} [options]
   */
  constructor(code, message, { retryability = 'permanent', details, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'BrowserEngineError'
    this.code = code
    this.retryability = retryability
    if (details !== undefined) this.details = details
  }
}

export function isBrowserEngineError(error) {
  return error instanceof BrowserEngineError
}

export function isTransientBrowserError(error) {
  return error?.retryability === 'transient'
    || error?.code === BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND
    || error?.code === BROWSER_ERROR_CODES.ELEMENT_OBSCURED
    || error?.code === BROWSER_ERROR_CODES.CDP_TIMEOUT
    || error?.code === BROWSER_ERROR_CODES.TARGET_CLOSED
}

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bphc_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bvless:\/\/[^\s"'<>]+/gi,
]

const URL_QUERY_SECRET_RE = /([?&#](?:access_token|id_token|refresh_token|api_?key|token|secret|password|passwd|auth|code|key|sig|signature|session)=)[^&#\s"'<>]+/gi
const POSIX_HOME_PATH_RE = /(\/(?:Users|home|root)\/)[^/\s"'\\]+/g
const WIN_HOME_PATH_RE = /([A-Za-z]:(?:\\+|\/+)Users(?:\\+|\/+))[^\\/"'\n]+/g
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const MAC_ADDR_RE = /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g

export function redactSensitiveText(input, { redactEmails = false, redactMac = false } = {}) {
  let text = String(input ?? '')
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '(SECRET)')
  }
  text = text.replace(URL_QUERY_SECRET_RE, '$1(SECRET)')
  text = text.replace(POSIX_HOME_PATH_RE, '$1(USER)')
  text = text.replace(WIN_HOME_PATH_RE, '$1(USER)')
  if (redactEmails) text = text.replace(EMAIL_RE, '(EMAIL)')
  if (redactMac) text = text.replace(MAC_ADDR_RE, '(MAC)')
  return text
}

export function redactDiagnosticError(error) {
  const raw = error instanceof Error ? (error.message || error.name) : String(error ?? 'Browser error')
  return redactSensitiveText(raw).replace(/\s+/g, ' ').trim().slice(0, 600)
}
