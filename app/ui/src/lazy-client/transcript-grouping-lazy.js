// Keep group message rendering and transcript disclosures out of the eager desktop bundle.
import { useEffect, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'
import { createCompactLazy } from './compact-lazy.js'

const loadGrouping = () => import('../../../../ds-bot/src/client/transcript-grouping.js')
const GROUPING_RE = /\/transcript-grouping(?:-[^/?#]+)?\.js(?:$|[?#])/i

export const GroupMessage = createCompactLazy({
  name: 'group-message',
  load: () => import('../../../../ds-bot/src/client/group-message.js'),
  chunkPattern: 'group-message',
  pick: m => m.GroupMessage,
})

const loadProgress = createChunkLoader(() => import('../../../../ds-bot/src/client/progress-folding.js'), 'progress-folding')
let progressFolding
export function useProgressFolding(enabled) {
  const [mod, setMod] = useState(() => progressFolding)
  useEffect(() => {
    if (!enabled || mod) return
    let live = true
    loadProgress().catch(() => loadProgress(1)).then(value => {
      progressFolding = value
      if (live) setMod(value)
    }, () => {})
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
