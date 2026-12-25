// Reliable clipboard helper shared by connector and subscription device-code sign-in flows.
// Prefers the Electron desktop native bridge (`dsBotApp.copyText`) so async post-network
// copies still succeed when document focus or user activation has expired, then falls back
// to navigator.clipboard and execCommand('copy').
import { lruSet } from './memo.js'

function fallbackCopyText(text) {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false
  const area = document.createElement('textarea')
  area.value = String(text ?? '')
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-9999px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  const previous = document.activeElement
  area.focus()
  area.select()
  let ok = false
  try { ok = document.execCommand('copy') === true } catch { ok = false }
  area.remove()
  if (previous && typeof previous.focus === 'function') previous.focus()
  return ok
}

export async function writeClipboardText(text) {
  const value = String(text ?? '')
  if (value === '') return false
  const nativeCopy = typeof window !== 'undefined' ? window.dsBotApp?.copyText : undefined
  if (typeof nativeCopy === 'function') {
    try {
      const result = await nativeCopy(value)
      if (result?.ok === true) return true
    } catch { /* fall through to browser clipboard */ }
  }
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch { /* fall through to execCommand */ }
  }
  return fallbackCopyText(value)
}

// Tracks confirmed clipboard writes by code so sign-in panels show "Copied to clipboard"
// only for writes that actually succeeded, whether started before or after mount.
const MAX_CODE_COPIES = 50
export const codeCopies = new Map()
const autoCopyInFlight = new Map()
const copyWatchers = new Set()

export const copyCode = (code) => {
  if (!code) return Promise.resolve(false)
  return writeClipboardText(code).then((ok) => {
    if (!ok) return false
    lruSet(codeCopies, code, (codeCopies.get(code) ?? 0) + 1, MAX_CODE_COPIES)
    for (const watcher of copyWatchers) watcher()
    return true
  })
}

export const autoCopyCode = (code) => {
  if (!code) return Promise.resolve(false)
  if ((codeCopies.get(code) ?? 0) > 0) return Promise.resolve(true)
  const existing = autoCopyInFlight.get(code)
  if (existing) return existing
  const pending = copyCode(code).finally(() => {
    if (autoCopyInFlight.get(code) === pending) autoCopyInFlight.delete(code)
  })
  autoCopyInFlight.set(code, pending)
  return pending
}

export const watchCopies = (watcher) => {
  copyWatchers.add(watcher)
  return () => copyWatchers.delete(watcher)
}
