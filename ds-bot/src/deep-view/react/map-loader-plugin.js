// The plugin is a classic script, so keep the map runtime in a self-hosted
// ES module. Native imports cache successful loads, including concurrent cards.
export async function loadMapLibre() {
  let href = '/api/bot/deep-view-map.js'
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== '') {
    try { href = new URL('api/bot/deep-view-map.js', document.baseURI).href } catch {}
  }
  const runtime = await import(href)
  return runtime.loadMapLibre()
}
