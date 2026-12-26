// Shared factory for compact desktop-only lazy components: isolates chunk load failures
// inside a local compact ChatErrorBoundary with working Retry reset and unmount recovery.
import { createElement as h, Suspense, useEffect, useRef, useState } from 'react'
import { ChatErrorBoundary } from '../error-boundary.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export function createCompactLazy({
  name,
  load,
  chunkPattern,
  pick,
  shouldRender = null,
  getFallback = null,
  getErrorFallback = null,
  getResetKey = null,
  isFallbackOnly = null,
}) {
  let loadFailed = false
  let hadFailure = false
  let loadEpoch = 0
  const recoveryListeners = new Set()
  const baseLoadMod = createChunkLoader(load, chunkPattern)
  const loadMod = (attempt = 0) => Promise.resolve()
    .then(() => baseLoadMod(attempt))
    .then((mod) => {
      const picked = typeof pick === 'function' ? pick(mod) : mod?.default
      if (!picked) throw new Error('Lazy module did not provide the expected view')
      if (attempt === LazyComponent.attempt()) {
        loadFailed = false
        if (hadFailure) {
          hadFailure = false
          loadEpoch += 1
          for (const notify of recoveryListeners) notify(loadEpoch)
        }
      }
      return { default: picked }
    })
    .catch((err) => {
      if (attempt === LazyComponent.attempt()) {
        loadFailed = true
        hadFailure = true
      }
      throw err
    })
  const LazyComponent = createRetryableLazy(loadMod)
  const resetLoader = () => {
    loadFailed = false
    LazyComponent.reset()
  }
  const reset = () => {
    if (loadFailed) resetLoader()
  }

  function CompactLazy(props) {
    const attemptedRef = useRef(false)
    const [epoch, setEpoch] = useState(() => loadEpoch)
    const propResetKey = getResetKey ? getResetKey(props) : undefined
    const prevResetKeyRef = useRef(propResetKey)
    useEffect(() => {
      const onRecover = (nextEpoch) => {
        setEpoch(prev => (prev === nextEpoch ? prev : nextEpoch))
      }
      recoveryListeners.add(onRecover)
      onRecover(loadEpoch)
      return () => {
        recoveryListeners.delete(onRecover)
        if (recoveryListeners.size === 0) {
          if (loadFailed) resetLoader()
          hadFailure = false
        }
      }
    }, [])
    if (shouldRender && !shouldRender(props)) {
      attemptedRef.current = false
      return null
    }
    if (loadFailed && (!attemptedRef.current || prevResetKeyRef.current !== propResetKey)) resetLoader()
    prevResetKeyRef.current = propResetKey
    attemptedRef.current = true
    const fallback = getFallback ? getFallback(props) : null
    const errorFallback = getErrorFallback ? getErrorFallback(props) : fallback
    const fallbackOnly = Boolean(isFallbackOnly?.(props))
    const resetKey = propResetKey === undefined ? epoch : `${epoch}:${String(propResetKey)}`
    return h(
      ChatErrorBoundary,
      {
        name,
        variant: 'compact',
        resetKey,
        onRetry: reset,
        ...(errorFallback ? { fallback: errorFallback } : {}),
        ...(fallbackOnly ? { fallbackOnly: true } : {}),
      },
      h(Suspense, { fallback }, h(LazyComponent, props)),
    )
  }
  CompactLazy.reset = resetLoader
  return CompactLazy
}
