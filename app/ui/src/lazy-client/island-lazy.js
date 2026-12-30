// Desktop-only lazy wrapper for ds-bot/src/client/ui/island.js: keeps the tiny
// `IslandNotice` stretch span synchronous for `HeaderPill` while deferring
// `DynamicIsland` and `IslandPod` into an on-demand chunk.
import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { createCompactLazy } from './compact-lazy.js'

const ISLAND_RE = /\/island(?:-[^/?#]+)?\.js(?:$|[?#])/i
const loadIsland = () => import('../../../../ds-bot/src/client/ui/island.js')

export function IslandNotice({ shown, icon = null, label, className = '' }) {
  const inner = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (shown) setWidth(inner.current?.scrollWidth ?? 0)
  }, [label, shown])
  return h('span', {
    className: className ? `bt-pill-mem ${className}` : 'bt-pill-mem',
    'aria-hidden': true,
    style: { '--bt-mem-w': `${width}px` },
  },
  h('span', { className: 'bt-pill-mem-in', ref: inner },
    icon ? h('span', { className: 'bt-pill-mem-ico' }, icon) : null,
    label))
}

export const DynamicIsland = createCompactLazy({
  name: 'island',
  load: loadIsland,
  chunkPattern: ISLAND_RE,
  pick: m => m.DynamicIsland,
})

export const IslandPod = createCompactLazy({
  name: 'island',
  load: loadIsland,
  chunkPattern: ISLAND_RE,
  pick: m => m.IslandPod,
})
