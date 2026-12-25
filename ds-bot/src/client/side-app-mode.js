// The Side App's layout: one panel, five placements. The team's default lives in the
// host's preferences and a Bot or group chat may override it; the drawn placement
// belongs to this window. The values and the resolution order are the host's own
// contract (shared/side-app-layout.js); everything here is pure apart from the two
// geometry keys.
import { SIDE_APP_LAYOUTS, resolveSideAppLayout, validSideAppLayout } from '../shared/side-app-layout.js'
import { STORAGE } from './storage.js'

export const SIDE_APP_MODES = SIDE_APP_LAYOUTS
export const DEFAULT_SIDE_APP_MODE = 'sidebar'
// What this window can draw today. A separate window falls back to the sidebar until
// its own window exists.
export const IN_WINDOW_MODES = ['sidebar', 'drawer', 'workbench', 'fullscreen']
// Below this width every placement but the sidebar covers the conversation.
export const PHONE_WIDTH = 768
// The conversation's width in the workbench, and the room the panel gets beside it.
export const WORKBENCH_CHAT = { min: 420, initial: 440, max: 640 }

/** A stored value, or null when it names no mode. */
export const modeValue = value => validSideAppLayout(value) ?? null

/** The mode a stored value stands for: the sidebar for anything unknown. */
export const modeOf = value => resolveSideAppLayout(value, undefined)

export const drawnMode = mode => (IN_WINDOW_MODES.includes(mode) ? mode : 'sidebar')

/**
 * The layout a subject's panel takes: its own override, else the team's default, else
 * the sidebar. `subject` is a Bot or group chat from the roster, or null.
 */
export function sideAppModeOf(prefs, subject) {
  return resolveSideAppLayout(subject?.sideAppLayout, prefs?.sideAppLayout)
}

const clamp = (value, low, high) => Math.round(Math.max(low, Math.min(value, high)))

// The two sizes the user drags: the drawer's width and the workbench conversation's.
export function readGeometry(key, fallback, [low, high], storage = globalThis.localStorage) {
  try {
    const value = Number(storage.getItem(key))
    return Number.isFinite(value) && value > 0 ? clamp(value, low, high) : fallback
  } catch { return fallback }
}

export function writeGeometry(key, value, storage = globalThis.localStorage) {
  try { storage.setItem(key, String(Math.round(value))) } catch { /* storage unavailable */ }
}

export const DRAWER_WIDTH_KEY = STORAGE.drawerWidth
export const WORKBENCH_CHAT_KEY = STORAGE.workbenchChat
