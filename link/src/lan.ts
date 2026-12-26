import { sha256 } from '@noble/hashes/sha256'
import { LINK_PATH } from './frames.ts'
import { fromBase64Url } from './keys.ts'

export const LAN_MDNS_SERVICE_TYPE = '_dsbot-link._tcp'
export const LAN_MDNS_SERVICE_DOMAIN = `${LAN_MDNS_SERVICE_TYPE}.local`
export const DEFAULT_LAN_DIRECT_PORT = 8791

export interface LanSubnet {
  ip: string
  prefixLength: number
  cidr?: string
}

export interface LanCandidate {
  host: string
  port: number
  cidr?: string
}

const LAN_TAG_DOMAIN = new TextEncoder().encode('dsbot-lan-v1:')

/**
 * Computes an opaque 16-hex-character discovery tag derived from the computer's X25519
 * public key. Paired phones compute the same tag locally to match mDNS hints without
 * broadcasting keys, device names, pairing codes, or tokens over the LAN.
 */
export function lanDiscoveryTag(hostKey: string): string {
  const key = fromBase64Url(hostKey)
  if (key.byteLength !== 32) throw new Error('X25519 public keys must be 32 bytes')
  const input = new Uint8Array(LAN_TAG_DOMAIN.byteLength + key.byteLength)
  input.set(LAN_TAG_DOMAIN, 0)
  input.set(key, LAN_TAG_DOMAIN.byteLength)
  const digest = sha256(input)
  let hex = ''
  for (let i = 0; i < 8; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, '0')
  }
  return hex
}

/** Parses a strict dotted-decimal IPv4 literal (no leading zeros) into an unsigned 32-bit int. */
export function parseIpv4(ip: string): number | null {
  if (typeof ip !== 'string') return null
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

export function formatIpv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.')
}

/**
 * Returns the minimum valid prefix length for an RFC 1918 private LAN IPv4 address:
 * 8 for 10.0.0.0/8, 12 for 172.16.0.0/12, 16 for 192.168.0.0/16; null for all other
 * addresses (including public IPs, 0.0.0.0, 127.0.0.0/8 loopback, 169.254.0.0/16
 * link-local, 100.64.0.0/10 CGNAT/Tailscale, multicast, and broadcast).
 */
export function privateLanBlockMinPrefix(ip: string): 8 | 12 | 16 | null {
  const parsed = parseIpv4(ip)
  if (parsed === null) return null
  const a = (parsed >>> 24) & 0xff
  const b = (parsed >>> 16) & 0xff
  if (a === 10) return 8
  if (a === 172 && b >= 16 && b <= 31) return 12
  if (a === 192 && b === 168) return 16
  return null
}

/** Strict RFC 1918 private LAN IPv4 check. */
export function isPrivateLanIpv4(ip: string): boolean {
  return privateLanBlockMinPrefix(ip) !== null
}

export function ipv4SubnetMask(prefixLength: number): number | null {
  if (!Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 30) return null
  return (0xffffffff << (32 - prefixLength)) >>> 0
}

export function netmaskToPrefixLength(netmask: string): number | null {
  const parsed = parseIpv4(netmask)
  if (parsed === null) return null
  // A valid netmask has contiguous 1-bits followed by 0-bits.
  const inverted = (~parsed) >>> 0
  if ((inverted & (inverted + 1)) !== 0) return null
  let prefix = 0
  let cursor = parsed
  while ((cursor & 0x80000000) !== 0) {
    prefix += 1
    cursor = (cursor << 1) >>> 0
  }
  return prefix >= 8 && prefix <= 30 ? prefix : null
}

export function ipv4Cidr(ip: string, prefixLength: number): string | null {
  const minPrefix = privateLanBlockMinPrefix(ip)
  if (minPrefix === null || !Number.isInteger(prefixLength) || prefixLength < minPrefix || prefixLength > 30) {
    return null
  }
  const parsed = parseIpv4(ip)!
  const mask = ipv4SubnetMask(prefixLength)!
  const network = (parsed & mask) >>> 0
  return `${formatIpv4(network)}/${prefixLength}`
}

/**
 * Verifies that `candidateIp` is a usable host address inside the exact same RFC 1918
 * private IPv4 subnet as at least one of the local device's active LAN subnets.
 */
export function isSamePrivateSubnet(candidateIp: string, localSubnets: readonly LanSubnet[]): boolean {
  const candidateInt = parseIpv4(candidateIp)
  if (candidateInt === null || !isPrivateLanIpv4(candidateIp)) return false
  for (const subnet of localSubnets) {
    if (!subnet || typeof subnet.ip !== 'string') continue
    const minPrefix = privateLanBlockMinPrefix(subnet.ip)
    if (minPrefix === null) continue
    if (!Number.isInteger(subnet.prefixLength) || subnet.prefixLength < minPrefix || subnet.prefixLength > 30) continue
    const localInt = parseIpv4(subnet.ip)
    const mask = ipv4SubnetMask(subnet.prefixLength)
    if (localInt === null || mask === null) continue
    if (((candidateInt & mask) >>> 0) !== ((localInt & mask) >>> 0)) continue
    const hostBits = (~mask) >>> 0
    const candidateHost = (candidateInt & hostBits) >>> 0
    // Exclude subnet network and broadcast addresses.
    if (candidateHost === 0 || candidateHost === hostBits) continue
    return true
  }
  return false
}

export function isValidLanPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

/** Builds a strict literal private-IPv4 ws:// URL for a validated LAN candidate. */
export function buildLanDirectUrl(host: string, port: number): string | null {
  if (!isPrivateLanIpv4(host) || !isValidLanPort(port)) return null
  return `ws://${host}:${port}${LINK_PATH}`
}

export function sanitizeLanCandidate(raw: unknown): LanCandidate | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  if (typeof entry.host !== 'string' || !isPrivateLanIpv4(entry.host)) return null
  if (!isValidLanPort(entry.port)) return null
  let cidr: string | undefined
  if (typeof entry.cidr === 'string') {
    const [net, prefixStr] = entry.cidr.split('/')
    const prefix = /^\d{1,2}$/.test(prefixStr ?? '') ? Number(prefixStr) : -1
    const normalized = net ? ipv4Cidr(net, prefix) : null
    if (normalized !== null && normalized === entry.cidr) cidr = normalized
  }
  return cidr === undefined ? { host: entry.host, port: entry.port } : { host: entry.host, port: entry.port, cidr }
}
