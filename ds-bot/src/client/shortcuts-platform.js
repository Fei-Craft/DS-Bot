// Shared Apple platform detection leaf module used by both eager `shortcuts-model.js`
// and on-demand `shortcuts-display.js` without creating a circular import.

const APPLE_PLATFORM_RE = /mac|\bios\b|iphone|ipad|ipod/i

export function isMacPlatform() {
  if (typeof navigator === 'undefined') return false
  const uaPlatform = navigator.userAgentData?.platform
  if (uaPlatform) {
    if (APPLE_PLATFORM_RE.test(uaPlatform)) return true
    if (/win|linux|android|chrome\s*os|cros/i.test(uaPlatform)) return false
  }
  return APPLE_PLATFORM_RE.test(navigator.platform || navigator.userAgent || '')
}
