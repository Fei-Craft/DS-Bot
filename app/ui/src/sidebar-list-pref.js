const STORAGE_KEY = 'ds-bot.sidebar-list.v1'

function normalize(value) {
  return {
    mode: value?.mode === 'type' ? 'type' : 'original',
    folds: { direct: value?.folds?.direct === true, room: value?.folds?.room === true },
  }
}

export function readSidebarListPref(storage) {
  try {
    return normalize(JSON.parse((storage ?? globalThis.localStorage)?.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return normalize(null)
  }
}

export function writeSidebarListPref(value, storage) {
  try {
    const local = storage ?? globalThis.localStorage
    local?.setItem(STORAGE_KEY, JSON.stringify(normalize(value)))
  } catch { /* The preference still works for this window if storage is unavailable. */ }
}
