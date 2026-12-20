// Desktop-only lazy wrapper for TextSelectionOverlay: keeps selection-range geometry
// (`text-selection.js`) and the floating Copy/Quote/Annotate overlay out of cold-start
// eager JS while arming automatically on idle or on the first text selection.
import { createElement as h, Suspense, useEffect, useState } from 'react'
import { createChunkLoader, createRetryableLazy, scheduleIdlePreload } from '../retryable-lazy.js'

const LazyOverlay = createRetryableLazy(
  createChunkLoader(
    () => import('../text-selection-overlay.js'),
    /\/text-selection-overlay(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.TextSelectionOverlay,
)

export function TextSelectionOverlay(props) {
  const [armed, setArmed] = useState(false)

  useEffect(() => {
    if (armed || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    let active = true
    const arm = () => {
      if (!active) return
      active = false
      setArmed(true)
    }
    const onSelectEvent = () => {
      const sel = window.getSelection?.()
      if (sel && !sel.isCollapsed && sel.toString().trim() !== '') arm()
    }
    const cancelIdle = scheduleIdlePreload(() => {
      void LazyOverlay.preload()
      arm()
    })
    document.addEventListener('mouseup', onSelectEvent)
    document.addEventListener('keyup', onSelectEvent)
    return () => {
      active = false
      cancelIdle?.()
      document.removeEventListener('mouseup', onSelectEvent)
      document.removeEventListener('keyup', onSelectEvent)
    }
  }, [armed])

  if (!armed) return null
  return h(Suspense, { fallback: null }, h(LazyOverlay, props))
}
