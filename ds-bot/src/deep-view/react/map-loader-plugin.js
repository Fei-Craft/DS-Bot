// The plugin is a classic script, so keep the map runtime in a self-hosted
// ES module. Native imports cache successful loads, including concurrent cards.
export async function loadMapLibre() {
  const url = new URL('api/bot/deep-view-map.js', document.baseURI)
  const runtime = await import(url.href)
  return runtime.loadMapLibre()
}
