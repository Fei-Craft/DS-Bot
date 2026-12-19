// Plugin-bundle on-demand loader for split locale packs (`assets/locales/<lang>.js`).
// Loads classic `<script>` tags from `/api/bot/locales/<lang>.js`, which works offline
// under strict `script-src 'self'` CSP without bundling all locales into `client.js`.
import { LOCALE_ASSETS_ROUTE, LOCALE_GLOBAL_KEY, localeAssetFile } from '../../shared/locale-assets.js'

const pendingScripts = new Map()

export const DEFAULT_LOCALE_LOAD_TIMEOUT_MS = 15_000

export function resolveLocaleUrl(chunkKey, attempt = 0) {
  const rel = `${LOCALE_ASSETS_ROUTE}/${localeAssetFile(chunkKey)}`
  let href = `/${rel}`
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== '') {
    const hasBaseTag = Boolean(document.querySelector?.('base[href]'))
    try { href = new URL(hasBaseTag ? rel : `/${rel}`, document.baseURI).href } catch {}
  }
  if (attempt > 0) {
    const sep = href.includes('?') ? '&' : '?'
    href = `${href}${sep}retry=${attempt}`
  }
  return href
}

export function loadPluginLocaleChunk(chunkKey, attempt = 0, { timeoutMs = DEFAULT_LOCALE_LOAD_TIMEOUT_MS } = {}) {
  const existing = globalThis?.[LOCALE_GLOBAL_KEY]?.[chunkKey]
  if (existing && typeof existing === 'object') return Promise.resolve(existing)
  const inflight = pendingScripts.get(chunkKey)
  if (inflight) return inflight
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error(`Locale bundle "${chunkKey}" requires a browser document`))
  }
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = resolveLocaleUrl(chunkKey, attempt)
    script.async = true
    let settled = false
    let timer = null
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      script.onload = null
      script.onerror = null
      script.remove()
      pendingScripts.delete(chunkKey)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    script.onload = () => {
      if (settled) return
      settled = true
      cleanup()
      const mod = globalThis?.[LOCALE_GLOBAL_KEY]?.[chunkKey]
      if (!mod || typeof mod !== 'object') {
        reject(new Error(`Locale bundle "${chunkKey}" did not register its exports`))
        return
      }
      resolve(mod)
    }
    script.onerror = () => {
      fail(new Error(`Failed to load ${LOCALE_ASSETS_ROUTE}/${localeAssetFile(chunkKey)}`))
    }
    if (timeoutMs > 0 && typeof setTimeout === 'function') {
      timer = setTimeout(() => {
        fail(new Error(`Timed out loading ${LOCALE_ASSETS_ROUTE}/${localeAssetFile(chunkKey)}`))
      }, timeoutMs)
    }
    document.head.appendChild(script)
  })
  pendingScripts.set(chunkKey, promise)
  return promise
}
