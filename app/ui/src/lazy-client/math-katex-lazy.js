// Desktop-only lazy wrapper for math-katex.js: only loads KaTeX helpers when a rendered
// message actually contains math. Style loader registration is deferred until the chunk loads
// so standalone transcript bundles never pull `katex.min.css` into their module graph.
import { createElement as h, memo, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

let pendingStyleLoader = null
let loadedMod = null

const loadMod = createChunkLoader(
  ({ importBusted }) => Promise.resolve(importBusted() ?? import('../math-katex.js')).then((mod) => {
    loadedMod = mod
    if (pendingStyleLoader !== null) mod.registerMathStyleLoader(pendingStyleLoader)
    return mod
  }),
  'math-katex',
)
const LazyMathExpression = createRetryableLazy(loadMod, m => m.MathExpression)

export const MathExpression = memo(function MathExpression(props) {
  const { tex, display = false } = props
  const fallback = display
    ? h('pre', { className: 'dsb-math-block dsb-math-fallback', 'data-math-display': '', 'data-tex': tex }, h('code', null, tex))
    : h('code', { className: 'dsb-math-inline dsb-math-fallback', 'data-math-inline': '', 'data-tex': tex }, tex)
  return h(Suspense, { fallback }, h(LazyMathExpression, props))
})

export function registerMathStyleLoader(fn) {
  pendingStyleLoader = typeof fn === 'function' ? fn : null
  loadedMod?.registerMathStyleLoader(pendingStyleLoader)
}
export const isKatexLoaded = () => loadedMod?.isKatexLoaded?.() ?? false
export const ensureKatex = () => loadMod(0).then(m => m.ensureKatex())
export const renderKatexSync = (tex, display = false) => loadedMod?.renderKatexSync?.(tex, display) ?? null
