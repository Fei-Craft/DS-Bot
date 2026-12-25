// Whether the panel currently stands in its own window. The team window's coordinator
// writes it and the team window's overlays read it, so it lives apart from both: the
// coordinator is loaded on demand and must not be pulled in to learn the answer.
import { useSyncExternalStore } from 'react'

const listeners = new Set()
let open = false

/** Whether the panel currently stands in its own window. */
export const sideAppWindowOpen = () => open

/** What the coordinator calls when that window opens, closes or goes away. */
export function setSideAppWindowOpen(value) {
  if (open === value) return
  open = value
  for (const listener of [...listeners]) listener()
}

/** Subscribes without React (frame sync in team.js also follows the window's state). */
export function subscribeSideAppWindow(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Re-renders the caller when the panel moves into its own window or back. */
export function useSideAppWindow() {
  return useSyncExternalStore(subscribeSideAppWindow, sideAppWindowOpen, () => false)
}
