// The interface motion level (Settings → Appearance), with the system's reduced-motion
// request: `off` holds everything still, `reduced` keeps only short one-shot moves. No
// React here, so the avatar's live layer (avatar/live.js) shares it.
export const effectsTier = () => {
  const tier = typeof document === 'undefined' ? undefined : (document.body?.dataset?.btEffects || document.documentElement?.dataset?.btEffects)
  return tier === 'reduced' || tier === 'off' ? tier : 'full'
}
export const systemReducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
export const reducedMotion = () => effectsTier() === 'off' || systemReducedMotion()
export const reducedEffects = () => effectsTier() !== 'full' || systemReducedMotion()
// Subscribes to both OS `prefers-reduced-motion` changes and runtime `data-bt-effects`
// attribute toggles on `document.body` / `document.documentElement`.
export function watchReducedMotion(listener) {
  const query = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-reduced-motion: reduce)') : null
  query?.addEventListener?.('change', listener)
  let observer = null
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    observer = new MutationObserver(listener)
    const opts = { attributes: true, attributeFilter: ['data-bt-effects'] }
    if (document.body) observer.observe(document.body, opts)
    if (document.documentElement) observer.observe(document.documentElement, opts)
  }
  return () => {
    query?.removeEventListener?.('change', listener)
    observer?.disconnect()
  }
}
// A page whose code is still loading marks its placeholder with this attribute; the old
// page waits for it, so a Settings view transition lands on the page and not on the placeholder.
export const PAGE_LOADING = 'data-page-loading'
