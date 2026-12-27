// OS-wide global shortcuts registered via Electron `globalShortcut` in the desktop app.
// Kept in a separate module from `shortcuts-model.js` so cold-start eager bundles do not
// pay for global shortcut metadata/accelerator tables only needed by Settings and Quick Assistant.
import {
  isMacPlatform,
  isMouseBindingCode,
  resolveModifiers,
  validateBinding,
} from './shortcuts-model.js'

const DESKTOP_ONLY = ['desktop']
const FUNCTION_CODE = /^F(?:[1-9]|1[0-2])$/
const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock',
])

const b = (code, { mod = false, ctrl = false, alt = false, shift = false } = {}) => ({
  code,
  mod,
  ctrl,
  alt,
  shift,
})

export const GLOBAL_SHORTCUT_DEFS = [
  {
    id: 'quick-assistant',
    group: 'global',
    hosts: DESKTOP_ONLY,
    label: 'Quick Assistant',
    defaultBinding: b('Space', { alt: true, shift: true }),
  },
]

export const GLOBAL_SHORTCUT_BY_ID = Object.fromEntries(GLOBAL_SHORTCUT_DEFS.map(def => [def.id, def]))

// Keep `ELECTRON_CODE_MAP` and `bindingToElectronAccelerator` in sync with
// `app/src/quick-assistant.mjs` (`bindingToAccelerator`).
// Maintained separately to respect the `app/src/` -> `ds-bot/src/client/` package boundary.
const ELECTRON_CODE_MAP = {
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
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  Insert: 'Insert',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
}

/**
 * Converts a normalized shortcut binding into an Electron `globalShortcut` accelerator string.
 * Returns null if the binding uses mouse buttons or a key code unsupported by Electron accelerators.
 */
export function bindingToElectronAccelerator(binding, mac = isMacPlatform()) {
  if (!binding || typeof binding.code !== 'string' || !binding.code) return null
  if (isMouseBindingCode(binding.code) || MODIFIER_CODES.has(binding.code)) return null
  let key = null
  if (binding.code.startsWith('Key') && binding.code.length === 4) {
    key = binding.code.slice(3).toUpperCase()
  } else if (binding.code.startsWith('Digit') && binding.code.length === 6) {
    key = binding.code.slice(5)
  } else if (FUNCTION_CODE.test(binding.code)) {
    key = binding.code
  } else if (/^Numpad[0-9]$/.test(binding.code)) {
    key = `num${binding.code.slice(6)}`
  } else if (Object.hasOwn(ELECTRON_CODE_MAP, binding.code)) {
    key = ELECTRON_CODE_MAP[binding.code]
  }
  if (!key) return null
  const mods = resolveModifiers(binding, mac)
  const parts = []
  if (mods.ctrl) parts.push('Control')
  if (mods.alt) parts.push('Alt')
  if (mods.shift) parts.push('Shift')
  if (mods.meta) parts.push('Command')
  parts.push(key)
  return parts.join('+')
}

/**
 * Validates whether a recorded binding can be registered as an OS-wide Electron global shortcut.
 * Rejects mouse buttons, modifier-only keys, bare non-function keys, reserved OS shortcuts,
 * and key codes that cannot be represented as an Electron accelerator.
 */
export function validateGlobalBinding(binding, mac = isMacPlatform()) {
  if (!binding || !binding.code || MODIFIER_CODES.has(binding.code)) {
    return { ok: false, reason: 'modifier-only' }
  }
  if (isMouseBindingCode(binding.code)) {
    return { ok: false, reason: 'keyboard-only' }
  }
  const base = validateBinding(binding, mac)
  if (!base.ok) return base
  if (!bindingToElectronAccelerator(binding, mac)) {
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true }
}
