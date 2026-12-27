import { sanitizeLanCandidate, type LanCandidate } from '../../../link/src/index.ts'

export interface LanCacheStorage {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

interface StoredLanEntry {
  hostKey: string
  candidates: LanCandidate[]
  updatedAt: number
}

interface StoredLanOptIn {
  hostKey: string
  updatedAt: number
}

const KEY = 'dsbot.lan.candidates'
const OPT_IN_KEY = 'dsbot.lan.optin'
const MAX_HOSTS = 20
const MAX_CANDIDATES_PER_HOST = 8
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

let customStorage: LanCacheStorage | null = null
let defaultStoragePromise: Promise<LanCacheStorage | null> | null = null
let memoryCache: Record<string, StoredLanEntry> | null = null
let memoryOptInCache: Record<string, StoredLanOptIn> | null = null
let opQueue: Promise<unknown> = Promise.resolve()

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = opQueue.then(fn, fn)
  opQueue = next.then(() => {}, () => {})
  return next
}

async function resolveStorage(): Promise<LanCacheStorage | null> {
  if (customStorage !== null) return customStorage
  if (defaultStoragePromise === null) {
    defaultStoragePromise = import('../storage')
      .then((mod) => {
        const opts = { keychainAccessible: mod.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
        return {
          getItemAsync: (key: string) => mod.getItemAsync(key, opts),
          setItemAsync: (key: string, value: string) => mod.setItemAsync(key, value, opts),
          deleteItemAsync: (key: string) => mod.deleteItemAsync(key, opts),
        } satisfies LanCacheStorage
      })
      .catch(() => null)
  }
  return defaultStoragePromise
}

export function setLanCacheStorageForTest(storage: LanCacheStorage | null): void {
  customStorage = storage
  defaultStoragePromise = null
  memoryCache = null
  memoryOptInCache = null
  opQueue = Promise.resolve()
}

async function readAll(): Promise<Record<string, StoredLanEntry>> {
  if (memoryCache !== null) return memoryCache
  const storage = await resolveStorage()
  if (storage === null) {
    memoryCache = {}
    return memoryCache
  }
  try {
    const raw = await storage.getItemAsync(KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        memoryCache = parsed as Record<string, StoredLanEntry>
        return memoryCache
      }
    }
  } catch { /* ignore corrupted cache */ }
  memoryCache = {}
  return memoryCache
}

async function writeAll(map: Record<string, StoredLanEntry>): Promise<void> {
  const entries = Object.entries(map)
  if (entries.length > MAX_HOSTS) {
    entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
    map = Object.fromEntries(entries.slice(0, MAX_HOSTS))
  }
  memoryCache = map
  const storage = await resolveStorage()
  if (storage !== null) {
    await storage.setItemAsync(KEY, JSON.stringify(map)).catch(() => {})
  }
}

export async function loadLanCandidates(hostDeviceId: string, hostKey: string, now = Date.now()): Promise<LanCandidate[]> {
  if (!hostDeviceId || !hostKey) return []
  return enqueue(async () => {
    const all = await readAll()
    const entry = all[hostDeviceId]
    if (!entry || typeof entry !== 'object') return []
    if (entry.hostKey !== hostKey || typeof entry.updatedAt !== 'number' || now - entry.updatedAt > CACHE_TTL_MS) {
      const next = { ...all }
      delete next[hostDeviceId]
      await writeAll(next)
      return []
    }
    if (!Array.isArray(entry.candidates)) return []
    const valid: LanCandidate[] = []
    const seen = new Set<string>()
    for (const raw of entry.candidates) {
      const clean = sanitizeLanCandidate(raw)
      if (clean === null) continue
      const key = `${clean.host}:${clean.port}`
      if (seen.has(key)) continue
      seen.add(key)
      valid.push(clean)
      if (valid.length >= MAX_CANDIDATES_PER_HOST) break
    }
    return valid
  })
}

export async function saveLanCandidates(
  hostDeviceId: string,
  hostKey: string,
  candidates: readonly unknown[],
  now = Date.now(),
): Promise<void> {
  if (!hostDeviceId || !hostKey) return
  return enqueue(async () => {
    const valid: LanCandidate[] = []
    const seen = new Set<string>()
    for (const raw of candidates) {
      const clean = sanitizeLanCandidate(raw)
      if (clean === null) continue
      const key = `${clean.host}:${clean.port}`
      if (seen.has(key)) continue
      seen.add(key)
      valid.push(clean)
      if (valid.length >= MAX_CANDIDATES_PER_HOST) break
    }
    const all = await readAll()
    if (valid.length === 0) {
      if (!Object.hasOwn(all, hostDeviceId)) return
      const next = { ...all }
      delete next[hostDeviceId]
      await writeAll(next)
      return
    }
    await writeAll({
      ...all,
      [hostDeviceId]: {
        hostKey,
        candidates: valid,
        updatedAt: now,
      },
    })
  })
}

export async function clearLanCandidates(hostDeviceId: string): Promise<void> {
  if (!hostDeviceId) return
  return enqueue(async () => {
    const all = await readAll()
    if (!Object.hasOwn(all, hostDeviceId)) return
    const next = { ...all }
    delete next[hostDeviceId]
    await writeAll(next)
  })
}

export async function clearAllLanCandidates(): Promise<void> {
  return enqueue(async () => {
    memoryCache = {}
    memoryOptInCache = {}
    const storage = await resolveStorage()
    if (storage !== null) {
      await storage.deleteItemAsync(KEY).catch(() => {})
      await storage.deleteItemAsync(OPT_IN_KEY).catch(() => {})
    }
  })
}

async function readOptIns(): Promise<Record<string, StoredLanOptIn>> {
  if (memoryOptInCache !== null) return memoryOptInCache
  const storage = await resolveStorage()
  if (storage !== null) {
    try {
      const raw = await storage.getItemAsync(OPT_IN_KEY)
      if (raw !== null) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          memoryOptInCache = parsed as Record<string, StoredLanOptIn>
          return memoryOptInCache
        }
      }
    } catch { /* ignore corrupted opt-in record */ }
  }
  memoryOptInCache = {}
  return memoryOptInCache
}

async function writeOptIns(map: Record<string, StoredLanOptIn>): Promise<void> {
  const entries = Object.entries(map)
  if (entries.length > MAX_HOSTS) {
    entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
    map = Object.fromEntries(entries.slice(0, MAX_HOSTS))
  }
  memoryOptInCache = map
  const storage = await resolveStorage()
  if (storage !== null) {
    await storage.setItemAsync(OPT_IN_KEY, JSON.stringify(map)).catch(() => {})
  }
}

/**
 * Records whether a specific host (pinned by hostKey) has opted into Trusted LAN Direct.
 * Only hosts that advertised LAN Direct are eligible for default Android LAN-first probing.
 */
export async function setLanDirectOptIn(hostDeviceId: string, hostKey: string, enabled: boolean, now = Date.now()): Promise<void> {
  if (!hostDeviceId || !hostKey) return
  return enqueue(async () => {
    const all = await readOptIns()
    if (!enabled) {
      if (!Object.hasOwn(all, hostDeviceId)) return
      const next = { ...all }
      delete next[hostDeviceId]
      await writeOptIns(next)
      return
    }
    await writeOptIns({ ...all, [hostDeviceId]: { hostKey, updatedAt: now } })
  })
}

export async function clearLanDirectOptIn(hostDeviceId: string): Promise<void> {
  if (!hostDeviceId) return
  return enqueue(async () => {
    const all = await readOptIns()
    if (!Object.hasOwn(all, hostDeviceId)) return
    const next = { ...all }
    delete next[hostDeviceId]
    await writeOptIns(next)
  })
}

export async function hasLanDirectOptIn(hostDeviceId: string, hostKey: string, now = Date.now()): Promise<boolean> {
  if (!hostDeviceId || !hostKey) return false
  return enqueue(async () => {
    const all = await readOptIns()
    const entry = all[hostDeviceId]
    if (!entry || typeof entry !== 'object') return false
    if (entry.hostKey !== hostKey) {
      const next = { ...all }
      delete next[hostDeviceId]
      await writeOptIns(next)
      return false
    }
    return typeof entry.updatedAt === 'number' && now - entry.updatedAt <= CACHE_TTL_MS
  })
}
