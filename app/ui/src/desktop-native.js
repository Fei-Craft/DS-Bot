// Desktop-only renderer polish helpers (loaded from `app/ui/src/main.js`).
const SHORT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email'])

/**
 * Turn off Chromium spellcheck red underlines on single-line inputs (names,
 * search boxes, URLs, IDs, settings fields) unless the input explicitly declares
 * a `spellcheck` attribute. Multi-line `<textarea>` and contenteditable fields
 * keep OS spellcheck untouched.
 */
export function applyShortInputSpellcheck(element) {
  if (!element || element.tagName !== 'INPUT') return false
  if (typeof element.hasAttribute !== 'function' || element.hasAttribute('spellcheck')) return false
  const type = String(element.type || 'text').toLowerCase()
  if (!SHORT_INPUT_TYPES.has(type)) return false
  element.spellcheck = false
  return true
}

export function installShortInputSpellcheck(doc = globalThis.document) {
  if (!doc || typeof doc.addEventListener !== 'function') return () => {}
  const onFocusIn = (event) => {
    const target = typeof event?.composedPath === 'function'
      ? (event.composedPath()[0] ?? event.target)
      : event?.target
    applyShortInputSpellcheck(target)
  }
  doc.addEventListener('focusin', onFocusIn, true)
  return () => {
    doc.removeEventListener('focusin', onFocusIn, true)
  }
}

/**
 * Synchronous cold-start bootstrap for `data-bt-kbd` before the deferred
 * `motion-rest.js` chunk installs the full `installFocusModality()` tracker.
 * Disposing only detaches the bootstrap listeners so active keyboard modality
 * is handed off seamlessly.
 */
const MODIFIER_KEY_RE = /^(?:Shift|Control|Alt|Meta|AltGraph|CapsLock|NumLock|ScrollLock|Dead|Process|Unidentified)$/
const NON_TEXT_INPUT_RE = /^(?:button|checkbox|color|file|image|radio|range|reset|submit)$/i
const COMBO_NAV_RE = /^(?:ArrowUp|ArrowDown|Home|End|PageUp|PageDown)$/
const EDIT_SHORTCUT_RE = /^(?:a|c|v|x|z|y|enter)$/i
const MAC_CTRL_EDIT_RE = /^[abdefhknoptuvwy]$/i
const EDIT_INLINE_RE = /^(?:Backspace|Delete|ArrowLeft|ArrowRight)$/
const EDIT_NAV_RE = /^(?:ArrowUp|ArrowDown|Home|End)$/

export function primeFocusModality(doc = globalThis.document) {
  const root = doc?.documentElement
  const target = typeof doc?.defaultView?.addEventListener === 'function' ? doc.defaultView : doc
  if (!root || typeof target?.addEventListener !== 'function') return () => {}
  const nav = doc?.defaultView?.navigator ?? (typeof navigator === 'undefined' ? null : navigator)
  const mac = /mac|iphone|ipad|ipod/i.test(nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? '')
  const onKeyDown = (event) => {
    const key = event?.key
    if (!key || MODIFIER_KEY_RE.test(key)) return
    if (key === 'Tab' || key === 'F6') { root.setAttribute('data-bt-kbd', ''); return }
    const el = typeof event.composedPath === 'function' ? (event.composedPath()[0] ?? event.target) : event.target
    const tag = String(el?.tagName || '').toUpperCase()
    const editable = tag === 'TEXTAREA' || Boolean(el?.isContentEditable)
      || (tag === 'INPUT' && !NON_TEXT_INPUT_RE.test(String(el?.type || 'text')))
    const isCombo = String(el?.getAttribute?.('role') ?? el?.role ?? '').toLowerCase() === 'combobox'
    if (event.metaKey || event.ctrlKey || event.altKey) {
      if (editable) {
        const isAltCharInput = !event.metaKey && [...key].length === 1 && (
          Boolean(event.getModifierState?.('AltGraph'))
          || (event.altKey && ((mac && !event.ctrlKey) || (!mac && event.ctrlKey)))
        )
        if (isAltCharInput) return
        if (mac && event.ctrlKey && !event.metaKey && !event.altKey && MAC_CTRL_EDIT_RE.test(key)) return
        if (!event.altKey && EDIT_SHORTCUT_RE.test(key)) return
        if (EDIT_INLINE_RE.test(key)) return
        if (!isCombo && EDIT_NAV_RE.test(key)) return
      }
      root.setAttribute('data-bt-kbd', '')
      return
    }
    if ((el && !editable) || (isCombo && COMBO_NAV_RE.test(key))) {
      root.setAttribute('data-bt-kbd', '')
    }
  }
  const onPointerDown = () => {
    root.removeAttribute('data-bt-kbd')
  }
  target.addEventListener('keydown', onKeyDown, true)
  target.addEventListener('pointerdown', onPointerDown, true)
  root.setAttribute('data-bt-modality', '')
  return () => {
    target.removeEventListener('keydown', onKeyDown, true)
    target.removeEventListener('pointerdown', onPointerDown, true)
  }
}
