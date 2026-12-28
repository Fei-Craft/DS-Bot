const owners = new Map()

// Ref-counted inert locks shared across SettingsTour and foreground modals
// (ShortcutsDialog, PresetConfigModal, etc.) so overlapping mount/unmount and
// MutationObserver timing never clobbers another modal's background isolation.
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

// The stock history modal puts the rest of the document behind its dialog.
export function messagePopupRoot(anchor) {
  const history = anchor.closest('[data-bt-history]')
  return history?.querySelector('[data-bt-history-popups]') ?? anchor.ownerDocument.body
}

export function registerPopupOwner(owner, popup) {
  owners.set(popup, owner)
  return () => { owners.delete(popup) }
}

export function ownedPopups(roots) {
  const allowed = [...roots]
  for (let index = 0; index < allowed.length; index += 1) {
    for (const [popup, owner] of owners) {
      const element = popup.current
      if (element?.isConnected && !element.hasAttribute('data-leaving') && allowed[index].contains(owner.current) && !allowed.some(root => root.contains(element))) allowed.push(element)
    }
  }
  return allowed.slice(roots.length)
}
