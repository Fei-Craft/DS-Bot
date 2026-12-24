// Critically-damped in-flow disclosure container (`Collapse`).
// Kept independent from heavy menu/portal code in `ui/popover.js` so cold-start
// transcript rows (`DeepViewRow`, `EventGroup`) stay out of the menu bundle.
import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { SPRING_SLIDE, useLinger } from '../motion.js'

// Content that grows from nothing and shrinks back to nothing in the flow on
// SPRING_SLIDE (zero overshoot), fading gently without layout bounce.
export function Collapse({ open, className = '', innerClassName = '', children }) {
  const [shown] = useLinger(open, SPRING_SLIDE.duration)
  const [expanded, setExpanded] = useState(open)
  const box = useRef(null)
  const last = useRef(children)
  if (open) last.current = children
  useLayoutEffect(() => {
    if (open) void box.current?.offsetHeight
    setExpanded(open)
  }, [open])
  if (!shown) return null
  return h('div', {
    ref: box,
    className: className ? `bt-collapse ${className}` : 'bt-collapse',
    'data-open': expanded || undefined,
  }, h('div', {
    className: innerClassName ? `bt-collapse-in ${innerClassName}` : 'bt-collapse-in',
  }, open ? children : last.current))
}
