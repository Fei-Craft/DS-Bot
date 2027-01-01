// Desktop-only lazy gate for cursor-menu.js (aliased from user-message.js via SCOPED_LAZY_ALIASES).
// Nothing renders or fetches before a menu opens; once active it stays mounted for exit linger.
import { lazy, createElement as h, Suspense, useRef } from 'react'

let modPromise = null
const loadCursorMenu = () => (modPromise ??= import('./cursor-menu.js'))

function createMenuGate(pick, isActive) {
  const C = lazy(() => loadCursorMenu().then(mod => ({ default: mod[pick] })))
  return function CursorMenuGate(props) {
    const everActiveRef = useRef(false)
    if (isActive(props)) everActiveRef.current = true
    if (!everActiveRef.current) return null
    return h(Suspense, { fallback: null }, h(C, props))
  }
}

export const CursorMenu = createMenuGate('CursorMenu', props => Boolean(props?.menu))
export const DeliverableContextMenu = createMenuGate('DeliverableContextMenu', props => Boolean(props?.menu))
