// Desktop-only lazy wrapper for feedback.js (~13 KB): keeps FeedbackPage and ErrorToast
// out of the cold-start eager bundle until a toast actually appears (or Settings → Feedback opens).
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/feedback.js'),
  /\/feedback(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyErrorToast = createRetryableLazy(loadMod, m => m.ErrorToast)

export function ErrorToast(props) {
  const everActiveRef = useRef(false)
  const hasToast = props.useUi?.(state => Boolean(state?.toast)) === true
  if (hasToast) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyErrorToast, props))
}
