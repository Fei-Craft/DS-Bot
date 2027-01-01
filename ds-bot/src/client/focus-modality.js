// Tracks keyboard focus-navigation modality (`data-bt-kbd` on <html>).
// In Chromium/Electron, <input> and <textarea> match :focus-visible even on
// mouse click; gating 2px accent rings on `html[data-bt-kbd]` preserves
// DS Bot's restrained hairline/glass surfaces on pointer clicks while keeping
// WCAG 2.2 AA focus rings on keyboard navigation and in `forced-colors: active`.
const MODIFIER_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Dead',
  'Process',
  'Unidentified',
])

const COMBOBOX_NAV_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

// Standard clipboard/undo/select-all/send shortcuts inside an already-focused
// editable field should not trigger keyboard focus rings after a mouse click.
const EDIT_SHORTCUT_KEYS = new Set(['a', 'c', 'v', 'x', 'z', 'y', 'enter'])

// macOS Cocoa/Emacs text-editing Ctrl shortcuts inside an editable field (e.g.
// Ctrl+K kill-to-EOL, Ctrl+E/A line end/start, Ctrl+U/W kill line/word) must not
// flash keyboard focus rings; Cmd (metaKey) remains the macOS command modifier.
const MAC_CTRL_EDIT_KEYS = new Set(['a', 'b', 'd', 'e', 'f', 'h', 'k', 'n', 'o', 'p', 't', 'u', 'v', 'w', 'y'])

// Word/line cursor movement and deletion keys remain text editing when combined
// with Option/Ctrl/Cmd inside a mouse-clicked editable field.
const EDIT_INLINE_KEYS = new Set([
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
])
const EDIT_NAV_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
])

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

function isMac(doc) {
  const nav = doc?.defaultView?.navigator ?? (typeof navigator === 'undefined' ? null : navigator)
  const platform = nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? ''
  return /mac|iphone|ipad|ipod/i.test(platform)
}

function isEditable(el) {
  if (!el || typeof el !== 'object') return false
  const tag = String(el.tagName || '').toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return Boolean(el.isContentEditable)
}

function isCombobox(el) {
  if (!el || typeof el !== 'object') return false
  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : el.role
  return String(role || '').toLowerCase() === 'combobox'
}

function isPrintableKey(key) {
  return typeof key === 'string' && [...key].length === 1
}

const activeByDoc = new WeakMap()

export function installFocusModality(doc = typeof document === 'undefined' ? null : document) {
  const root = doc?.documentElement
  if (!doc || !root) return () => {}
  let state = activeByDoc.get(doc)
  if (!state) {
    const mac = isMac(doc)
    const onKeyDown = (event) => {
      if (!event) return
      const key = event.key
      if (!key || MODIFIER_KEYS.has(key)) return
      const eventTarget = typeof event.composedPath === 'function'
        ? (event.composedPath()[0] ?? event.target)
        : event.target
      const editable = isEditable(eventTarget)
      if (event.metaKey || event.ctrlKey || event.altKey) {
        if (editable) {
          const lowerKey = key.toLowerCase()
          // Allow macOS Option and Windows/Linux AltGr (ctrlKey + altKey or AltGraph) printable
          // character input without activating keyboard focus rings during mouse-clicked typing,
          // while letting Windows/Linux Alt+letter command shortcuts engage keyboard modality.
          const isAltCharInput = !event.metaKey && isPrintableKey(key) && (
            Boolean(event.getModifierState?.('AltGraph'))
            || (event.altKey && ((mac && !event.ctrlKey) || (!mac && event.ctrlKey)))
          )
          if (isAltCharInput) return
          // macOS Cocoa/Emacs Ctrl text-editing bindings inside editable fields.
          if (mac && event.ctrlKey && !event.metaKey && !event.altKey && MAC_CTRL_EDIT_KEYS.has(lowerKey)) return
          // Standard text-editing shortcuts inside an already-focused editable field.
          if (!event.altKey && EDIT_SHORTCUT_KEYS.has(lowerKey)) return
          // Standard word/line deletion and horizontal cursor movement inside any editable field.
          if (EDIT_INLINE_KEYS.has(key)) return
          // Vertical cursor/line-boundary movement inside non-combobox editable fields.
          if (!isCombobox(eventTarget) && EDIT_NAV_KEYS.has(key)) return
        }
        // Command/navigation shortcuts (e.g. Mod+K palette, Mod+I inbox, Mod+[/] switch)
        // engage keyboard modality.
        root.setAttribute('data-bt-kbd', '')
        return
      }
      if (
        key === 'Tab'
        || key === 'F6'
        || !editable
        || (isCombobox(eventTarget) && COMBOBOX_NAV_KEYS.has(key))
      ) {
        root.setAttribute('data-bt-kbd', '')
      }
    }
    const onPointerDown = () => {
      root.removeAttribute('data-bt-kbd')
    }
    // Bind on window (when available) so capture-phase window shortcuts that call
    // stopPropagation() (e.g. Mod+K in SettingsIntent) do not block modality tracking.
    // Known boundary: Tab navigation exiting an embedded <webview> or sandboxed <iframe>
    // fires keydown inside the guest frame rather than the host window, so data-bt-kbd
    // engages on the next host keydown; we intentionally avoid focusin heuristics here so
    // OS window focus restoration or programmatic .focus() cannot flash rings on click.
    const target = typeof doc.defaultView?.addEventListener === 'function' ? doc.defaultView : doc
    target.addEventListener('keydown', onKeyDown, true)
    target.addEventListener('pointerdown', onPointerDown, true)
    root.setAttribute('data-bt-modality', '')
    state = { count: 0, target, onKeyDown, onPointerDown }
    activeByDoc.set(doc, state)
  }
  state.count += 1
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    state.count -= 1
    if (state.count <= 0) {
      state.target.removeEventListener('keydown', state.onKeyDown, true)
      state.target.removeEventListener('pointerdown', state.onPointerDown, true)
      root.removeAttribute('data-bt-kbd')
      root.removeAttribute('data-bt-modality')
      activeByDoc.delete(doc)
    }
  }
}
