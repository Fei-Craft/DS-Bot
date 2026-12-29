// Built-in `builtin:tailscale` HostChannelProvider.
// Uses TailscaleServeBridge with `localPort: 0` by default to prevent concurrent port 8789
// collisions while preserving crash-recovery ownership (`tailscaleServeOwned`) and strictly
// forbidding `tailscale funnel`. Direct IP mode binds the Tailscale `100.64/10` IP directly.
import { LINK_PATH, classifyHostScope } from '../../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  TailscaleServeBridge,
  normalizePort,
  normalizeWsServerUrl,
  probeTailscale,
} from '../phone-transports.js'

export function createTailscaleProvider({
  probeTailscaleFn,
  execFileFn,
  runProbe,
  getProbeSnapshot,
  serveOwnedStore,
} = {}) {
  return {
    type: 'builtin:tailscale',
    name: 'Tailscale',
    description: 'Private access inside your Tailnet via Tailscale Serve HTTPS or direct Tailscale IP',
    defaultScope: 'vpn',
    defaultPriority: 20,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    fields: [
      {
        key: 'useServe',
        label: 'Tailscale HTTPS (Serve)',
        type: 'boolean',
        default: true,
      },
      {
        key: 'servePort',
        label: 'HTTPS port',
        type: 'number',
        default: DEFAULT_TAILSCALE_SERVE_PORT,
      },
      {
        key: 'localPort',
        label: 'Local port',
        type: 'number',
        default: 0,
        advanced: true,
        hint: '0 chooses an automatic free loopback port for Tailscale Serve',
      },
      {
        key: 'publicUrl',
        label: 'Public address override',
        type: 'url',
        default: '',
        advanced: true,
      },
    ],

    validateConfig(raw = {}) {
      const useServe = raw?.useServe !== false
      const servePort = normalizePort(raw?.servePort, DEFAULT_TAILSCALE_SERVE_PORT, { min: 1, max: 65535 })
      // Loopback-proxied Tailscale Serve defaults to ephemeral port 0 to avoid colliding with
      // concurrent direct-lan / manual SSH channels on port 8789.
      const defaultLocalPort = useServe ? 0 : DEFAULT_DIRECT_PORT
      const localPort = normalizePort(raw?.localPort, defaultLocalPort, { min: 1024, max: 65535, allowZero: true })
      const publicUrl = raw?.publicUrl !== undefined ? normalizeWsServerUrl(raw.publicUrl) : ''
      return { useServe, servePort, localPort, publicUrl }
    },

    async probe() {
      const info = await (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined)
      return {
        available: info.running === true,
        detail: info.error ?? info.dnsName ?? info.ip ?? undefined,
        meta: info,
      }
    },

    create(ctx, config) {
      let state = 'off'
      let error
      let retryable = false
      let listener = null
      let bridge = null
      let lastInfo = null
      let stopped = false
      const listeners = new Set()
      const notify = () => {
        for (const fn of Array.from(listeners)) {
          try { fn() } catch {}
        }
      }

      let activeStopPromise = null
      let startPromise = null

      const resolveEndpointUrl = () => {
        if (config.publicUrl) return config.publicUrl
        const info = lastInfo ?? getProbeSnapshot?.()?.tailscale ?? null
        if (config.useServe && info?.dnsName) {
          return config.servePort === 443
            ? `wss://${info.dnsName}${LINK_PATH}`
            : `wss://${info.dnsName}:${config.servePort}${LINK_PATH}`
        }
        if (!config.useServe && info?.ip) {
          const port = listener?.port ?? config.localPort
          if (port > 0) return `ws://${info.ip}:${port}${LINK_PATH}`
        }
        return ''
      }

      return {
        start(signal) {
          stopped = false
          retryable = false
          state = 'connecting'
          error = undefined
          notify()

          const run = (async () => {
            let createdListener = null
            let createdBridge = null
            try {
              const probed = runProbe
                ? await runProbe()
                : { tailscale: await (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined) }
              if (stopped || signal?.aborted) return
              const info = probed?.tailscale
              lastInfo = info ?? null
              if (!info?.running) {
                state = 'offline'
                error = info?.error ?? 'Tailscale is not running on this computer'
                retryable = true
                notify()
                return
              }
              if (config.useServe) {
                if (!info.cliPath) {
                  state = 'offline'
                  error = 'Tailscale CLI not found; switch off Tailscale HTTPS to bind the Tailscale IP directly'
                  notify()
                  return
                }
                if (!info.dnsName) {
                  state = 'offline'
                  error = 'Tailscale MagicDNS is not enabled on this Tailnet'
                  notify()
                  return
                }
                if (info.httpsEnabled === false) {
                  state = 'offline'
                  error = 'Tailscale HTTPS Certificates are not enabled on this Tailnet; enable HTTPS Certificates in Tailscale Admin DNS, then click Refresh, or turn off Tailscale HTTPS'
                  notify()
                  return
                }
              } else if (!info.ip) {
                state = 'offline'
                error = 'No Tailscale IPv4 address detected on this computer'
                notify()
                return
              }

              const bindHost = config.useServe ? '127.0.0.1' : info.ip
              createdListener = await ctx.createLocalDirectListener({
                host: bindHost,
                port: config.localPort,
              })
              if (stopped || signal?.aborted) {
                await createdListener.stop().catch(() => {})
                return
              }
              listener = createdListener

              if (config.useServe) {
                const previousTargets = serveOwnedStore?.getPreviousTargets?.(config.servePort) ?? []
                let bridgeRef = null
                createdBridge = new TailscaleServeBridge({
                  cliPath: info.cliPath,
                  servePort: config.servePort,
                  localPort: createdListener.port,
                  ...(execFileFn ? { execFileFn } : {}),
                  previousTargets,
                  onBeforeWrite: (target) => {
                    if (stopped || signal?.aborted || bridge !== bridgeRef) return
                    return serveOwnedStore?.persistForPort?.(config.servePort, [...previousTargets, target])
                  },
                  onWriteSucceeded: (target) => {
                    if (stopped || signal?.aborted || bridge !== bridgeRef) return
                    return serveOwnedStore?.persistForPort?.(config.servePort, [target])
                  },
                  onRouteRemoved: () => serveOwnedStore?.persistForPort?.(config.servePort, []),
                })
                bridgeRef = createdBridge
                // Publish bridge BEFORE awaiting start() so concurrent stop() awaits
                // TailscaleServeBridge.stop() (writePromise + teardownOwnedRoute) before resolving.
                bridge = createdBridge
                await createdBridge.start()
                if (stopped || signal?.aborted || bridge !== createdBridge) {
                  await createdBridge.stop().catch(() => {})
                  if (bridge === createdBridge) bridge = null
                  if (listener === createdListener) {
                    await createdListener.stop().catch(() => {})
                    listener = null
                  }
                  return
                }
              }

              state = 'online'
              error = undefined
              retryable = false
              notify()
            } catch (err) {
              await createdBridge?.stop().catch(() => {})
              await createdListener?.stop().catch(() => {})
              if (listener === createdListener) listener = null
              if (bridge === createdBridge) bridge = null
              if (stopped || signal?.aborted) return
              state = 'offline'
              error = err?.message ?? String(err)
              retryable = true
              notify()
            } finally {
              if (startPromise === run) startPromise = null
            }
          })()
          startPromise = run
          return run
        },

        async stop() {
          if (activeStopPromise !== null) return activeStopPromise
          stopped = true
          retryable = false
          const currentBridge = bridge
          const currentListener = listener
          const pendingStart = startPromise
          bridge = null
          listener = null
          const promise = (async () => {
            await currentBridge?.stop().catch(() => {})
            await pendingStart?.catch(() => {})
            const lateBridge = bridge
            const lateListener = listener
            bridge = null
            listener = null
            await lateBridge?.stop().catch(() => {})
            await currentListener?.stop().catch(() => {})
            if (lateListener !== null && lateListener !== currentListener) {
              await lateListener.stop().catch(() => {})
            }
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
            ...(retryable ? { retryable: true } : {}),
            ...(listener !== null ? { listening: { host: listener.host, port: listener.port } } : {}),
          }
        },

        endpoints() {
          const url = resolveEndpointUrl()
          if (!url) return []
          // Per design §3.5: Tailscale Direct IP (100.64/10) uses scope 'vpn'; Tailscale Serve
          // HTTPS (wss://*.ts.net) and publicUrl overrides classify from URL / 'wan'.
          const scope = config.publicUrl
            ? classifyHostScope(config.publicUrl)
            : (config.useServe ? 'wan' : 'vpn')
          return [{
            label: 'Tailscale',
            driver: 'ws-link',
            scope,
            dial: { driver: 'ws-link', url },
            capabilities: { binary: true },
          }]
        },

        onChange(fn) {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },

        async test() {
          const info = await (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined)
          lastInfo = info
          if (!info.running) return { ok: false, error: info.error ?? 'Tailscale is not running' }
          if (config.useServe && info.httpsEnabled === false) {
            return { ok: false, error: 'Tailscale HTTPS Certificates are not enabled on this Tailnet' }
          }
          return { ok: true, message: info.dnsName ?? info.ip ?? 'Tailscale ready', meta: info }
        },
      }
    },
  }
}
