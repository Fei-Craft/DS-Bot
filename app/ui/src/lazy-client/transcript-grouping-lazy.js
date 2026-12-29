// Keep group message rendering and transcript disclosures out of the eager desktop bundle.
import { createElement as h, useEffect, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'
import { createCompactLazy } from './compact-lazy.js'

const loadGrouping = () => import('../../../../ds-bot/src/client/transcript-grouping.js')
const GROUPING_RE = /\/transcript-grouping(?:-[^/?#]+)?\.js(?:$|[?#])/i

const GroupMessageView = createCompactLazy({
  name: 'group-message',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.GroupMessageView,
})
export const createGroupMessage = (Bubbles, PresentedFiles) => function GroupMessage(props) {
  return h(progressFolding?.GroupMessageView ?? GroupMessageView, { ...props, Bubbles, PresentedFiles })
}

const loadProgress = createChunkLoader(loadGrouping, GROUPING_RE)
let progressFolding
export function useProgressFolding(enabled) {
  const [mod, setMod] = useState(() => progressFolding)
  useEffect(() => {
    if (!enabled || mod) return
    let live = true
    loadProgress().catch(() => loadProgress(1)).then(value => {
      progressFolding = value
      if (live) setMod(value)
    }, () => { if (live) setMod(null) })
    return () => { live = false }
  }, [enabled, mod])
  return mod
}

export const EventGroup = createCompactLazy({
  name: 'event-group',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.EventGroup,
})

export const RelayEvent = createCompactLazy({
  name: 'relay-event',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.RelayEvent,
})

export const MemoryEvent = createCompactLazy({
  name: 'memory-event',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.MemoryEvent,
})

export const GroupReplies = createCompactLazy({
  name: 'group-replies',
  load: loadGrouping,
  chunkPattern: GROUPING_RE,
  pick: m => m.GroupReplies,
})
