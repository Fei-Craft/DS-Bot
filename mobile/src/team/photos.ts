import type { Bot, Room, TeamState } from '../connection.ts'

export const MAX_PHOTO_CACHE_ENTRIES = 128
export const MAX_PHOTO_CACHE_CHARS = 4 * 1024 * 1024

export interface PhotoCache {
  get(ref: string): string | undefined
  set(ref: string, image: string): void
  has(ref: string): boolean
  delete(ref: string): boolean
  clear(): void
  readonly size: number
  readonly chars: number
}

// Bounded LRU cache for avatar image strings, capped by both entry count and total
// character budget so long-lived sessions never grow unboundedly in JS heap.
export function createPhotoCache(
  maxEntries = MAX_PHOTO_CACHE_ENTRIES,
  maxChars = MAX_PHOTO_CACHE_CHARS,
): PhotoCache {
  const map = new Map<string, string>()
  let totalChars = 0

  return {
    get(ref: string): string | undefined {
      const value = map.get(ref)
      if (value === undefined) return undefined
      map.delete(ref)
      map.set(ref, value)
      return value
    },
    set(ref: string, image: string): void {
      if (maxEntries <= 0 || maxChars <= 0) return
      const existing = map.get(ref)
      if (existing !== undefined) {
        totalChars -= existing.length
        map.delete(ref)
      }
      map.set(ref, image)
      totalChars += image.length
      while (map.size > maxEntries || (totalChars > maxChars && map.size > 1)) {
        const oldestKey = map.keys().next().value
        if (oldestKey === undefined) break
        const oldestVal = map.get(oldestKey)
        map.delete(oldestKey)
        if (oldestVal !== undefined) totalChars -= oldestVal.length
      }
    },
    has(ref: string): boolean {
      return map.has(ref)
    },
    delete(ref: string): boolean {
      const existing = map.get(ref)
      if (existing === undefined) return false
      totalChars -= existing.length
      return map.delete(ref)
    },
    clear(): void {
      map.clear()
      totalChars = 0
    },
    get size(): number {
      return map.size
    },
    get chars(): number {
      return totalChars
    },
  }
}

// Keep the previous photo while its replacement loads; no ref means it was removed.
export function fillTeamPhotos(
  team: TeamState,
  prev: TeamState | null,
  cache: Pick<Map<string, string>, 'get'>,
  fetch: (id: string, ref: string, group: boolean) => void,
): TeamState {
  const fill = <T extends Bot | Room>(entries: T[], previous: T[], group: boolean): T[] => entries.map(entry => {
    const ref = entry.avatar?.imageRef
    if (ref === undefined) return entry
    const cached = cache.get(ref)
    if (cached !== undefined) return entry.avatar?.image === cached ? entry : { ...entry, avatar: { ...entry.avatar, image: cached } }
    fetch(entry.id, ref, group)
    const kept = previous.find(item => item.id === entry.id)?.avatar?.image
    return kept !== undefined && kept !== entry.avatar?.image ? { ...entry, avatar: { ...entry.avatar, image: kept } } : entry
  })
  const bots = fill(team.bots, prev?.bots ?? [], false)
  const rooms = team.rooms === undefined ? undefined : fill(team.rooms, prev?.rooms ?? [], true)
  return bots.every((bot, index) => bot === team.bots[index]) && (rooms === undefined || rooms.every((room, index) => room === team.rooms?.[index])) ? team : { ...team, bots, rooms }
}
