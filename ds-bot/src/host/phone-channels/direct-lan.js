// Built-in `builtin:direct-lan` HostChannelProvider.
// Binds strictly to a concrete private LAN NIC IP (RFC1918 IPv4 or non-Tailscale IPv6 ULA) —
// NEVER `0.0.0.0`, `::`, loopback, link-local, or Tailscale CGNAT. Periodically checks
// network interfaces to rebind cleanly across Wi-Fi switches / DHCP renewals.
import { networkInterfaces as nodeNetworkInterfaces } from 'node:os'
import { LINK_PATH } from '../../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  isDirectLanBindIp,
  listPrivateLanAddresses,
  normalizePort,
  probeDirectLan,
  selectDirectLanAddress,
  validateDirectLanBindIp,
} from '../phone-transports.js'

const DEFAULT_REFRESH_MS = 30_000

function formatWsUrl(host, port) {
  const shown = host.includes(':') ? `[${host}]` : host
  return `ws://${shown}:${port}${LINK_PATH}`
}

export function createDirectLanProvider({
  networkInterfacesFn = nodeNetworkInterfaces,
  refreshMs = DEFAULT_REFRESH_MS,
} = {}) {
  return {
    type: 'builtin:direct-lan',
    name: 'Local network (LAN)',
    description: 'Direct encrypted connection over your local Wi-Fi or Ethernet network',
    defaultScope: 'lan',
    defaultPriority: 10,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    fields: [
      {
        key: 'bindMode',
        label: 'Address mode',
        type: 'select',
        default: 'auto',
        options: [
          ['auto', 'Automatic (private LAN IP)'],
          ['manual', 'Manual private IP'],
        ],
      },
      {
        key: 'bindIp',
        label: 'Private IP address',
        type: 'text',
        default: '',
        placeholder: '192.168.1.42',
        hint: 'RFC1918 IPv4 or IPv6 ULA address; never 0.0.0.0 or ::',
      },
      {
        key: 'port',
        label: 'Port',
        type: 'number',
        default: DEFAULT_DIRECT_PORT,
        advanced: true,
      },
    ],

    validateConfig(raw = {}) {
      const bindMode = raw?.bindMode === 'manual' ? 'manual' : 'auto'
      const bindIp = raw?.bindIp !== undefined && String(raw.bindIp).trim() !== ''
        ? validateDirectLanBindIp(raw.bindIp)
        : ''
      if (bindMode === 'manual' && bindIp === '') {
        throw new Error('Enter a private LAN IP address when using manual mode')
      }
      const port = normalizePort(raw?.port, DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
      return { bindMode, bindIp, port }
    },

    async probe() {
      const info = probeDirectLan({ networkInterfacesFn })
      return {
        available: info.available,
        detail: info.available
          ? `${info.ip} (${info.interfaceName})`
          : 'No active private LAN network interface found',
        meta: info,
      }
    },

    create(ctx, config) {
      let state = 'off'
      let error
      let listener = null
      let boundIp = null
      let refreshTimer = null
      let stopped = false
      let abortSignal = null
      let onAbortHandler = null
      let rebindTail = Promise.resolve()
      const listeners = new Set()
      const notify = () => {
        for (const fn of Array.from(listeners)) {
          try { fn() } catch {}
        }
      }

      const resolveDesiredIp = () => {
        if (config.bindMode === 'manual') {
          return isDirectLanBindIp(config.bindIp) ? config.bindIp : null
        }
        const active = listPrivateLanAddresses(networkInterfacesFn)
        if (active.length === 0) return null
        // Keep the current concrete private IP as long as it remains present on an active NIC
        // so dual-homed machines do not churn addresses needlessly.
        if (boundIp !== null && active.some(entry => entry.address === boundIp)) {
          return boundIp
        }
        return selectDirectLanAddress(networkInterfacesFn)?.address ?? active[0].address
      }

      let listenerStopPromise = null
      let activeStopPromise = null

      const stopListener = async () => {
        const current = listener
        listener = null
        boundIp = null
        if (current !== null) {
          const stopping = current.stop().catch(() => {})
          listenerStopPromise = stopping
          try {
            await stopping
          } finally {
            if (listenerStopPromise === stopping) listenerStopPromise = null
          }
        } else if (listenerStopPromise !== null) {
          await listenerStopPromise
        }
      }

      const bindToIp = async (targetIp, signal, { force = false } = {}) => {
        if (stopped || signal?.aborted) return
        if (!targetIp || !isDirectLanBindIp(targetIp)) {
          await stopListener()
          if (stopped || signal?.aborted) return
          const nextErr = config.bindMode === 'manual'
            ? 'Configured LAN bind IP is not a valid private address'
            : 'No active private LAN network interface found'
          const changed = state !== 'offline' || error !== nextErr
          state = 'offline'
          error = nextErr
          if (changed) notify()
          return
        }

        if (!force && listener !== null && boundIp === targetIp && state === 'online') {
          return
        }

        await stopListener()
        if (stopped || signal?.aborted) return
        state = 'connecting'
        error = undefined
        notify()

        let nextListener = null
        try {
          nextListener = await ctx.createLocalDirectListener({
            host: targetIp,
            port: config.port,
            onStatus: (listenerStatus) => {
              if (stopped || signal?.aborted || listener !== nextListener) return
              if (listenerStatus === 'offline') {
                // Interface dropped or socket errored: force clean rebind to current private NIC.
                state = 'offline'
                void scheduleRebind(signal, { force: true })
              }
            },
          })
          if (stopped || signal?.aborted) {
            await nextListener.stop().catch(() => {})
            return
          }
          listener = nextListener
          boundIp = nextListener.host ?? targetIp
          state = 'online'
          error = undefined
          notify()
        } catch (err) {
          await nextListener?.stop().catch(() => {})
          if (stopped || signal?.aborted) return
          listener = null
          boundIp = null
          state = 'offline'
          error = err?.message ?? String(err)
          notify()
        }
      }

      const scheduleRebind = (signal, { force = false } = {}) => {
        if (stopped || signal?.aborted) return rebindTail
        rebindTail = rebindTail
          .then(async () => {
            if (stopped || signal?.aborted) return
            const desired = resolveDesiredIp()
            if (!force && desired === boundIp && listener !== null && state === 'online') return
            await bindToIp(desired, signal, { force })
          })
          .catch(() => {})
        return rebindTail
      }

      return {
        async start(signal) {
          stopped = false
          if (signal && typeof signal.addEventListener === 'function') {
            abortSignal = signal
            onAbortHandler = () => { void this.stop() }
            signal.addEventListener('abort', onAbortHandler, { once: true })
          }
          await scheduleRebind(signal)
          if (stopped || signal?.aborted) return
          if (Number.isFinite(refreshMs) && refreshMs > 0) {
            refreshTimer = setInterval(() => {
              void scheduleRebind(signal)
            }, refreshMs)
            refreshTimer.unref?.()
          }
        },

        async stop() {
          if (activeStopPromise !== null) return activeStopPromise
          stopped = true
          if (abortSignal && onAbortHandler && typeof abortSignal.removeEventListener === 'function') {
            abortSignal.removeEventListener('abort', onAbortHandler)
          }
          abortSignal = null
          onAbortHandler = null
          if (refreshTimer !== null) {
            clearInterval(refreshTimer)
            refreshTimer = null
          }
          const promise = (async () => {
            await rebindTail.catch(() => {})
            await stopListener()
            state = 'off'
            error = undefined
            notify()
          })()
          activeStopPromise = promise
          try {
            await promise
          } finally {
            if (activeStopPromise === promise) activeStopPromise = null
          }
        },

        status() {
          return {
            state,
            ...(error !== undefined ? { error } : {}),
            ...(listener !== null ? { listening: { host: listener.host, port: listener.port } } : {}),
          }
        },

        endpoints() {
          if (state !== 'online' || listener === null) return []
          return [{
            label: 'Local network (LAN)',
            driver: 'ws-link',
            scope: 'lan',
            dial: { driver: 'ws-link', url: formatWsUrl(listener.host, listener.port) },
            capabilities: { binary: true },
          }]
        },

        onChange(fn) {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },

        async test() {
          const info = probeDirectLan({ networkInterfacesFn })
          if (config.bindMode === 'manual') {
            return {
              ok: isDirectLanBindIp(config.bindIp),
              message: isDirectLanBindIp(config.bindIp)
                ? `Will bind ${formatWsUrl(config.bindIp, config.port)}`
                : 'Invalid private LAN IP address',
            }
          }
          if (!info.available) {
            return { ok: false, error: 'No active private LAN network interface found' }
          }
          return {
            ok: true,
            message: `Ready on ${info.ip} (${info.interfaceName})`,
            ip: info.ip,
            interfaceName: info.interfaceName,
          }
        },
      }
    },
  }
}
