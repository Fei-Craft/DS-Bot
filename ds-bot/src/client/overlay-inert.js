// Ref-counted inert locks shared across SettingsTour, useInert, and foreground modals
// (ShortcutsDialog, PresetConfigModal, etc.) so overlapping mount/unmount and
// MutationObserver timing never clobbers another modal's background isolation.
// Kept separate from overlay-hooks.js so overlay-focus-trap.js can load on demand without cycles.
import { useEffect, useLayoutEffect } from 'react'

export const useSafeLayoutEffect = (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof useLayoutEffect === 'function')
  ? useLayoutEffect
  : useEffect

const inertLocks = new WeakMap()

export function acquireInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (existing) {
    existing.count += 1
    element.inert = true
    return
  }
  inertLocks.set(element, { count: 1, initial: Boolean(element.inert) })
  element.inert = true
}

export function releaseInert(element) {
  if (!element || typeof element !== 'object') return
  const existing = inertLocks.get(element)
  if (!existing) return
  existing.count -= 1
  if (existing.count <= 0) {
    inertLocks.delete(element)
    element.inert = existing.initial
  }
}
