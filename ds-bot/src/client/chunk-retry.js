// Shared cache-busting dynamic chunk loader for retrying failed ESM chunk imports
// across both DS Bot client modules (e.g. sidebar update popover) and desktop app
// lazy boundaries (`app/ui/src/retryable-lazy.js`).

export function bustImportUrl(url, attempt = 0) {
  const raw = String(url ?? '')
  if (!raw || attempt <= 0) return raw
  const hashIdx = raw.indexOf('#')
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : ''
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const queryIdx = withoutHash.indexOf('?')
  if (queryIdx < 0) return `${withoutHash}?retry=${attempt}${hash}`
  const base = withoutHash.slice(0, queryIdx)
  const params = new URLSearchParams(withoutHash.slice(queryIdx + 1))
  params.set('retry', String(attempt))
  return `${base}?${params.toString()}${hash}`
}

function toChunkRegExp(chunkPattern) {
  if (!chunkPattern) return null
  if (typeof chunkPattern === 'string') {
    const escaped = chunkPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`/${escaped}(?:-[^/?#]+)?\\.js(?:$|[?#])`, 'i')
  }
  if (chunkPattern instanceof RegExp && (chunkPattern.global || chunkPattern.sticky)) {
    return new RegExp(chunkPattern.source, chunkPattern.flags.replace(/[gy]/g, ''))
  }
  return chunkPattern
}

const ALLOWED_CHUNK_PROTOCOLS = new Set(['http:', 'https:', 'dsh-app:', 'file:'])
const ALLOWED_RESOURCE_INITIATORS = new Set(['script', 'link', ''])

function parseBaseUrl(raw) {
  const UrlCtor = globalThis.URL
  if (typeof UrlCtor !== 'function') return null
  if (raw instanceof UrlCtor) return raw
  if (typeof raw !== 'string' || !raw) return null
  try {
    return new UrlCtor(raw)
  } catch {
    return null
  }
}

function getExpectedBaseUrl(trustedBase = undefined) {
  if (trustedBase !== undefined && trustedBase !== null) {
    return parseBaseUrl(trustedBase)
  }
  return parseBaseUrl(globalThis.location?.href)
}

function isTrustedChunkUrl(candidate, expectedBase) {
  const UrlCtor = globalThis.URL
  if (typeof UrlCtor !== 'function') return false
  let parsed
  try {
    parsed = new UrlCtor(candidate)
  } catch {
    return false
  }
  if (!ALLOWED_CHUNK_PROTOCOLS.has(parsed.protocol)) return false
  if (!expectedBase) return false
  if (parsed.protocol !== expectedBase.protocol) return false
  if (expectedBase.protocol === 'file:') {
    if (parsed.host !== expectedBase.host) return false
    const baseDir = expectedBase.pathname.slice(0, expectedBase.pathname.lastIndexOf('/') + 1)
    return baseDir.length > 0 && parsed.pathname.startsWith(baseDir)
  }
  if (expectedBase.protocol === 'http:' || expectedBase.protocol === 'https:') {
    return parsed.origin !== 'null' && parsed.origin === expectedBase.origin
  }
  if (parsed.host === '' || parsed.host !== expectedBase.host) return false
  if (expectedBase.origin !== 'null' && parsed.origin !== expectedBase.origin) return false
  return true
}

export function findChunkUrl(error, chunkPattern, options = undefined) {
  const pattern = toChunkRegExp(chunkPattern)
  if (!pattern) return null
  const expectedBase = getExpectedBaseUrl(options?.trustedBase)
  if (!expectedBase) return null
  const msg = String(error?.message ?? error ?? '')
  const urlMatches = msg.match(/(?:https?|dsh-app|file):\/\/[^\s'")]+/gi) ?? []
  for (const candidate of urlMatches) {
    if (pattern.test(candidate) && isTrustedChunkUrl(candidate, expectedBase)) return candidate
  }
  try {
    const entries = globalThis.performance?.getEntriesByType?.('resource') ?? []
    let fallbackMatch = null
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      const initiator = String(entry?.initiatorType ?? '').toLowerCase()
      if (!ALLOWED_RESOURCE_INITIATORS.has(initiator)) continue
      const name = String(entry?.name ?? '')
      if (!pattern.test(name) || !isTrustedChunkUrl(name, expectedBase)) continue
      if (initiator === 'script') return name
      if (!fallbackMatch) fallbackMatch = name
    }
    if (fallbackMatch) return fallbackMatch
  } catch {
    // Ignore restricted performance API environments.
  }
  return null
}

function isZeroArgThunk(fn) {
  if (typeof fn !== 'function' || fn.length > 0) return false
  try {
    const src = Function.prototype.toString.call(fn).trim()
    // Bound/native functions serialize as `[native code]` and cannot be assumed 0-arg.
    if (/\{\s*\[native code\]\s*\}$/.test(src)) return false
    // Functions that read `arguments` despite an empty parameter list are retry-aware loaders.
    if (/\barguments\b/.test(src)) return false
    return /^(?:async\s+)?(?:function(?:\s+[^(\s]+)?\s*|[^(=>\s]+\s*)?\(\s*\)/.test(src)
  } catch {
    return false
  }
}

/**
 * Wraps a dynamic `import()` function so retries on attempt > 0 bust the module cache URL
 * when the failed chunk URL is discoverable from the error or performance resource timeline.
 *
 * - Pass `{ autoBust: false }` (or `{ autoBust: true }`) as the 3rd or 4th argument to
 *   explicitly control whether retries auto-import the busted URL or always invoke `importFn`.
 * - Pass `{ trustedBase }` (URL or string) when running outside a browser `location` context
 *   to supply the trusted origin/base directory; without a valid `location.href` or
 *   `trustedBase`, URL discovery fails closed and returns `null`.
 * - When `autoBust` is omitted, 0-arg thunks with an empty `()` parameter list (and no
 *   `arguments` reference) automatically import the busted URL, while parameterized loaders
 *   (including default/rest/`arguments` loaders) always invoke
 *   `importFn({ attempt, bustedUrl, importBusted })` so sibling chunk imports and style
 *   installation are never bypassed on retry.
 */
export function createChunkLoader(
  importFn,
  chunkPattern,
  importUrlOrOptions = undefined,
  maybeOptions = undefined,
) {
  const options = (typeof importUrlOrOptions === 'object' && importUrlOrOptions !== null)
    ? importUrlOrOptions
    : (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {})
  const importUrl = typeof importUrlOrOptions === 'function'
    ? importUrlOrOptions
    : (typeof options.importUrl === 'function'
      ? options.importUrl
      : (url => import(/* @vite-ignore */ url)))
  const autoBust = typeof options.autoBust === 'boolean'
    ? options.autoBust
    : isZeroArgThunk(importFn)
  const findOptions = options.trustedBase !== undefined ? { trustedBase: options.trustedBase } : undefined
  let lastFailedUrl = null
  return (attempt = 0) => {
    const chunkUrl = attempt > 0 && chunkPattern
      ? (lastFailedUrl || findChunkUrl(null, chunkPattern, findOptions))
      : null
    const bustedUrl = chunkUrl ? bustImportUrl(chunkUrl, attempt) : null
    const importBusted = (url = bustedUrl) => (url ? importUrl(url) : null)
    const run = () => {
      if (bustedUrl && autoBust) return importBusted(bustedUrl)
      return importFn({ attempt, bustedUrl, importBusted })
    }
    return Promise.resolve().then(run).catch((err) => {
      lastFailedUrl = findChunkUrl(err, chunkPattern, findOptions) || lastFailedUrl
      throw err
    })
  }
}
