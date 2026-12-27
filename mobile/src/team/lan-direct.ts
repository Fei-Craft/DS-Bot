import {
  buildLanDirectUrl,
  deviceIdFor,
  isPrivateLanIpv4,
  isSamePrivateSubnet,
  lanDiscoveryTag,
  type LanCandidate,
  type LanSubnet,
  type RpcClient,
} from '../../../link/src/index.ts'
import type { SavedComputer } from '../store.ts'
import type { DiscoveredLanService } from './lan-native.ts'

export const LAN_DIRECT_BUDGET_MS = 1_200
export const LAN_DISCOVERY_BUDGET_MS = 550
export const LAN_STAGGER_MS = 120
export const LAN_MAX_CANDIDATES = 4
// Reserve dedicated dial slots for live mDNS discoveries while NSD is still running so
// fast-failing stale cached entries can never exhaust LAN_MAX_CANDIDATES before NSD resolves.
const LAN_PRE_DISCOVERY_CACHE_SLOTS = Math.max(1, Math.floor(LAN_MAX_CANDIDATES / 2))

export interface SelectedLanCandidate extends LanCandidate {
  url: string
  source: 'mdns' | 'cache'
}

export interface LanDirectDeps {
  getLocalLanSubnets: () => Promise<LanSubnet[]>
  discoverLanServices: (timeoutMs: number) => Promise<DiscoveredLanService[]>
  loadLanCandidates: (hostDeviceId: string, hostKey: string) => Promise<LanCandidate[]>
  saveLanCandidates?: (hostDeviceId: string, hostKey: string, candidates: readonly LanCandidate[]) => Promise<void>
}

export interface TryLanDirectOptions {
  computer: SavedComputer
  signal?: AbortSignal
  budgetMs?: number
  discoveryBudgetMs?: number
  staggerMs?: number
  dialCandidate: (url: string, attemptSignal: AbortSignal, timeoutMs: number) => Promise<RpcClient>
  deps: LanDirectDeps
}

function isPinnedHostIdentity(computer: SavedComputer): boolean {
  try {
    return typeof computer.hostKey === 'string'
      && typeof computer.hostDeviceId === 'string'
      && deviceIdFor(computer.hostKey) === computer.hostDeviceId
  } catch {
    return false
  }
}

function normalizedServerHref(raw: string): string {
  try {
    return new URL(raw).href
  } catch {
    return raw
  }
}

/**
 * Treats mDNS and cached entries strictly as untrusted hints: filters to RFC 1918
 * private IPv4 literals inside the phone's current active private LAN subnet(s),
 * requires exact opaque tag matching for mDNS hints, and deduplicates against `server`.
 */
export function selectLanCandidates(params: {
  computer: SavedComputer
  localSubnets: readonly LanSubnet[]
  discovered?: readonly DiscoveredLanService[]
  cached?: readonly LanCandidate[]
}): SelectedLanCandidate[] {
  const { computer, localSubnets, discovered = [], cached = [] } = params
  if (localSubnets.length === 0 || !isPinnedHostIdentity(computer)) return []
  const expectedTag = lanDiscoveryTag(computer.hostKey)
  const serverHref = normalizedServerHref(computer.server)
  const seenUrls = new Set<string>([serverHref])
  const selected: SelectedLanCandidate[] = []

  const accept = (host: string, port: number, source: 'mdns' | 'cache', cidr?: string): void => {
    if (selected.length >= LAN_MAX_CANDIDATES) return
    if (!isPrivateLanIpv4(host) || !isSamePrivateSubnet(host, localSubnets)) return
    const url = buildLanDirectUrl(host, port)
    if (url === null || seenUrls.has(url)) return
    seenUrls.add(url)
    selected.push(cidr === undefined ? { host, port, url, source } : { host, port, cidr, url, source })
  }

  for (const item of discovered) {
    if (!item || item.v !== '1' || item.tag?.toLowerCase() !== expectedTag) continue
    accept(item.host, item.port, 'mdns')
  }
  for (const item of cached) {
    if (!item) continue
    accept(item.host, item.port, 'cache', item.cidr)
  }
  return selected
}

/**
 * Attempts a short-budget Trusted LAN Direct connection before falling back to the single
 * saved Relay server. Never returns more than one RpcClient, always closes losing or
 * timed-out dials, and never requires public internet or Relay availability.
 */
export async function tryLanDirectConnect(options: TryLanDirectOptions): Promise<{ client: RpcClient; candidate: SelectedLanCandidate } | null> {
  const {
    computer,
    signal,
    budgetMs = LAN_DIRECT_BUDGET_MS,
    discoveryBudgetMs = Math.min(LAN_DISCOVERY_BUDGET_MS, Math.max(150, Math.floor(budgetMs * 0.5))),
    staggerMs = LAN_STAGGER_MS,
    dialCandidate,
    deps,
  } = options

  const throwIfAborted = () => {
    if (signal?.aborted) throw Object.assign(new Error('Link dial aborted'), { code: 'LINK_ABORTED' })
  }

  throwIfAborted()
  if (!isPinnedHostIdentity(computer) || budgetMs <= 0) return null

  const localSubnets = await deps.getLocalLanSubnets().catch(() => [])
  throwIfAborted()
  if (localSubnets.length === 0) return null

  const deadline = Date.now() + budgetMs
  const cached = await deps.loadLanCandidates(computer.hostDeviceId, computer.hostKey).catch(() => [])
  throwIfAborted()

  const initialCandidates = selectLanCandidates({ computer, localSubnets, cached })

  const raceAbort = new AbortController()

  let settled = false
  let winner: { client: RpcClient; candidate: SelectedLanCandidate } | null = null
  const attemptedUrls = new Set<string>()
  const queue: SelectedLanCandidate[] = []
  let inFlight = 0
  let discoveryDone = false
  let staggerTimer: ReturnType<typeof setTimeout> | undefined
  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  let resolveRace!: (result: { client: RpcClient; candidate: SelectedLanCandidate } | null) => void

  const racePromise = new Promise<{ client: RpcClient; candidate: SelectedLanCandidate } | null>(resolve => {
    resolveRace = resolve
  })

  const cleanupTimers = () => {
    if (staggerTimer !== undefined) {
      clearTimeout(staggerTimer)
      staggerTimer = undefined
    }
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer)
      budgetTimer = undefined
    }
  }

  const finish = (result: { client: RpcClient; candidate: SelectedLanCandidate } | null) => {
    if (settled) return
    settled = true
    winner = result
    cleanupTimers()
    raceAbort.abort()
    resolveRace(result)
  }

  const onOuterAbort = () => finish(null)
  signal?.addEventListener('abort', onOuterAbort, { once: true })

  const maybeExhausted = () => {
    if (settled) return
    if (discoveryDone && inFlight === 0 && queue.length === 0) {
      finish(null)
    }
  }

  const startNext = () => {
    if (settled || raceAbort.signal.aborted) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      finish(null)
      return
    }
    const next = queue.shift()
    if (next === undefined) {
      maybeExhausted()
      return
    }
    attemptedUrls.add(next.url)
    inFlight += 1
    if (queue.length > 0 && staggerTimer === undefined) {
      staggerTimer = setTimeout(() => {
        staggerTimer = undefined
        startNext()
      }, Math.min(staggerMs, Math.max(10, remaining - 50)))
    }
    void dialCandidate(next.url, raceAbort.signal, remaining)
      .then((client) => {
        inFlight -= 1
        if (settled || signal?.aborted) {
          void client.close().catch(() => {})
          return
        }
        finish({ client, candidate: next })
      })
      .catch(() => {
        inFlight -= 1
        if (settled) return
        if (queue.length > 0) {
          if (staggerTimer !== undefined) {
            clearTimeout(staggerTimer)
            staggerTimer = undefined
          }
          startNext()
        } else {
          maybeExhausted()
        }
      })
  }

  const enqueueCandidates = (list: readonly SelectedLanCandidate[], prioritizeFront = false, maxTotal = LAN_MAX_CANDIDATES) => {
    if (settled || raceAbort.signal.aborted) return
    // Queued-but-undialed entries must not count against the dial cap, otherwise stale
    // cache entries would crowd out fresh mDNS discoveries arriving mid-race.
    const fresh = list.filter(item =>
      !attemptedUrls.has(item.url) && !queue.some(queued => queued.url === item.url))
    if (fresh.length === 0) return
    const remainingSlots = Math.max(0, maxTotal - attemptedUrls.size)
    if (prioritizeFront) {
      queue.unshift(...fresh)
      if (queue.length > remainingSlots) queue.length = remainingSlots
    } else {
      for (const item of fresh) {
        if (queue.length >= remainingSlots) break
        queue.push(item)
      }
    }
    if (queue.length === 0) {
      maybeExhausted()
      return
    }
    if (inFlight === 0) {
      startNext()
    } else if (staggerTimer === undefined) {
      const remaining = deadline - Date.now()
      if (remaining > 50) {
        staggerTimer = setTimeout(() => {
          staggerTimer = undefined
          startNext()
        }, Math.min(staggerMs, remaining - 50))
      }
    }
  }

  const remainingBudget = Math.max(1, deadline - Date.now())
  budgetTimer = setTimeout(() => finish(null), remainingBudget)

  // Start dialing at most LAN_PRE_DISCOVERY_CACHE_SLOTS same-subnet cached candidates while
  // mDNS/NSD discovers in parallel, keeping dedicated slots free for fresh mDNS hits.
  const preDiscoveryCached = initialCandidates.slice(0, LAN_PRE_DISCOVERY_CACHE_SLOTS)
  const deferredCached = initialCandidates.slice(LAN_PRE_DISCOVERY_CACHE_SLOTS)
  if (preDiscoveryCached.length > 0) {
    enqueueCandidates(preDiscoveryCached, false, LAN_PRE_DISCOVERY_CACHE_SLOTS)
  }

  const remainingForDiscovery = Math.min(discoveryBudgetMs, Math.max(100, deadline - Date.now()))
  void deps.discoverLanServices(remainingForDiscovery)
    .then((discovered) => {
      if (settled || raceAbort.signal.aborted) return
      const fresh = selectLanCandidates({ computer, localSubnets, discovered })
      if (fresh.length > 0) enqueueCandidates(fresh, true, LAN_MAX_CANDIDATES)
    })
    .catch(() => {})
    .finally(() => {
      discoveryDone = true
      if (!settled && !raceAbort.signal.aborted && deferredCached.length > 0) {
        enqueueCandidates(deferredCached, false, LAN_MAX_CANDIDATES)
      }
      maybeExhausted()
    })

  try {
    const result = await racePromise
    if (signal?.aborted) {
      if (result !== null) void result.client.close().catch(() => {})
      throwIfAborted()
    }
    if (result !== null && result.candidate.source === 'mdns' && deps.saveLanCandidates !== undefined) {
      const merged = [
        { host: result.candidate.host, port: result.candidate.port },
        ...cached.filter(entry => entry.host !== result.candidate.host || entry.port !== result.candidate.port),
      ]
      void deps.saveLanCandidates(computer.hostDeviceId, computer.hostKey, merged).catch(() => {})
    }
    return winner
  } finally {
    cleanupTimers()
    signal?.removeEventListener('abort', onOuterAbort)
  }
}
