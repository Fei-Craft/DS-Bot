import {
  classifyHostScope,
  isWsLinkDial,
  LEGACY_CHANNEL_ID,
  resolveOrderedChannels,
  sanitizeChannelDescriptors,
  synthesizeLegacyChannel,
  type ChannelEndpointDescriptor,
  type ClientPlatformOs,
  type PairingOffer,
} from '../../../link/src/index.ts'
import type { SavedComputer } from '../store.ts'
import { canSendCloudTokenToRelay } from '../team/cloud-auth-core.ts'

function labelForScope(scope: ChannelEndpointDescriptor['scope']): string {
  if (scope === 'loopback') return 'Local loopback'
  if (scope === 'lan') return 'Local network'
  if (scope === 'vpn') return 'VPN'
  if (scope === 'local-radio') return 'Local link'
  return 'Relay server'
}

/**
 * Converts a parsed `PairingOffer` (`v=1`, `v=1+alt`, or `v=2`) into ordered,
 * sanitized initial host `ChannelEndpointDescriptor` entries.
 */
export function pairingOfferToChannels(offer: PairingOffer): ChannelEndpointDescriptor[] {
  if (offer.device !== 'browser' && Array.isArray(offer.channels) && offer.channels.length > 0) {
    const raw = offer.channels.map((hint, idx) => ({
      id: hint.id,
      type: hint.type ?? (hint.driver === 'ws-link' ? 'builtin:pairing' : `plugin:${hint.driver}`),
      label: hint.label ?? labelForScope(hint.scope),
      priority: hint.priority ?? (idx + 1) * 10,
      enabled: true,
      driver: hint.driver,
      scope: hint.scope,
      dial: hint.dial,
      ...(hint.driver === 'ws-link' ? { capabilities: { binary: true } } : {}),
    }))
    return sanitizeChannelDescriptors(raw)
  }

  if (offer.device === 'browser') {
    const scope = classifyHostScope(offer.server)
    return sanitizeChannelDescriptors([{
      id: LEGACY_CHANNEL_ID,
      type: 'builtin:legacy',
      label: labelForScope(scope),
      priority: 0,
      enabled: true,
      driver: 'ws-link',
      scope,
      dial: { driver: 'ws-link', url: offer.server },
      capabilities: { binary: true, webRemote: true },
    }])
  }

  const urls: string[] = []
  const seen = new Set<string>()
  for (const candidate of [offer.server, ...(offer.alt ?? [])]) {
    if (typeof candidate !== 'string' || candidate.length === 0 || seen.has(candidate)) continue
    seen.add(candidate)
    urls.push(candidate)
  }
  if (urls.length === 0) return []
  if (urls.length === 1) {
    const single = synthesizeLegacyChannel(urls[0]!)
    const { source: _source, ...desc } = single
    return sanitizeChannelDescriptors([desc])
  }
  const raw = urls.map((url, idx) => {
    const scope = classifyHostScope(url)
    return {
      id: idx === 0 ? 'pair-primary' : `pair-alt-${idx}`,
      type: 'builtin:pairing',
      label: labelForScope(scope),
      priority: (idx + 1) * 10,
      enabled: true,
      driver: 'ws-link' as const,
      scope,
      dial: { driver: 'ws-link' as const, url },
      capabilities: { binary: true },
    }
  })
  return sanitizeChannelDescriptors(raw)
}

/**
 * Resolves the ordered enabled channels to dial for a `SavedComputer` or `PairingOffer`.
 * Preserves Web Remote compatibility for legacy single-`server` entries without `channels`.
 */
export function resolveDialChannels(
  target: SavedComputer | PairingOffer,
  platformOs: ClientPlatformOs,
): ChannelEndpointDescriptor[] {
  if ('code' in target) {
    const fromOffer = pairingOfferToChannels(target)
    if (fromOffer.length > 0) return resolveOrderedChannels({ server: target.server, channels: fromOffer })
    // Fall back to legacy synthesis so malformed-URL error reporting stays consistent.
    return resolveOrderedChannels({ server: target.server })
  }

  const hasStoredChannels = Array.isArray(target.channels) && target.channels.length > 0
  const ordered = resolveOrderedChannels(target)
  if (!hasStoredChannels && (target.device === 'browser' || platformOs === 'web')) {
    return ordered.map(ch => ({
      ...ch,
      capabilities: { ...ch.capabilities, webRemote: true },
    }))
  }
  return ordered
}

/**
 * Picks the highest-priority relay URL that is eligible to receive a Cloud Auth token
 * (preferring an explicit recent `authFailureUrl`), or `null` when only non-cloud/LAN
 * channels exist so callers fall back to `DEFAULT_CLOUD_AUTH_ISSUER`.
 */
export function findCloudAuthRelayUrl(
  computer: SavedComputer | null | undefined,
  preferredUrl?: string | null,
): string | null {
  if (typeof preferredUrl === 'string' && preferredUrl.length > 0 && canSendCloudTokenToRelay(preferredUrl)) {
    return preferredUrl
  }
  if (!computer || computer.server === 'demo') return null
  const ordered = resolveOrderedChannels(computer)
  for (const ch of ordered) {
    if (isWsLinkDial(ch.dial) && canSendCloudTokenToRelay(ch.dial.url)) {
      return ch.dial.url
    }
  }
  if (computer.server && canSendCloudTokenToRelay(computer.server)) {
    return computer.server
  }
  return null
}
