// On-demand shortcut formatting, group metadata, and DSH plugin default helpers.
// Kept separate from `shortcuts-model.js` so desktop cold-start eager JS only bundles
// runtime shortcut matching while `shortcuts-model.js` re-exports these for Settings,
// Palette, and DSH plugin callers.
import { isImeComposing } from './enter-key.js'
import {
  codeOfEvent,
  isAltGraph,
  isMacPlatform,
  isMouseBindingCode,
  resolveModifiers,
} from './shortcuts-model.js'

export const SHORTCUT_GROUPS = [
  { id: 'navigation', label: 'Navigation' },
  { id: 'panels', label: 'Panels' },
  { id: 'conversation', label: 'Conversation' },
  { id: 'application', label: 'Application' },
  { id: 'chats', label: 'Quick switch' },
]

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

const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock',
])

/**
 * Converts a normalized shortcut binding into DSH ShortcutRegistry modifier tokens.
 */
export function bindingToDshModifiers(binding) {
  if (!binding) return []
  const mods = []
  if (binding.mod) mods.push('primary')
  if (binding.ctrl) mods.push('control')
  if (binding.alt) mods.push('alt')
  if (binding.shift) mods.push('shift')
  return mods
}

/**
 * Builds DSH ShortcutRegistry per-profile defaults from a unified shortcut definition.
 * Desktop profiles derive from `def.defaultBinding` unless `def.plugin.desktopModifiers`
 * overrides them to avoid host shortcut collisions; `web:linux` is omitted to match DSH's
 * web-profile validation rules.
 */
export function pluginShortcutDefaults(def) {
  const code = def?.defaultBinding?.code
  if (!code || isMouseBindingCode(code)) return {}
  const desktopModifiers = def?.plugin?.desktopModifiers ?? bindingToDshModifiers(def.defaultBinding)
  const webModifiers = def?.plugin?.webModifiers
  return {
    'desktop:macos': { code, modifiers: desktopModifiers },
    'desktop:windows': { code, modifiers: desktopModifiers },
    'desktop:linux': { code, modifiers: desktopModifiers },
    ...(webModifiers ? {
      'web:macos': { code, modifiers: webModifiers },
      'web:windows': { code, modifiers: webModifiers },
    } : {}),
  }
}

export function codeLabel(code) {
  if (!code) return ''
  if (code.startsWith('Key') && code.length === 4) return code.slice(3)
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5)
  if (code.startsWith('Numpad')) return `Num${code.slice(6)}`
  return CODE_LABELS[code] ?? code
}

/**
 * Formats a binding into individual keycap labels for visual rendering.
 */
export function formatBindingCaps(binding, mac = isMacPlatform()) {
  if (!binding || !binding.code) return []
  const mods = resolveModifiers(binding, mac)
  const caps = []
  if (mac) {
    if (mods.ctrl) caps.push('⌃')
    if (mods.alt) caps.push('⌥')
    if (mods.shift) caps.push('⇧')
    if (mods.meta) caps.push('⌘')
  } else {
    if (mods.ctrl) caps.push('Ctrl')
    if (mods.alt) caps.push('Alt')
    if (mods.shift) caps.push('Shift')
    if (mods.meta) caps.push('Meta')
  }
  caps.push(codeLabel(binding.code))
  return caps
}

/**
 * Formats a binding for the `aria-keyshortcuts` attribute.
 */
export function formatBindingAria(binding, mac = isMacPlatform()) {
  if (!binding || !binding.code || isMouseBindingCode(binding.code)) return undefined
  const mods = resolveModifiers(binding, mac)
  const parts = []
  if (mods.ctrl) parts.push('Control')
  if (mods.alt) parts.push('Alt')
  if (mods.shift) parts.push('Shift')
  if (mods.meta) parts.push('Meta')
  parts.push(codeLabel(binding.code))
  return parts.join('+')
}

/**
 * Converts a DOM KeyboardEvent (or Electron input event) into a normalized binding.
 * Returns null if the event is modifier-only, uses AltGr/AltGraph, uses unsupported Meta
 * on Windows/Linux, or cannot produce a valid code.
 */
export function eventToBinding(event, mac = isMacPlatform()) {
  if (!event || isImeComposing(event) || isAltGraph(event)) return null
  const code = codeOfEvent(event)
  if (!code || MODIFIER_CODES.has(code)) return null
  const metaKey = Boolean(event.metaKey ?? event.meta)
  const ctrlKey = Boolean(event.ctrlKey ?? event.control)
  const altKey = Boolean(event.altKey ?? event.alt)
  const shiftKey = Boolean(event.shiftKey ?? event.shift)
  // On Windows/Linux, reject Super/Win key combos instead of silently dropping Meta.
  if (!mac && metaKey) return null
  return {
    code,
    mod: mac ? metaKey : ctrlKey,
    ctrl: mac ? ctrlKey : false,
    alt: altKey,
    shift: shiftKey,
  }
}
