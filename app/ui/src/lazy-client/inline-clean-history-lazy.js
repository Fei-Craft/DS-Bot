// Desktop-only stub for `inline-clean-history.js`: the desktop app renders earlier
// conversation parts directly inside `Transcript` / `SessionTranscript` (and sets
// `data-dsb-desktop`, where `InlineCleanHistory` always returns null), so keep the
// stock-DSH MutationObserver/portal helper out of the desktop cold-start bundle.
import { useEffect } from 'react'

export function InlineCleanHistory({ onMountedChange }) {
  useEffect(() => {
    onMountedChange?.(false)
  }, [onMountedChange])
  return null
}
