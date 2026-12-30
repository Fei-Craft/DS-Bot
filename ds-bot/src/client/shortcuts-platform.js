// Shared Apple platform detection leaf module used by both eager `shortcuts-model.js`
// and on-demand `shortcuts-display.js` without creating a circular import.

export function isMacPlatform() {
  if (typeof navigator === 'undefined') return false
  const uaPlatform = navigator.userAgentData?.platform
  if (uaPlatform) {
    if (/mac|ios|iphone|ipad|ipod/i.test(uaPlatform)) return true
    if (/win|linux|android|cros/i.test(uaPlatform)) return false
  }
  return /mac|ios|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '')
}
