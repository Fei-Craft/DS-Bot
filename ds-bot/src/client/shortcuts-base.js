// Leaf shortcut primitives shared by `shortcuts-model.js` (runtime matching) and
// `shortcuts-format.js` (on-demand formatting, recording, and plugin defaults).
// Kept free of imports from either module so the frontend module graph stays acyclic.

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

const NAMED_KEY_CODES = new Set([
  'Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
  'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Space', 'Enter', 'Tab',
  'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'MouseBack', 'MouseForward',
])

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
  if (NAMED_KEY_CODES.has(key)) return key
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
