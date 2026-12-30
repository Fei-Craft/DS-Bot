// Low-level keyboard/mouse shortcut keycode and modifier primitives shared by
// `shortcuts-model.js` and on-demand `shortcuts-meta.js` (acyclic leaf).

export function isMacPlatform() {
  if (typeof navigator === 'undefined') return false
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
}

export const MOUSE_BACK_CODE = 'MouseBack'
export const MOUSE_FORWARD_CODE = 'MouseForward'
const MOUSE_CODES = new Set([MOUSE_BACK_CODE, MOUSE_FORWARD_CODE])
export const isMouseBindingCode = code => MOUSE_CODES.has(code)
export const isMouseBinding = binding => Boolean(binding && MOUSE_CODES.has(binding.code))

// Modifier-only keys cannot form a standalone shortcut.
export const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock',
])

export const FUNCTION_CODE = /^F(?:[1-9]|1[0-2])$/

export const CODE_LABELS = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  MouseBack: 'Mouse Back',
  MouseForward: 'Mouse Forward',
}

const KEY_TO_CODE = {
  '`': 'Backquote',
  '~': 'Backquote',
  '-': 'Minus',
  '_': 'Minus',
  '=': 'Equal',
  '+': 'Equal',
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  '\\': 'Backslash',
  '|': 'Backslash',
  ';': 'Semicolon',
  ':': 'Semicolon',
  "'": 'Quote',
  '"': 'Quote',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
  ' ': 'Space',
}

/**
 * Resolves a physical `code` from a KeyboardEvent or synthetic event object.
 */
export function codeOfEvent(event) {
  if (!event) return ''
  if (typeof event.code === 'string' && event.code !== '') return event.code
  const key = String(event.key ?? '')
  if (key.length === 1) {
    if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`
    if (/^[0-9]$/.test(key)) return `Digit${key}`
    if (KEY_TO_CODE[key]) return KEY_TO_CODE[key]
  }
  if (FUNCTION_CODE.test(key)) return key
  if (key in CODE_LABELS) return key
  return ''
}

/**
 * Resolves platform-specific effective modifiers `{ meta, ctrl, alt, shift }` for a binding.
 */
export function resolveModifiers(binding, mac = isMacPlatform()) {
  if (!binding) return null
  const meta = mac ? Boolean(binding.mod) : false
  const ctrl = mac ? Boolean(binding.ctrl) : Boolean(binding.mod || binding.ctrl)
  return {
    meta,
    ctrl,
    alt: Boolean(binding.alt),
    shift: Boolean(binding.shift),
  }
}

export function isAltGraph(event) {
  if (!event) return false
  return Boolean(event.getModifierState?.('AltGraph')) || event.key === 'AltGraph'
}
