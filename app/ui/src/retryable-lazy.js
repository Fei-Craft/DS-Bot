// Shared retryable React.lazy helper so chunk load failures are never permanently cached
// inside React's lazy payload. Reused by engine-settings-bridge, right-panel terminal,
// settings-entry-lazy, and settings-pages-lazy.
import { createElement as h, lazy, Suspense, useRef } from 'react'
import { createChunkLoader, requestWindowReload } from '../../../ds-bot/src/client/reload-action.js'

export { createChunkLoader }

/**
 * Flush any debounced composer drafts into browser storage synchronously before
 * performing a full window reload to clear Chromium's poisoned module map.
 * When unsent in-memory attachments exist, prompts for explicit confirmation first.
 */
export function reloadWindowSafely(options) {
  return requestWindowReload(options)
}

/**
 * Schedules a low-priority preload callback after `delayMs` and browser idle time.
 * Automatically no-ops in non-browser or React `act()` test environments so unit
 * tests never observe unsolicited background timers or dynamic imports.
 */
export function scheduleIdlePreload(task, delayMs = 0, idleTimeoutMs = 500) {
  if (
    globalThis.IS_REACT_ACT_ENVIRONMENT === true
    || typeof window === 'undefined'
    || typeof document === 'undefined'
  ) {
    return () => {}
  }
  let cancelled = false
  let timer = null
  let idle = null
  const run = () => {
    idle = null
    if (cancelled) return
    task()
  }
  const armIdle = () => {
    timer = null
    if (cancelled) return
    if (typeof globalThis.requestIdleCallback === 'function') {
      idle = globalThis.requestIdleCallback(run, { timeout: idleTimeoutMs })
    } else {
      run()
    }
  }
  if (delayMs > 0) timer = setTimeout(armIdle, delayMs)
  else armIdle()
  return () => {
    cancelled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (idle !== null && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(idle)
      idle = null
    }
  }
}

/**
 * Wraps `React.lazy` so a failed module load is not stuck on React's cached rejected
 * payload: calling `Component.reset()` bumps the attempt counter and creates a fresh
 * lazy wrapper that invokes `loadModule(attempt)` again on the next render.
 *
 * Calling `Component.preload()` warms the chunk ahead of user interaction and caches
 * the resolved component. When `preload()` completes before the first render of an
 * attempt epoch, `RetryableLazy` renders the resolved component synchronously without
 * entering `React.lazy` / `<Suspense>` (avoiding React 19's 300ms Suspense reveal
 * throttle on first click) while preserving element-type stability for any component
 * that already mounted through `React.lazy`.
 */
export function createRetryableLazy(loadModule, pickExport) {
  let attempt = 0
  let Inner = null
  let resolved = null
  let inflight = null
  let inflightAttempt = -1
  let lastLoadedAttempt = -1
  let hadRendered = false

  const startLoad = (currentAttempt) => {
    if (inflight !== null && inflightAttempt === currentAttempt) return inflight
    lastLoadedAttempt = currentAttempt
    const promise = Promise.resolve()
      .then(() => loadModule(currentAttempt))
      .then((mod) => {
        const picked = typeof pickExport === 'function' ? pickExport(mod) : mod?.default
        if (!picked) throw new Error('Lazy module did not provide the expected view')
        if (attempt === currentAttempt) resolved = picked
        return { default: picked }
      })
      .finally(() => {
        if (inflight === promise) {
          inflight = null
          inflightAttempt = -1
        }
      })
    inflight = promise
    inflightAttempt = currentAttempt
    return promise
  }

  const ensure = () => {
    if (Inner === null) {
      hadRendered = true
      const currentAttempt = attempt
      Inner = lazy(() => startLoad(currentAttempt))
    }
    return Inner
  }

  function RetryableLazy(props) {
    hadRendered = true
    if (Inner === null && resolved !== null) return h(resolved, props)
    const Target = ensure()
    return h(Target, props)
  }

  RetryableLazy.preload = () => {
    if (resolved !== null) return Promise.resolve(resolved)
    const currentAttempt = attempt
    return startLoad(currentAttempt).then(
      mod => mod.default,
      () => null,
    )
  }
  RetryableLazy.isLoaded = () => resolved !== null
  RetryableLazy.reset = (expectedAttempt) => {
    if (expectedAttempt !== undefined && attempt !== expectedAttempt) return
    if (Inner === null && resolved === null && inflight === null && lastLoadedAttempt !== attempt && hadRendered) return
    attempt += 1
    Inner = null
    resolved = null
    inflight = null
    inflightAttempt = -1
    hadRendered = true
  }
  RetryableLazy.attempt = () => attempt
  return RetryableLazy
}

export function createLazyPass(loadModule, exportName) {
  const Lazy = createRetryableLazy(loadModule, m => m[exportName])
  return props => h(Suspense, { fallback: null }, h(Lazy, props))
}

export function createLazyGate(loadModule, exportName, useActive) {
  const Lazy = createRetryableLazy(loadModule, m => m[exportName])
  return function LazyGated(props) {
    const everActiveRef = useRef(false)
    if (useActive(props)) everActiveRef.current = true
    if (!everActiveRef.current) return null
    return h(Suspense, { fallback: null }, h(Lazy, props))
  }
}
