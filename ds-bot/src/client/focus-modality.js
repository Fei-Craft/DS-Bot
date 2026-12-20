// Tracks keyboard focus-navigation modality (`data-bt-kbd` on <html>).
// In Chromium/Electron, <input> and <textarea> match :focus-visible even on
// mouse click; gating 2px accent rings on `html[data-bt-kbd]` preserves
// DS Bot's restrained hairline/glass surfaces on pointer clicks while keeping
// WCAG 2.2 AA focus rings on keyboard navigation and in `forced-colors: active`.
const NAV_KEYS = new Set([
  'Tab',
  'F6',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Escape',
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

const activeByDoc = new WeakMap()

export function installFocusModality(doc = typeof document === 'undefined' ? null : document) {
  const root = doc?.documentElement
  if (!doc || !root) return () => {}
  let state = activeByDoc.get(doc)
  if (!state) {
    const onKeyDown = (event) => {
      if (!event || event.metaKey || event.ctrlKey || event.altKey) return
      const key = event.key
      if (key === 'Tab' || key === 'F6' || (NAV_KEYS.has(key) && !isEditable(event.target))) {
        root.setAttribute('data-bt-kbd', '')
      }
    }
    const onPointerDown = () => {
      root.removeAttribute('data-bt-kbd')
    }
    doc.addEventListener('keydown', onKeyDown, true)
    doc.addEventListener('pointerdown', onPointerDown, true)
    state = { count: 0, onKeyDown, onPointerDown }
    activeByDoc.set(doc, state)
  }
  state.count += 1
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    state.count -= 1
    if (state.count <= 0) {
      doc.removeEventListener('keydown', state.onKeyDown, true)
      doc.removeEventListener('pointerdown', state.onPointerDown, true)
      root.removeAttribute('data-bt-kbd')
      activeByDoc.delete(doc)
    }
  }
}
