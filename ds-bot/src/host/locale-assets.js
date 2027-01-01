// Serves the standalone minified locale bundles (`assets/locales/<lang>.js`)
// one exact route per file, so non-English plugin sessions load only the active
// language pack on demand under strict `script-src 'self'` CSP with ETag caching.
import { readFile, stat } from 'node:fs/promises'
import { LOCALE_ASSETS_ROUTE, LOCALE_CHUNK_KEYS, localeAssetFile } from '../shared/locale-assets.js'

export const LOCALE_ASSETS_DIR = new URL('../../assets/locales/', import.meta.url)

function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== 'string' || !headerValue) return false
  const trimmed = headerValue.trim()
  if (trimmed === '*') return true
  return trimmed.split(',').some((candidate) => {
    const tag = candidate.trim()
    return tag === etag || tag === `W/${etag}`
  })
}

export function createLocaleAssetRoute(chunkKey, fileUrl = new URL(localeAssetFile(chunkKey), LOCALE_ASSETS_DIR)) {
  const file = localeAssetFile(chunkKey)
  return {
    path: `/${LOCALE_ASSETS_ROUTE}/${file}`,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let info
      try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      // The URL stays the same when an update rebuilds the asset, so the browser checks
      // the tag on each load instead of keeping a stale copy for a fixed time.
      const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
      const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
      if (matchesIfNoneMatch(request?.headers?.get('if-none-match'), etag)) {
        return new Response(null, { status: 304, headers })
      }
      let body
      try { body = await readFile(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      return new Response(body, { status: 200, headers })
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  for (const chunkKey of LOCALE_CHUNK_KEYS) {
    const file = localeAssetFile(chunkKey)
    ctx.effect(() => ctx.connection.fetch.register(createLocaleAssetRoute(chunkKey)), `ds-bot: locale route ${file}`)
  }
}
