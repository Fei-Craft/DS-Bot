// Desktop always renders earlier history directly inside ChatTranscript (`data-dsb-desktop`),
// so stock-DSH `InlineCleanHistory` is a no-op in the Electron app bundle.
import { useEffect } from 'react'

export function InlineCleanHistory({ onMountedChange }) {
  useEffect(() => { onMountedChange?.(false) }, [onMountedChange])
  return null
}
