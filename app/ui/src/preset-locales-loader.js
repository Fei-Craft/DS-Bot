// Retryable lazy loader for built-in Agent preset locales (`settings.agentPreset`).
// Keeps preset-locales.js out of the eager JS bundle while matching ensureLocale()'s
// bounded retry semantics and preserving a retryable entry point after transient failures.
import { createChunkLoader } from './retryable-lazy.js'

const DEFAULT_RETRIES = 2
const DEFAULT_RETRY_DELAY_MS = 150

export const PRESET_LOCALES_CHUNK_PATTERN = /\/preset-locales(?:-(?!loader(?:[-.]|$))[^/?#]+)?\.js(?:$|[?#])/i

const loadPresetLocalesChunk = createChunkLoader(
  () => import('./preset-locales.js'),
  PRESET_LOCALES_CHUNK_PATTERN,
)

export function createBuiltinPresetLocalesLoader(options = {}) {
  const loadChunk = typeof options.loadChunk === 'function' ? options.loadChunk : loadPresetLocalesChunk
  const retries = options.retries ?? DEFAULT_RETRIES
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  let attempt = 0
  let registered = false
  let inflight = null

  const ensure = (locale) => {
    if (registered) return Promise.resolve(true)
    if (inflight) return inflight
    const promise = (async () => {
      let lastErr
      for (let tries = 0; tries <= retries; tries += 1) {
        const currentAttempt = attempt
        try {
          const mod = await loadChunk(currentAttempt)
          if (typeof mod?.registerBuiltinPresetLocales !== 'function') {
            throw new Error('preset-locales chunk did not export registerBuiltinPresetLocales')
          }
          mod.registerBuiltinPresetLocales(locale)
          registered = true
          return true
        } catch (err) {
          lastErr = err
          attempt = currentAttempt + 1
          if (tries < retries && retryDelayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, retryDelayMs * (tries + 1)))
          }
        }
      }
      throw lastErr
    })().finally(() => {
      if (inflight === promise) inflight = null
    })
    inflight = promise
    return promise
  }

  return {
    ensure,
    isRegistered: () => registered,
  }
}

const defaultLoader = createBuiltinPresetLocalesLoader()

export function ensureBuiltinPresetLocales(locale) {
  return defaultLoader.ensure(locale)
}
