import { NativeEventEmitter, NativeModules, Platform } from 'react-native'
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

interface NativeNetworkModule {
  getNetworkSnapshot(): Promise<Partial<NetworkSnapshot> | null | undefined>
  addListener?(eventName: string): void
  removeListeners?(count: number): void
}

const EVENT_NETWORK_CHANGED = 'DsBotNetworkChanged'

function mod(): NativeNetworkModule | null {
  if (Platform.OS !== 'android') return null
  const modules = NativeModules as Record<string, unknown> | undefined
  const candidate = modules?.DsBotNetwork as NativeNetworkModule | undefined
  if (!candidate || typeof candidate.getNetworkSnapshot !== 'function') return null
  return candidate
}

export function normalizeNetworkSnapshot(raw: unknown): NetworkSnapshot {
  if (typeof raw !== 'object' || raw === null) return UNKNOWN_NETWORK_SNAPSHOT
  const obj = raw as Partial<NetworkSnapshot>
  const known = obj.known === true
  return {
    known,
    online: typeof obj.online === 'boolean' ? obj.online : true,
    hasWifi: obj.hasWifi === true,
    hasEthernet: obj.hasEthernet === true,
    hasCellular: obj.hasCellular === true,
    hasVpn: obj.hasVpn === true,
    ...(typeof obj.metered === 'boolean' ? { metered: obj.metered } : {}),
    generation: typeof obj.generation === 'number' && Number.isFinite(obj.generation) ? obj.generation : 0,
  }
}

export async function getNetworkSnapshot(): Promise<NetworkSnapshot> {
  const m = mod()
  if (m === null) return UNKNOWN_NETWORK_SNAPSHOT
  try {
    return normalizeNetworkSnapshot(await m.getNetworkSnapshot())
  } catch {
    return UNKNOWN_NETWORK_SNAPSHOT
  }
}

export function onNetworkChange(listener: (snapshot: NetworkSnapshot) => void): () => void {
  const m = mod()
  if (m === null || typeof NativeEventEmitter !== 'function') return () => {}
  const emitter = new NativeEventEmitter(m as never)
  const sub = emitter.addListener(EVENT_NETWORK_CHANGED, (raw: unknown) => {
    listener(normalizeNetworkSnapshot(raw))
  })
  return () => sub.remove()
}
