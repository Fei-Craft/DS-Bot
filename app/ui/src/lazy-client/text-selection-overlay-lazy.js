// Desktop-only lazy wrapper for TextSelectionOverlay: keeps selection-range geometry
// (`text-selection.js`) and the floating Copy/Quote/Annotate overlay out of cold-start
// eager JS while arming automatically on idle or on the first text selection.
import { createElement as h, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createChunkLoader, createRetryableLazy, scheduleIdlePreload } from '../retryable-lazy.js'

const LazyOverlay = createRetryableLazy(
  createChunkLoader(
    () => import('../text-selection-overlay.js'),
    /\/text-selection-overlay(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.TextSelectionOverlay,
)

function isMacPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

function isContextClick(event) {
  return Boolean(event && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform())))
}

function isContextMenuKey(event) {
  return Boolean(event && (event.key === 'ContextMenu' || event.key === 'F10' || event.key === 'Control'))
}

export function TextSelectionOverlay(props) {
  const [armed, setArmed] = useState(false)
  const skipMountCaptureRef = useRef(false)
  const cleanupContextRef = useRef(null)

  const onOverlayMount = useCallback(() => {
    cleanupContextRef.current?.()
    cleanupContextRef.current = null
  }, [])

  // Track contextmenu/right-click until the real overlay mounts so a right-click
  // before or during lazy chunk loading never lets mount capture draw over the native menu.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const onContextMenu = () => {
      skipMountCaptureRef.current = true
    }
    const onMouseDown = (event) => {
      skipMountCaptureRef.current = isContextClick(event)
    }
    document.addEventListener('contextmenu', onContextMenu)
    document.addEventListener('mousedown', onMouseDown)
    const cleanup = () => {
      document.removeEventListener('contextmenu', onContextMenu)
      document.removeEventListener('mousedown', onMouseDown)
    }
    cleanupContextRef.current = cleanup
    return () => {
      cleanup()
      if (cleanupContextRef.current === cleanup) cleanupContextRef.current = null
    }
  }, [])

  useEffect(() => {
    if (armed || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    let active = true
    const arm = () => {
      if (!active) return
      active = false
      setArmed(true)
    }
    const onSelectEvent = (event) => {
      if (event?.type === 'mouseup' && isContextClick(event)) {
        skipMountCaptureRef.current = true
        return
      }
      if (event?.type === 'keyup' && (isContextMenuKey(event) || (event.key === 'Shift' && skipMountCaptureRef.current))) {
        skipMountCaptureRef.current = true
        return
      }
      const sel = window.getSelection?.()
      if (sel && !sel.isCollapsed && sel.toString().trim() !== '') {
        skipMountCaptureRef.current = false
        arm()
      }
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
  return h(Suspense, { fallback: null }, h(LazyOverlay, { ...props, skipMountCaptureRef, onMount: onOverlayMount }))
}
