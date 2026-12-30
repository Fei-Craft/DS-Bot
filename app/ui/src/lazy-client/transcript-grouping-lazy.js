// Keep group message rendering and transcript disclosures out of the eager desktop bundle.
import { createElement as h, useEffect, useState } from 'react'
import { createChunkLoader } from '../retryable-lazy.js'
import { createCompactLazy } from './compact-lazy.js'

// All lazy wrappers must share one module (and its disclosure state), including
// when a retry imports a cache-busted URL.
let groupingLoad
function loadGrouping({ bustedUrl, importBusted }) {
  groupingLoad ??= (bustedUrl ? importBusted() : import('../../../../ds-bot/src/client/transcript-grouping.js'))
    .catch(error => {
      groupingLoad = undefined
      throw error
    })
  return groupingLoad
}
const GROUPING_RE = /\/transcript-grouping(?:-[^/?#]+)?\.js(?:$|[?#])/i

const lazyGrouping = (name, pick, load = loadGrouping) => createCompactLazy({ name, load, chunkPattern: GROUPING_RE, pick })
const GroupMessageView = lazyGrouping('group-message', m => m.GroupMessageView)
export function createGroupMessage(Bubbles, PresentedFiles) {
  function GroupMessage(props) {
    return h(GroupMessageView, { ...props, Bubbles, PresentedFiles })
  }
  // Earlier pages must measure the folded disclosure, not a frame of individual posts.
  GroupMessage.preload = () => prepareProgress().catch(() => null)
  return GroupMessage
}

const loadProgress = createChunkLoader(loadGrouping, GROUPING_RE)
let progressFolding
async function prepareProgress() {
  const value = await loadProgress().catch(() => loadProgress(1))
  // A concurrent mount must wait until both views can render synchronously
  // on the first scroll restore pass.
  const views = await Promise.all([GroupMessageView.preload(), EventGroup.preload()])
  if (views.includes(null)) return null
  progressFolding = value
  return value
}

export function useProgressFolding(enabled, sessionId) {
  const [result, setResult] = useState(() => ({ mod: progressFolding, sessionId }))
  // An earlier page can finish warming the shared chunk after ChatRows has mounted.
  let mod = progressFolding ?? result.mod
  // A failed load releases this transcript. Another session gets a fresh
  // attempt before its first scroll restore, even when the view stays mounted.
  if (mod === null && result.sessionId !== sessionId) {
    mod = progressFolding
    setResult({ mod, sessionId })
  }
  useEffect(() => {
    if (!enabled || mod !== undefined) return
    let live = true
    const finish = value => {
      if (live) setResult({ mod: value, sessionId })
    }
    prepareProgress().then(finish, () => finish(null))
    return () => { live = false }
  }, [enabled, mod, sessionId])
  return mod
}

export const EventGroup = lazyGrouping('event-group', m => m.EventGroup)
export const RelayEvent = lazyGrouping('relay-event', m => m.RelayEvent)
export const MemoryEvent = lazyGrouping('memory-event', m => m.MemoryEvent)
// Both views share the same chunk. Resolve the nested lazy view before the first reply mounts.
export const GroupReplies = lazyGrouping('group-replies', m => m.GroupReplies, async options => {
  const mod = await loadGrouping(options)
  await GroupMessageView.preload()
  return mod
})
