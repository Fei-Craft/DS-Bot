// Desktop-only lazy wrapper for text-annotation.js: keeps pure quote formatting helpers
// synchronous while loading TextSelectionAction only when the user selects message text.
import { createElement as h, Fragment, Suspense, useEffect, useLayoutEffect, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { annotatedMessage, composeQuotedMessage, quoteMarkdown, quotePreviewText } from '../../../../ds-bot/src/client/text-annotation-model.js'

let loadFailed = false
const baseLoadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/text-annotation.js'),
  'text-annotation',
)
const loadMod = (attempt = 0) => Promise.resolve()
  .then(() => baseLoadMod(attempt))
  .then(
    (mod) => { loadFailed = false; return mod },
    (err) => { loadFailed = true; throw err },
  )
const LazyTextSelectionAction = createRetryableLazy(loadMod, m => m.TextSelectionAction)

function ReadyProbe({ onReady }) {
  useLayoutEffect(() => { onReady?.() }, [onReady])
  return null
}

export function TextSelectionAction(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (loadFailed) {
      loadFailed = false
      LazyTextSelectionAction.reset()
    }
  }, [])
  if (loadFailed && !attemptedRef.current) {
    loadFailed = false
    LazyTextSelectionAction.reset()
  }
  attemptedRef.current = true
  const { onReady, ...rest } = props
  return h(
    Suspense,
    { fallback: null },
    h(Fragment, null, h(LazyTextSelectionAction, rest), onReady ? h(ReadyProbe, { onReady }) : null),
  )
}
TextSelectionAction.reset = () => {
  loadFailed = false
  LazyTextSelectionAction.reset()
}
