import {
  isLocalRelayHost,
  isWsLinkDial,
  probeRelayEndpoint,
  RelayTransport,
  validateWsChannelUrl,
  type ChannelEndpointDescriptor,
  type ClientChannelDriver,
  type ClientTransportContext,
  type ProbeReachableResult,
} from '../../../link/src/index.ts'
import {
  canSendCloudTokenToRelay,
  getCloudAccessToken,
  isRelayTrustedForIssuer,
  loadCloudSession,
  resolveRelayTokenIssuer,
} from '../team/cloud-auth.ts'

export function openAndroidRelaySocket(url: string): WebSocket {
  // React Native extends the browser constructor with native request headers.
  // Passing empty Origin signals DsBotRelaySockets.kt to strip RN's synthesized Origin header.
  const NativeWebSocket = WebSocket as new (
    url: string,
    protocols: undefined,
    options: { headers: Record<string, string> },
  ) => WebSocket
  return new NativeWebSocket(url, undefined, { headers: { Origin: '' } })
}

export interface WsLinkAuthDeps {
  canSendCloudTokenToRelay: typeof canSendCloudTokenToRelay
  isRelayTrustedForIssuer: typeof isRelayTrustedForIssuer
  loadCloudSession: typeof loadCloudSession
  resolveRelayTokenIssuer: typeof resolveRelayTokenIssuer
  getCloudAccessToken: typeof getCloudAccessToken
}

const DEFAULT_AUTH_DEPS: WsLinkAuthDeps = {
  canSendCloudTokenToRelay,
  isRelayTrustedForIssuer,
  loadCloudSession,
  resolveRelayTokenIssuer,
  getCloudAccessToken,
}

function abortedError(signal: AbortSignal): Error & { code: 'LINK_ABORTED' } {
  return Object.assign(
    new Error('Link dial aborted', signal.reason === undefined ? undefined : { cause: signal.reason }),
    { code: 'LINK_ABORTED' as const },
  )
}

function parseAndCheckAndroidPolicy(
  rawUrl: string,
  os: ClientTransportContext['platform']['os'],
): { ok: true; socketUrl: string } | { ok: false; code: 'INVALID_CHANNEL_CONFIG' | 'ANDROID_RELAY_TLS_REQUIRED'; message: string } {
  const urlErr = validateWsChannelUrl(rawUrl)
  if (urlErr !== null) {
    return { ok: false, code: 'INVALID_CHANNEL_CONFIG', message: urlErr }
  }
  const parsed = new URL(rawUrl)
  const androidCleartext = os === 'android' && parsed.protocol === 'ws:'
  // Keep strict Kotlin parity with DsBotRelaySockets.kt: Android cleartext ws:// is
  // permitted only to loopback, RFC1918, IPv4 link-local, Tailscale CGNAT, or IPv6 ULA hosts.
  if (androidCleartext && (parsed.username !== '' || parsed.password !== '' || !isLocalRelayHost(parsed.hostname))) {
    return {
      ok: false,
      code: 'ANDROID_RELAY_TLS_REQUIRED',
      message: 'TLS is required for nonlocal Android relay addresses',
    }
  }
  return { ok: true, socketUrl: androidCleartext ? parsed.href : rawUrl }
}

async function resolveChannelTokenProvider(
  desc: ChannelEndpointDescriptor,
  url: string,
  ctx: ClientTransportContext,
  auth: WsLinkAuthDeps,
): Promise<(() => string | undefined | Promise<string | undefined>) | undefined> {
  if (!auth.canSendCloudTokenToRelay(url)) return undefined
  const forceRefresh = ctx.forceRefreshAuth === true
  if (ctx.platform.getAccountToken !== undefined) {
    const provider = ctx.platform.getAccountToken
    return () => provider(desc, { forceRefresh, signal: ctx.signal })
  }
  if (ctx.signal.aborted) throw abortedError(ctx.signal)
  const session = await auth.loadCloudSession()
  if (ctx.signal.aborted) throw abortedError(ctx.signal)
  if (session === null) return undefined
  // resolveRelayTokenIssuer independently enforces canSendCloudTokenToRelay +
  // isRelayTrustedForIssuer (including issuer-advertised trustedRelays) per channel.
  const expectedIssuer = await auth.resolveRelayTokenIssuer(url, {
    bypassCache: forceRefresh,
    sessionIssuer: session.issuer,
    signal: ctx.signal,
    ...(ctx.platform.fetch !== undefined ? { fetchFn: ctx.platform.fetch } : {}),
  })
  if (ctx.signal.aborted) throw abortedError(ctx.signal)
  if (expectedIssuer === null) return undefined
  return () => auth.getCloudAccessToken({
    issuer: expectedIssuer,
    forceRefresh,
    ...(ctx.platform.fetch !== undefined ? { fetchFn: ctx.platform.fetch } : {}),
  })
}

export function createWsLinkDriver(overrides: Partial<WsLinkAuthDeps> = {}): ClientChannelDriver {
  const auth: WsLinkAuthDeps = { ...DEFAULT_AUTH_DEPS, ...overrides }
  return {
    driverId: 'ws-link',
    supportedPlatforms: ['android', 'ios', 'web', 'node'],

    validateDescriptor(desc: ChannelEndpointDescriptor): string | null {
      if (desc.driver !== 'ws-link' || !isWsLinkDial(desc.dial)) {
        return 'Channel descriptor must use the ws-link driver.'
      }
      return validateWsChannelUrl(desc.dial.url)
    },

    async createTransport(desc: ChannelEndpointDescriptor, ctx: ClientTransportContext) {
      if (ctx.signal.aborted) throw abortedError(ctx.signal)
      if (desc.driver !== 'ws-link' || !isWsLinkDial(desc.dial)) {
        throw Object.assign(new Error('Channel descriptor must use the ws-link driver.'), { code: 'INVALID_CHANNEL_CONFIG' })
      }
      const checked = parseAndCheckAndroidPolicy(desc.dial.url, ctx.platform.os)
      if (!checked.ok) {
        throw Object.assign(new Error(checked.message), { code: checked.code })
      }
      const getAccountToken = await resolveChannelTokenProvider(desc, desc.dial.url, ctx, auth)
      if (ctx.signal.aborted) throw abortedError(ctx.signal)

      const createSocket = ctx.platform.createSocket !== undefined
        ? (socketUrl: string) => ctx.platform.createSocket!(socketUrl, desc)
        : (ctx.platform.os === 'android' ? openAndroidRelaySocket : undefined)

      return new RelayTransport(checked.socketUrl, {
        deviceId: ctx.identity.deviceId,
        identityKey: ctx.identity.publicKey,
        accessToken: ctx.identity.accessToken,
        // Gateway and DirectHostLink emit heartbeats every 25s (75s timeout); keep client
        // watchdog silence past one server beat so idle cellular/VPN links avoid unnecessary probes.
        watchdogSilenceMs: ctx.platform.watchdogSilenceMs ?? 30_000,
        probeTimeoutMs: ctx.platform.probeTimeoutMs ?? 15_000,
        ...(createSocket !== undefined ? { createSocket } : {}),
        ...(ctx.platform.fetch !== undefined ? { fetch: ctx.platform.fetch } : {}),
        ...(getAccountToken !== undefined ? { getAccountToken } : {}),
        targetDeviceId: ctx.hostDeviceId,
        handshakeTimeoutMs: ctx.handshakeTimeoutMs,
        probeCapacity: ctx.probeCapacity,
        statsMeta: {
          mode: desc.scope === 'wan' ? 'Relay' : 'Direct',
          channelId: desc.id,
          channelType: desc.type,
          driver: desc.driver,
        },
      })
    },

    async probeReachable(desc: ChannelEndpointDescriptor, ctx: ClientTransportContext): Promise<ProbeReachableResult> {
      if (ctx.signal.aborted) {
        return { reachable: false, kind: 'relay-server', code: 'LINK_ABORTED', rttMs: 0 }
      }
      if (desc.driver !== 'ws-link' || !isWsLinkDial(desc.dial)) {
        return { reachable: false, kind: 'relay-server', code: 'INVALID_CHANNEL_CONFIG' }
      }
      const checked = parseAndCheckAndroidPolicy(desc.dial.url, ctx.platform.os)
      if (!checked.ok) {
        return { reachable: false, kind: 'relay-server', code: checked.code }
      }
      let getAccountToken: (() => string | undefined | Promise<string | undefined>) | undefined
      try {
        getAccountToken = await resolveChannelTokenProvider(desc, desc.dial.url, ctx, auth)
      } catch (err) {
        const code = (err as { code?: unknown })?.code
        return {
          reachable: false,
          kind: 'relay-server',
          code: typeof code === 'string' ? code : 'SERVER_UNREACHABLE',
        }
      }
      const createSocket = ctx.platform.createSocket !== undefined
        ? (socketUrl: string) => ctx.platform.createSocket!(socketUrl, desc)
        : (ctx.platform.os === 'android' ? openAndroidRelaySocket : undefined)

      return await probeRelayEndpoint(checked.socketUrl, {
        deviceId: ctx.identity.deviceId,
        identityKey: ctx.identity.publicKey,
        accessToken: ctx.identity.accessToken,
        expectedHostDeviceId: ctx.hostDeviceId,
        ...(getAccountToken !== undefined ? { getAccountToken } : {}),
        timeoutMs: ctx.handshakeTimeoutMs,
        signal: ctx.signal,
        ...(createSocket !== undefined ? { createSocket } : {}),
      })
    },
  }
}

export const wsLinkDriver: ClientChannelDriver = createWsLinkDriver()
