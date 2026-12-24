// Critically-damped in-flow disclosure container (`Collapse`).
// Kept independent from heavy menu/portal code in `ui/popover.js` so cold-start
// transcript rows (`DeepViewRow`, `EventGroup`) stay out of the menu bundle.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SPRING_SLIDE, reducedMotion, useLinger } from '../motion.js'

// Content that grows from nothing and shrinks back to nothing in the flow on
// SPRING_SLIDE (zero overshoot), fading gently without layout bounce.
// Closing lingers stay aria-hidden + inert so Tab/screen readers never reach stale controls,
// and settled open panels release overflow clipping for shadows and sticky descendants.
export function Collapse({ open, className = '', innerClassName = '', children }) {
  const [shown] = useLinger(open, SPRING_SLIDE.duration)
  const [expanded, setExpanded] = useState(open)
  const [settled, setSettled] = useState(open)
  const box = useRef(null)
  const last = useRef(children)
  if (open) last.current = children
  useLayoutEffect(() => {
    if (open) void box.current?.offsetHeight
    setExpanded(open)
    if (!open) setSettled(false)
  }, [open])
  useEffect(() => {
    if (!open) return undefined
    const ms = reducedMotion() ? 0 : SPRING_SLIDE.duration
    if (ms === 0) { setSettled(true); return undefined }
    const timer = setTimeout(() => setSettled(true), ms)
    return () => clearTimeout(timer)
  }, [open])
  if (!shown) return null
  const closing = !open
  return h('div', {
    ref: (node) => {
      box.current = node
      if (node && 'inert' in node) node.inert = closing
    },
    className: className ? `bt-collapse ${className}` : 'bt-collapse',
    'data-open': expanded || undefined,
    'data-settled': settled && open ? '' : undefined,
    'aria-hidden': closing || undefined,
  }, h('div', {
    className: innerClassName ? `bt-collapse-in ${innerClassName}` : 'bt-collapse-in',
  }, open ? children : last.current))
}
