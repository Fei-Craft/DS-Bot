// Built-in `builtin:ssh` HostChannelProvider.
// Managed reverse tunnels default to `localPort: 0` (ephemeral loopback port) to avoid
// colliding with concurrent direct-lan channels on port 8789; manual forward keeps 8789.
import { LINK_PATH, classifyHostScope } from '../../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  SshTunnelBridge,
  extractSshHostname,
  normalizePort,
  normalizeWsServerUrl,
  probeSsh,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from '../phone-transports.js'

export function createSshProvider({
  probeSshFn,
  spawnFn,
  sshReadyGraceMs,
  fetchFn,
} = {}) {
  return {
    type: 'builtin:ssh',
    name: 'SSH tunnel',
    description: 'Direct encrypted link over a managed reverse SSH tunnel or manual SSH port forward',
    defaultScope: 'loopback',
    defaultPriority: 30,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    fields: [
      { key: 'managed', label: 'Managed reverse tunnel', type: 'boolean', default: false },
      { key: 'target', label: 'SSH target', type: 'text', default: '', placeholder: 'user@server' },
      { key: 'sshPort', label: 'SSH port', type: 'number', default: DEFAULT_SSH_PORT, advanced: true },
      { key: 'identityFile', label: 'Identity file', type: 'text', default: '', advanced: true },
      {
        key: 'remoteBind',
        label: 'Remote bind',
        type: 'select',
        default: '127.0.0.1',
        options: [
          ['127.0.0.1', 'Loopback (127.0.0.1)'],
          ['0.0.0.0', 'All interfaces (0.0.0.0)'],
        ],
        advanced: true,
      },
      { key: 'remotePort', label: 'Remote port', type: 'number', default: DEFAULT_SSH_REMOTE_PORT, advanced: true },
      { key: 'localPort', label: 'Local port', type: 'number', default: 0, hint: '0 selects a free loopback port in managed mode (manual forwarding defaults to 8789)', advanced: true },
      { key: 'publicUrl', label: 'Public address', type: 'url', default: '' },
    ],

    validateConfig(raw = {}) {
      const managed = raw?.managed === true
      const target = validateSshTarget(raw?.target)
      const sshPort = normalizePort(raw?.sshPort, DEFAULT_SSH_PORT, { min: 1, max: 65535 })
      const identityFile = validateIdentityFile(raw?.identityFile)
      const remoteBind = raw?.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
      const remotePort = normalizePort(raw?.remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
      // Managed reverse tunnels proxy over loopback and default to ephemeral port 0 so they
      // never collide with concurrent direct-lan listeners on 8789. Manual forwarding needs a
      // concrete local port, so 0/empty falls back to DEFAULT_DIRECT_PORT (8789).
      const defaultLocalPort = managed ? 0 : DEFAULT_DIRECT_PORT
      const rawLocalPort = !managed && (raw?.localPort === undefined || raw?.localPort === '' || Number(raw?.localPort) === 0)
        ? DEFAULT_DIRECT_PORT
        : raw?.localPort
      const localPort = normalizePort(rawLocalPort, defaultLocalPort, { min: 1024, max: 65535, allowZero: true })
      const publicUrl = raw?.publicUrl !== undefined ? normalizeWsServerUrl(raw.publicUrl) : ''
      return { managed, target, sshPort, identityFile, remoteBind, remotePort, localPort, publicUrl }
    },

    async probe() {
      const info = await (probeSshFn ?? probeSsh)()
      return {
        available: info.available === true,
        detail: info.version ?? 'OpenSSH not found',
        meta: info,
      }
    },

    create(ctx, config) {
      let state = 'off'
      let error
      let retryable = false
      let listener = null
      let bridge = null
      let stopped = false
      const listeners = new Set()
      const notify = () => {
        for (const fn of Array.from(listeners)) {
          try { fn() } catch {}
        }
      }

      const resolveEndpointUrl = () => {
        if (config.publicUrl) return config.publicUrl
        if (config.managed) {
          if (config.remoteBind === '0.0.0.0') {
            const host = extractSshHostname(config.target)
            return host ? `ws://${host}:${config.remotePort}${LINK_PATH}` : ''
          }
          // Loopback reverse tunnel requires a TLS reverse proxy (or explicit publicUrl)
          // to be reachable from a phone; never emit an unreachable 127.0.0.1 address.
          return ''
        }
        const port = listener?.port ?? config.localPort
        return port > 0 ? `ws://127.0.0.1:${port}${LINK_PATH}` : ''
      }

      let startPromise = null
      let activeStopPromise = null

      return {
        start(signal) {
          stopped = false
          retryable = false
          if (config.managed && !config.target) {
            state = 'offline'
            error = 'Enter an SSH target (e.g. user@server) for the reverse tunnel'
            notify()
            return Promise.resolve()
          }
          state = 'connecting'
          error = undefined
          notify()

          const run = (async () => {
            let createdListener = null
            let createdBridge = null
            try {
              createdListener = await ctx.createLocalDirectListener({
                host: '127.0.0.1',
                port: config.localPort,
              })
              if (stopped || signal?.aborted) {
                await createdListener.stop().catch(() => {})
                return
              }
              listener = createdListener

              if (!config.managed) {
                state = 'online'
                error = undefined
                notify()
                return
              }

              createdBridge = new SshTunnelBridge({
                target: config.target,
                sshPort: config.sshPort,
                identityFile: config.identityFile,
                remoteBind: config.remoteBind,
                remotePort: config.remotePort,
                localPort: createdListener.port,
                ...(spawnFn ? { spawnFn } : {}),
                ...(sshReadyGraceMs !== undefined ? { readyGraceMs: sshReadyGraceMs } : {}),
                onStatus: (nextStatus) => {
                  if (stopped || signal?.aborted || bridge !== createdBridge) return
                  state = nextStatus === 'stopped' ? 'off' : nextStatus
                  error = createdBridge.error
                  notify()
                },
              })
              bridge = createdBridge
              createdBridge.start()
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
          return [{
            label: 'SSH tunnel',
            driver: 'ws-link',
            scope: classifyHostScope(url),
            dial: { driver: 'ws-link', url },
            capabilities: { binary: true },
          }]
        },

        onChange(fn) {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },

        async test() {
          if (config.publicUrl) {
            return await testRelayServer(config.publicUrl, { fetchFn: fetchFn ?? fetch })
          }
          const info = await (probeSshFn ?? probeSsh)()
          if (!info.available) return { ok: false, error: 'OpenSSH client not found' }
          if (config.managed && !config.target) {
            return { ok: false, error: 'Enter an SSH target (e.g. user@server) first' }
          }
          return { ok: true, message: info.version || 'OpenSSH ready' }
        },
      }
    },
  }
}
