// A retained main view can still be hidden, behind another window or covered by a dialog.
export function isWindowWatching() {
  if (typeof document === 'undefined') return true
  if (document.hidden === true || document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && document.hasFocus() === false) return false
  return true
}

export function isChatCovered(snap) {
  return snap?.inbox === true || snap?.chatCovered === true || Boolean(snap?.newChat || snap?.settings || snap?.memory)
}
