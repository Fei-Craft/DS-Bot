// Native Chromium/Chrome/Edge process launcher over raw CDP (zero playwright-core dependency).
// Reuses DS Bot's IP-pinned SSRF guard proxy (`proxy.js`), URL safety checks (`url-safety.js`),
// and cross-platform executable discovery (`executable.js`).
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBrowserLaunchCandidates } from '../executable.js'
import { createBrowserGuardProxy, detectOsSystemProxy, hasEnvProxy } from '../proxy.js'
import { hostResolvesToMetadata, isMetadataBrowserHost, safeBrowserRequestUrl } from '../url-safety.js'
import { BROWSER_ERROR_CODES, BrowserEngineError, redactSensitiveText } from './errors.js'
import { CdpTransport } from './transport.js'
import { CdpGateway } from './gateway.js'

const LAUNCH_TIMEOUT_MS = 20_000
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i

const STEALTH_AND_KEEPALIVE_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-component-update',
  '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
  '--disable-ipc-flooding-protection',
  '--metrics-recording-only',
  '--password-store=basic',
  '--use-mock-keychain',
]

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 3_000,
        windowsHide: true,
      })
    } catch {}
    try { child.kill('SIGKILL') } catch {}
    return
  }
  try { process.kill(-child.pid, 'SIGTERM') } catch {}
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }, 800).unref?.()
}

function isHeadlessShellBinary(executablePath) {
  const base = String(executablePath ?? '').toLowerCase()
  return base.includes('headless_shell') || base.includes('chrome-headless-shell')
}

function buildLaunchArgs({ executablePath, userDataDir, headless, proxyUrl, proxyBypass, extraArgs = [] }) {
  const args = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,860',
    ...STEALTH_AND_KEEPALIVE_ARGS,
  ]
  if (headless) {
    if (!isHeadlessShellBinary(executablePath)) {
      args.push('--headless=new')
    }
    if (process.platform === 'linux') {
      args.push('--disable-gpu', '--disable-dev-shm-usage')
    }
  }
  if (proxyUrl) {
    args.push(`--proxy-server=${proxyUrl}`)
    args.push(`--proxy-bypass-list=${proxyBypass || '<-loopback>,localhost,.localhost,127.0.0.1,[::1]'}`)
  }
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    args.push('--no-sandbox')
  }
  for (const arg of extraArgs) args.push(arg)
  args.push('about:blank')
  return args
}

function spawnCandidate({ executablePath, userDataDir, headless, proxyUrl, proxyBypass, extraArgs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted')))
      return
    }
    const args = buildLaunchArgs({ executablePath, userDataDir, headless, proxyUrl, proxyBypass, extraArgs })
    const child = spawn(executablePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: Boolean(headless),
    })

    let settled = false
    let stderrBuf = ''
    let onAbort
    const cleanup = () => {
      clearTimeout(timer)
      child.stderr?.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
    }
    const finishResolve = (wsUrl) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ child, wsUrl })
    }
    const finishReject = (err) => {
      if (settled) return
      settled = true
      cleanup()
      killProcessTree(child)
      reject(err)
    }

    const onData = chunk => {
      stderrBuf += chunk.toString('utf8')
      if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-16_384)
      const match = DEVTOOLS_WS_RE.exec(stderrBuf)
      if (match) finishResolve(match[1])
    }
    const onError = err => {
      finishReject(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `Failed to spawn browser ${executablePath}: ${redactSensitiveText(err.message)}`,
        { retryability: 'transient', cause: err },
      ))
    }
    const onExit = (code, sig) => {
      const tail = redactSensitiveText(stderrBuf.trim().slice(-400))
      finishReject(new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `Browser process exited before CDP ready (code=${code}, signal=${sig})${tail ? `: ${tail}` : ''}`,
        { retryability: 'transient' },
      ))
    }
    const timer = setTimeout(() => {
      finishReject(new BrowserEngineError(
        BROWSER_ERROR_CODES.CDP_TIMEOUT,
        `Timed out waiting ${LAUNCH_TIMEOUT_MS}ms for browser CDP WebSocket.`,
        { retryability: 'transient' },
      ))
    }, LAUNCH_TIMEOUT_MS)
    timer.unref?.()

    if (signal) {
      onAbort = () => finishReject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted')))
      signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stderr?.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

const WS_GUARD_PATH = '/__dsb_internal_ws_guard__'
const WS_GUARD_INIT_SCRIPT = `(() => {
  const NativeWS = globalThis.WebSocket;
  if (typeof NativeWS !== 'function') return;
  const isMeta = (h) => {
    const s = String(h || '').toLowerCase().replace(/^\\[|\\]$/g, '');
    return s === '169.254.169.254' || s === '::ffff:169.254.169.254' || s === '::ffff:a9fe:a9fe'
      || s === 'fd00:ec2::254' || s === 'metadata.google.internal' || s === 'metadata' || s.endsWith('.metadata.google.internal');
  };
  const isLoopback = (h) => {
    const s = String(h || '').toLowerCase().replace(/^\\[|\\]$/g, '');
    return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s.endsWith('.localhost');
  };
  function GuardedWebSocket(url, protocols) {
    let parsed;
    try { parsed = new URL(String(url), globalThis.location && globalThis.location.href); } catch { return new NativeWS(url, protocols); }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return new NativeWS(url, protocols);
    if (isLoopback(parsed.hostname)) return new NativeWS(url, protocols);
    const target = new EventTarget();
    let state = 0;
    let real = null;
    let closedEarly = false;
    const proxy = {
      get readyState() { return real ? real.readyState : state; },
      get url() { return real ? real.url : parsed.href; },
      get protocol() { return real ? real.protocol : ''; },
      get extensions() { return real ? real.extensions : ''; },
      get bufferedAmount() { return real ? real.bufferedAmount : 0; },
      get binaryType() { return real ? real.binaryType : 'blob'; },
      set binaryType(v) { if (real) real.binaryType = v; },
      onopen: null, onmessage: null, onerror: null, onclose: null,
      send(d) { if (real) real.send(d); },
      close(code, reason) { closedEarly = true; if (real) real.close(code, reason); else state = 3; },
      addEventListener: (...a) => (real ? real.addEventListener(...a) : target.addEventListener(...a)),
      removeEventListener: (...a) => (real ? real.removeEventListener(...a) : target.removeEventListener(...a)),
      dispatchEvent: (e) => (real ? real.dispatchEvent(e) : target.dispatchEvent(e)),
    };
    const block = () => {
      state = 3;
      setTimeout(() => {
        const ev = new CloseEvent('close', { code: 1008, reason: 'Blocked', wasClean: true });
        try { if (typeof proxy.onclose === 'function') proxy.onclose(ev); } catch {}
        target.dispatchEvent(ev);
      }, 0);
    };
    if (isMeta(parsed.hostname)) { block(); return proxy; }
    const base = (globalThis.location && (globalThis.location.protocol === 'http:' || globalThis.location.protocol === 'https:'))
      ? globalThis.location.origin
      : null;
    if (!base) return new NativeWS(url, protocols);
    fetch(base + '${WS_GUARD_PATH}?u=' + encodeURIComponent(parsed.href))
      .then(r => r.text())
      .then(verdict => {
        if (closedEarly) return;
        if (verdict !== 'allow') { block(); return; }
        real = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
        real.onopen = e => { if (typeof proxy.onopen === 'function') proxy.onopen(e); target.dispatchEvent(new Event('open')); };
        real.onmessage = e => { if (typeof proxy.onmessage === 'function') proxy.onmessage(e); target.dispatchEvent(new MessageEvent('message', { data: e.data, origin: e.origin })); };
        real.onerror = e => { if (typeof proxy.onerror === 'function') proxy.onerror(e); target.dispatchEvent(new Event('error')); };
        real.onclose = e => { if (typeof proxy.onclose === 'function') proxy.onclose(e); target.dispatchEvent(new CloseEvent('close', { code: e.code, reason: e.reason, wasClean: e.wasClean })); };
      })
      .catch(() => { if (!closedEarly) block(); });
    return proxy;
  }
  GuardedWebSocket.CONNECTING = 0; GuardedWebSocket.OPEN = 1; GuardedWebSocket.CLOSING = 2; GuardedWebSocket.CLOSED = 3;
  GuardedWebSocket.prototype = NativeWS.prototype;
  globalThis.WebSocket = GuardedWebSocket;
})();`

/**
 * Install CDP Fetch + WebSocket SSRF metadata guard onto a gateway session.
 * Covers both navigation and subresource requests, including pac-only enterprise environments.
 */
export function installCdpNavigationGuard(gateway, { dnsLookup, pacOnly = false } = {}) {
  const isAllowed = async (rawUrl, { navigation = false } = {}) => {
    if (!safeBrowserRequestUrl(rawUrl, { navigation })) return false
    if (/^(?:https?|wss?):/i.test(rawUrl)) {
      let host = ''
      try { host = new URL(rawUrl).hostname } catch { return false }
      if (isMetadataBrowserHost(host)) return false
      if (await hostResolvesToMetadata(host, dnsLookup)) return false
    }
    return true
  }

  const onPaused = async (evt) => {
    const { requestId, request, resourceType, sessionId } = evt
    if (!requestId || !sessionId) return
    const reqUrl = String(request?.url ?? '')
    if (reqUrl.includes(`${WS_GUARD_PATH}?u=`)) {
      let verdict = 'block'
      try {
        const parsed = new URL(reqUrl)
        if (parsed.pathname === WS_GUARD_PATH) {
          const targetWsUrl = parsed.searchParams.get('u') ?? ''
          if (await isAllowed(targetWsUrl, { navigation: false })) verdict = 'allow'
        }
      } catch {
        verdict = 'block'
      }
      await gateway.transport.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }],
        body: Buffer.from(verdict, 'utf8').toString('base64'),
      }, { sessionId }).catch(() => {})
      return
    }
    const navigation = resourceType === 'Document'
    const ok = await isAllowed(reqUrl, { navigation }).catch(() => false)
    if (ok) {
      await gateway.transport.send('Fetch.continueRequest', { requestId }, { sessionId }).catch(() => {})
    } else {
      await gateway.transport.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, { sessionId }).catch(() => {})
    }
  }

  const onWebSocketCreated = async (evt) => {
    if (!pacOnly) return
    const url = evt?.url ?? ''
    if (!url) return
    const ok = await isAllowed(url, { navigation: false }).catch(() => false)
    if (!ok && evt.targetId) {
      // Fail-closed: if a page in pac-only mode attempts a WS connection to a metadata host,
      // navigate that page to about:blank immediately to sever the handshake.
      await gateway.transport.send('Page.navigate', { url: 'about:blank' }, { sessionId: evt.sessionId }).catch(() => {})
    }
  }

  gateway.on('Fetch.requestPaused', onPaused)
  gateway.on('Network.webSocketCreated', onWebSocketCreated)

  gateway.setNavigationGuard(async (_record, sessionId) => {
    await Promise.all([
      gateway.transport.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      }, { sessionId }).catch(() => {}),
      gateway.transport.send('Page.addScriptToEvaluateOnNewDocument', {
        source: WS_GUARD_INIT_SCRIPT,
      }, { sessionId }).catch(() => {}),
    ])
  })

  return () => {
    gateway.off('Fetch.requestPaused', onPaused)
    gateway.off('Network.webSocketCreated', onWebSocketCreated)
    gateway.setNavigationGuard(null)
  }
}

const CDP_DISCOVERY_TIMEOUT_MS = 10_000

async function resolveCdpWebSocketUrl(rawUrl, { signal } = {}) {
  const input = String(rawUrl ?? '').trim()
  if (/^wss?:\/\//i.test(input)) return input
  if (!/^https?:\/\//i.test(input)) {
    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      `Invalid CDP endpoint URL: ${redactSensitiveText(input)}`,
      { retryability: 'permanent' },
    )
  }
  const versionUrl = `${input.replace(/\/+$/, '')}/json/version`
  const ac = new AbortController()
  let onAbort
  if (signal) {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'))
    }
    onAbort = () => ac.abort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => ac.abort(new BrowserEngineError(
    BROWSER_ERROR_CODES.CDP_TIMEOUT,
    `Timed out resolving CDP version endpoint ${redactSensitiveText(versionUrl)}`,
    { retryability: 'transient' },
  )), CDP_DISCOVERY_TIMEOUT_MS)
  timer.unref?.()
  try {
    const res = await fetch(versionUrl, { signal: ac.signal })
    if (!res.ok) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        `CDP /json/version returned HTTP ${res.status}`,
        { retryability: 'transient' },
      )
    }
    const payload = await res.json()
    const ws = typeof payload?.webSocketDebuggerUrl === 'string' ? payload.webSocketDebuggerUrl.trim() : ''
    if (!/^wss?:\/\//i.test(ws)) {
      throw new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        'CDP /json/version did not return a valid webSocketDebuggerUrl.',
        { retryability: 'transient' },
      )
    }
    return ws
  } catch (err) {
    if (err instanceof BrowserEngineError) throw err
    if (signal?.aborted) throw err
    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      `Failed to discover CDP WebSocket endpoint: ${redactSensitiveText(err?.message ?? String(err))}`,
      { retryability: 'transient', cause: err },
    )
  } finally {
    clearTimeout(timer)
    if (onAbort && signal) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Connect to an existing CDP WebSocket or HTTP discovery endpoint (such as Electron `BotViews`)
 * with full controlled CDP gateway protection and zero `Runtime.enable`.
 */
export async function connectNativeCdp({
  wsUrl,
  getOwnership,
  allowCookieReads = false,
  allowExtensionTargets = false,
  signal,
}) {
  const targetWsUrl = await resolveCdpWebSocketUrl(wsUrl, { signal })
  const transport = new CdpTransport()
  await transport.connect(targetWsUrl, { signal })
  const gateway = new CdpGateway(transport, {
    allowCookieReads,
    allowExtensionTargets,
    getOwnership,
  })
  await gateway.initialize()
  return {
    transport,
    gateway,
    isExternalEndpoint: true,
    async close() {
      await transport.close().catch(() => {})
    },
  }
}

/**
 * Launch a standalone persistent Chromium/Chrome/Edge process and attach our native CDP gateway.
 */
export async function launchNativeBrowser({
  userDataDir,
  downloadDir,
  headless = true,
  executablePath,
  preferSystemBrowser = false,
  extraArgs = [],
  dnsLookup,
  detectSystemProxy = detectOsSystemProxy,
  upstreamResolver,
  getOwnership,
  allowCookieReads = false,
  allowExtensionTargets = false,
  signal,
} = {}) {
  const resolved = resolveBrowserLaunchCandidates({
    executablePath,
    headless,
    preferSystemBrowser,
  })
  if (!resolved.ok) {
    throw new BrowserEngineError(
      BROWSER_ERROR_CODES.TARGET_CLOSED,
      resolved.reason || 'No Chromium-family browser binary was found.',
      { retryability: 'permanent' },
    )
  }

  let ephemeralDir = null
  const profileDir = userDataDir || (ephemeralDir = await mkdtemp(join(tmpdir(), 'dsb-cdp-profile-')))
  await mkdir(profileDir, { recursive: true })

  const envHasProxy = hasEnvProxy(process.env)
  const osProxy = (!envHasProxy && !upstreamResolver)
    ? await detectSystemProxy().catch(() => ({ kind: 'none' }))
    : null
  const pacOnly = osProxy?.kind === 'pac-only'

  let guardProxy = null
  if (!pacOnly) {
    guardProxy = await createBrowserGuardProxy({
      dnsLookup,
      upstreamResolver,
      ...(envHasProxy || upstreamResolver ? {} : { detectSystemProxy }),
    })
  }

  let launched = null
  let usedHeadless = Boolean(headless)
  let lastErr = null
  try {
    for (const candidate of resolved.candidates) {
      if (!candidate.executablePath) continue
      try {
        launched = await spawnCandidate({
          executablePath: candidate.executablePath,
          userDataDir: profileDir,
          headless: candidate.headless,
          proxyUrl: guardProxy?.proxy?.server,
          proxyBypass: guardProxy?.proxy?.bypass,
          extraArgs,
          signal,
        })
        usedHeadless = Boolean(candidate.headless)
        break
      } catch (err) {
        lastErr = err
        if (signal?.aborted) throw err
      }
    }
    if (!launched) {
      throw lastErr ?? new BrowserEngineError(
        BROWSER_ERROR_CODES.TARGET_CLOSED,
        'Failed to start any local Chromium-family browser.',
        { retryability: 'transient' },
      )
    }

    const transport = new CdpTransport()
    await transport.connect(launched.wsUrl, { signal })
    const gateway = new CdpGateway(transport, {
      allowCookieReads,
      allowExtensionTargets,
      getOwnership,
    })

    const disposeNavGuard = installCdpNavigationGuard(gateway, { dnsLookup, pacOnly })
    await gateway.initialize()

    if (downloadDir) {
      await mkdir(downloadDir, { recursive: true }).catch(() => {})
      await transport.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: downloadDir,
        eventsEnabled: true,
      }).catch(() => {})
    }

    let closed = false
    const onChildExit = () => {
      if (!closed) void transport.close().catch(() => {})
    }
    launched.child.once('exit', onChildExit)

    return {
      child: launched.child,
      wsUrl: launched.wsUrl,
      headless: usedHeadless,
      transport,
      gateway,
      isExternalEndpoint: false,
      async close() {
        if (closed) return
        closed = true
        launched.child.off('exit', onChildExit)
        disposeNavGuard()
        const exitWait = launched.child.exitCode !== null || launched.child.signalCode !== null
          ? Promise.resolve()
          : new Promise(resolve => {
            const done = () => { clearTimeout(t); launched.child.off('exit', done); resolve() }
            const t = setTimeout(done, 1_500)
            t.unref?.()
            launched.child.once('exit', done)
          })
        await transport.send('Browser.close', {}, { timeoutMs: 2_000 }).catch(() => {})
        await transport.close().catch(() => {})
        killProcessTree(launched.child)
        await exitWait
        await guardProxy?.close?.().catch(() => {})
        if (ephemeralDir) await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {})
      },
    }
  } catch (err) {
    if (launched?.child) killProcessTree(launched.child)
    await guardProxy?.close?.().catch(() => {})
    if (ephemeralDir) await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}
