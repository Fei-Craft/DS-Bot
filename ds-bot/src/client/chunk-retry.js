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
  return chunkPattern
}

export function findChunkUrl(error, chunkPattern) {
  const pattern = toChunkRegExp(chunkPattern)
  if (!pattern) return null
  const msg = String(error?.message ?? error ?? '')
  const urlMatches = msg.match(/(?:https?|dsh-app|file):\/\/[^\s'")]+/gi) ?? []
  for (const candidate of urlMatches) {
    if (pattern.test(candidate)) return candidate
  }
  try {
    const entries = globalThis.performance?.getEntriesByType?.('resource') ?? []
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = String(entries[i]?.name ?? '')
      if (pattern.test(name)) return name
    }
  } catch {
    // Ignore restricted performance API environments.
  }
  return null
}

/**
 * Wraps a dynamic `import()` function so retries on attempt > 0 bust the module cache URL
 * when the failed chunk URL is discoverable from the error or performance resource timeline.
 *
 * - For 0-arg thunks (`() => import('./chunk.js')`), automatically imports the busted URL.
 * - For parameterized custom loaders (`(ctx) => ...`), always invokes `importFn` with
 *   `{ attempt, bustedUrl, importBusted }` so sibling chunk imports and style installation
 *   are never bypassed on retry.
 */
export function createChunkLoader(
  importFn,
  chunkPattern,
  importUrl = url => import(/* @vite-ignore */ url),
) {
  let lastFailedUrl = null
  return (attempt = 0) => {
    const chunkUrl = attempt > 0 && chunkPattern
      ? (lastFailedUrl || findChunkUrl(null, chunkPattern))
      : null
    const bustedUrl = chunkUrl ? bustImportUrl(chunkUrl, attempt) : null
    const importBusted = (url = bustedUrl) => (url ? importUrl(url) : null)
    const run = () => {
      if (bustedUrl && importFn.length === 0) return importBusted(bustedUrl)
      return importFn({ attempt, bustedUrl, importBusted })
    }
    return Promise.resolve().then(run).catch((err) => {
      lastFailedUrl = findChunkUrl(err, chunkPattern) || lastFailedUrl
      throw err
    })
  }
}
