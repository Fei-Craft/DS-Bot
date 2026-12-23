// Device preference for a plain left click on a chat link in the standalone desktop app.
// Not a STORAGE key: that object is in the eager core chunk, and this preference has no legacy name.
export const CHAT_LINK_OPENING = 'ds-bot:chat-link-opening'

export function desktopChatLinkOpeningAvailable(roster, bridge = globalThis.dsBotApp) {
  return roster?.browser === true && typeof bridge?.setSidebarLinkContext === 'function'
}

export function readChatLinkOpening(storage) {
  try {
    return (storage ?? globalThis.localStorage)?.getItem?.(CHAT_LINK_OPENING) === 'system' ? 'system' : 'sidebar'
  } catch {
    return 'sidebar'
  }
}

const listeners = new Set()

/** Follow preference writes from another mounted settings page or window. */
export function subscribeChatLinkOpening(listener) {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  const onStorage = event => {
    if (event?.key === null || event?.key === undefined || event.key === CHAT_LINK_OPENING) listener()
  }
  const win = globalThis.window
  win?.addEventListener?.('storage', onStorage)
  return () => {
    listeners.delete(listener)
    win?.removeEventListener?.('storage', onStorage)
  }
}

export function writeChatLinkOpening(value, storage) {
  const next = value === 'system' ? 'system' : 'sidebar'
  try {
    (storage ?? globalThis.localStorage)?.setItem?.(CHAT_LINK_OPENING, next)
  } catch { /* storage unavailable */ }
  for (const listener of [...listeners]) {
    try { listener() } catch { /* listener failure must not block saving */ }
  }
  return next
}
