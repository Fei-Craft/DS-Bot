// Desktop-only lazy wrapper for TextSelectionOverlay: keeps selection-range geometry
// (`text-selection.js`) and the floating Copy/Quote/Annotate overlay out of cold-start
// eager JS while arming automatically on idle or on the first text selection.
import { Component, createElement as h, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createChunkLoader, createRetryableLazy, scheduleIdlePreload } from '../retryable-lazy.js'

const LazyOverlay = createRetryableLazy(
  createChunkLoader(
    () => import('../text-selection-overlay.js'),
    /\/text-selection-overlay(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  mod => mod.TextSelectionOverlay,
)

class OverlayErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    this.props.onError?.()
  }

  render() {
    if (this.state.failed) return null
    return this.props.children
  }
}

function isMacPlatform() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')
}

function isContextClick(event) {
  return Boolean(event && (event.button === 2 || (event.button === 0 && event.ctrlKey && isMacPlatform())))
}

function isContextMenuKey(event) {
  return Boolean(event && (event.key === 'ContextMenu' || event.key === 'F10' || event.key === 'Control'))
}

function readRawSelection() {
  return typeof window === 'undefined' ? '' : (window.getSelection?.()?.toString?.() ?? '')
}

export function createLazyTextSelectionOverlay(OverlayComponent = LazyOverlay) {
  return function TextSelectionOverlay(props) {
    const { containerRef } = props
    const [armed, setArmed] = useState(false)
    const skipMountCaptureRef = useRef(false)
    const contextSelectionRef = useRef(null)
    const draggingRef = useRef(false)
    const skipIdlePreloadRef = useRef(false)
    const armedAttemptRef = useRef(undefined)

    const onOverlayError = useCallback(() => {
      skipIdlePreloadRef.current = true
      skipMountCaptureRef.current = false
      contextSelectionRef.current = null
      draggingRef.current = false
      const failedAttempt = armedAttemptRef.current
      armedAttemptRef.current = undefined
      if (failedAttempt === undefined || OverlayComponent.attempt?.() === failedAttempt) {
        OverlayComponent.reset?.(failedAttempt)
      }
      setArmed(false)
    }, [])

    // Track contextmenu/right-click, Escape dismissal, and primary-button dragging
    // whenever the wrapper is unarmed (both initially and after an error-boundary disarm)
    // so mount capture never draws over the native menu or an in-progress drag selection.
    useEffect(() => {
      if (armed || typeof document === 'undefined' || typeof window === 'undefined') return undefined
      const onContextMenu = () => {
        skipMountCaptureRef.current = true
        contextSelectionRef.current = readRawSelection()
        draggingRef.current = false
      }
      const onMouseDown = (event) => {
        if (isContextClick(event)) {
          skipMountCaptureRef.current = true
          contextSelectionRef.current = readRawSelection()
          draggingRef.current = false
        } else {
          skipMountCaptureRef.current = false
          contextSelectionRef.current = null
          if (event?.button === 0) draggingRef.current = true
        }
      }
      const onMouseUp = () => {
        draggingRef.current = false
      }
      const onBlur = () => {
        draggingRef.current = false
      }
      const onKeyDown = (event) => {
        if (event?.key === 'Escape' && skipMountCaptureRef.current) {
          skipMountCaptureRef.current = false
          contextSelectionRef.current = null
        }
      }
      document.addEventListener('contextmenu', onContextMenu)
      document.addEventListener('mousedown', onMouseDown)
      document.addEventListener('mouseup', onMouseUp)
      document.addEventListener('keydown', onKeyDown)
      window.addEventListener('blur', onBlur)
      return () => {
        document.removeEventListener('contextmenu', onContextMenu)
        document.removeEventListener('mousedown', onMouseDown)
        document.removeEventListener('mouseup', onMouseUp)
        document.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('blur', onBlur)
      }
    }, [armed])

    useEffect(() => {
      if (armed || typeof document === 'undefined' || typeof window === 'undefined') return undefined
      let active = true
      let loading = false
      const arm = () => {
        if (!active || loading) return
        if (OverlayComponent.isLoaded?.()) {
          armedAttemptRef.current = OverlayComponent.attempt?.()
          active = false
          setArmed(true)
          return
        }
        const startAttempt = OverlayComponent.attempt?.()
        const resetFailedAttempt = () => {
          if (startAttempt !== undefined && OverlayComponent.attempt?.() !== startAttempt) return
          OverlayComponent.reset?.(startAttempt)
        }
        loading = true
        void Promise.resolve(OverlayComponent.preload?.()).then((loaded) => {
          loading = false
          if (!loaded) {
            resetFailedAttempt()
            return
          }
          if (!active) return
          armedAttemptRef.current = OverlayComponent.attempt?.() ?? startAttempt
          active = false
          setArmed(true)
        }, () => {
          loading = false
          resetFailedAttempt()
        })
      }
      const onSelectEvent = (event) => {
        if (event?.type === 'mouseup' && isContextClick(event)) {
          skipMountCaptureRef.current = true
          contextSelectionRef.current = readRawSelection()
          return
        }
        if (event?.type === 'keyup' && event.key === 'Escape') {
          skipMountCaptureRef.current = false
          contextSelectionRef.current = null
          return
        }
        if (event?.type === 'keyup' && (isContextMenuKey(event) || (event.key === 'Shift' && skipMountCaptureRef.current))) {
          return
        }
        const raw = readRawSelection()
        if (skipMountCaptureRef.current && raw === contextSelectionRef.current) return
        const sel = window.getSelection?.()
        if (!sel || sel.isCollapsed || raw.trim() === '') return
        const container = containerRef?.current
        if (!container) return
        if (!sel.anchorNode || !sel.focusNode || !container.contains(sel.anchorNode) || !container.contains(sel.focusNode)) return
        skipMountCaptureRef.current = false
        contextSelectionRef.current = null
        arm()
      }
      const cancelIdle = skipIdlePreloadRef.current
        ? null
        : scheduleIdlePreload(() => {
            arm()
          }, 1500)
      document.addEventListener('mouseup', onSelectEvent)
      document.addEventListener('keyup', onSelectEvent)
      return () => {
        active = false
        cancelIdle?.()
        document.removeEventListener('mouseup', onSelectEvent)
        document.removeEventListener('keyup', onSelectEvent)
      }
    }, [armed, containerRef])

    if (!armed) return null
    return h(OverlayErrorBoundary, { onError: onOverlayError },
      h(Suspense, { fallback: null },
        h(OverlayComponent, { ...props, skipMountCaptureRef, initialDraggingRef: draggingRef })))
  }
}

export const TextSelectionOverlay = createLazyTextSelectionOverlay(LazyOverlay)
