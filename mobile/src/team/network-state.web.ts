import type { NetworkSnapshot } from '../../../link/src/index.ts'

export const UNKNOWN_NETWORK_SNAPSHOT: NetworkSnapshot = Object.freeze({
  known: false,
  online: true,
  hasWifi: false,
  hasEthernet: false,
  hasCellular: false,
  hasVpn: false,
  generation: 0,
})

let generation = 0

function readWebOnline(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
    return navigator.onLine
  }
  return true
}

export function normalizeNetworkSnapshot(raw: unknown): NetworkSnapshot {
  if (typeof raw !== 'object' || raw === null) return UNKNOWN_NETWORK_SNAPSHOT
  const obj = raw as Partial<NetworkSnapshot>
  return {
    known: false,
    online: typeof obj.online === 'boolean' ? obj.online : readWebOnline(),
    hasWifi: false,
    hasEthernet: false,
    hasCellular: false,
    hasVpn: false,
    generation: typeof obj.generation === 'number' && Number.isFinite(obj.generation) ? obj.generation : generation,
  }
}

export async function getNetworkSnapshot(): Promise<NetworkSnapshot> {
  return {
    ...UNKNOWN_NETWORK_SNAPSHOT,
    online: readWebOnline(),
    generation,
  }
}

export function onNetworkChange(listener: (snapshot: NetworkSnapshot) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const emit = (online: boolean) => {
    generation += 1
    listener({
      ...UNKNOWN_NETWORK_SNAPSHOT,
      online,
      generation,
    })
  }
  const onOnline = () => emit(true)
  const onOffline = () => emit(false)
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  return () => {
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
  }
}
