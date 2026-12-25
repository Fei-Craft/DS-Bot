import * as ReactNative from 'react-native'
import { LAN_MDNS_SERVICE_TYPE, isPrivateLanIpv4, isValidLanPort, privateLanBlockMinPrefix, type LanSubnet } from '../../../link/src/index.ts'

export interface DiscoveredLanService {
  host: string
  port: number
  v?: string
  tag?: string
}

interface NativeLanDiscovery {
  getLocalLanSubnets(): Promise<Array<{ ip?: unknown; prefixLength?: unknown }>>
  discoverLanServices(serviceType: string, timeoutMs: number): Promise<Array<{ host?: unknown; port?: unknown; v?: unknown; tag?: unknown }>>
}

function nativeMod(): NativeLanDiscovery | null {
  if (ReactNative.Platform?.OS !== 'android') return null
  const modules = (ReactNative as { NativeModules?: Record<string, unknown> }).NativeModules
  const candidate = modules?.DsBotLanDiscovery as NativeLanDiscovery | undefined
  if (!candidate || typeof candidate.getLocalLanSubnets !== 'function' || typeof candidate.discoverLanServices !== 'function') {
    return null
  }
  return candidate
}

export async function getLocalLanSubnets(): Promise<LanSubnet[]> {
  const m = nativeMod()
  if (m === null) return []
  try {
    const raw = await m.getLocalLanSubnets()
    if (!Array.isArray(raw)) return []
    const out: LanSubnet[] = []
    for (const item of raw) {
      if (!item || typeof item.ip !== 'string') continue
      const minPrefix = privateLanBlockMinPrefix(item.ip)
      if (minPrefix === null) continue
      if (typeof item.prefixLength !== 'number' || !Number.isInteger(item.prefixLength)) continue
      if (item.prefixLength < minPrefix || item.prefixLength > 30) continue
      out.push({ ip: item.ip, prefixLength: item.prefixLength })
    }
    return out
  } catch {
    return []
  }
}

export async function discoverLanServices(timeoutMs = 550): Promise<DiscoveredLanService[]> {
  const m = nativeMod()
  if (m === null) return []
  try {
    const raw = await m.discoverLanServices(`${LAN_MDNS_SERVICE_TYPE}.`, Math.max(100, Math.min(3_000, Math.floor(timeoutMs))))
    if (!Array.isArray(raw)) return []
    const out: DiscoveredLanService[] = []
    for (const item of raw) {
      if (!item || typeof item.host !== 'string' || !isPrivateLanIpv4(item.host)) continue
      if (!isValidLanPort(item.port)) continue
      const entry: DiscoveredLanService = { host: item.host, port: item.port }
      if (typeof item.v === 'string' && item.v.length > 0 && item.v.length <= 16) entry.v = item.v
      if (typeof item.tag === 'string' && item.tag.length > 0 && item.tag.length <= 32) entry.tag = item.tag.toLowerCase()
      out.push(entry)
    }
    return out
  } catch {
    return []
  }
}
