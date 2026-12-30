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

export const WS_GUARD_PATH = '/__dsb_internal_ws_guard__'

export function createWsGuardInitScript({ allowLoopback = true, hasGuardProxy = false } = {}) {
  const allowLoopbackLiteral = allowLoopback ? 'true' : 'false'
  const hasGuardProxyLiteral = hasGuardProxy ? 'true' : 'false'
  return `(() => {
  const NativeWS = globalThis.WebSocket;
  if (typeof NativeWS !== 'function' || NativeWS.__dsbGuarded) return;
  const NativeString = globalThis.String;
  const NativeArrayIsArray = Array.isArray;
  const NativeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
  const NativeURL = globalThis.URL;
  const NativeCloseEvent = globalThis.CloseEvent;
  const NativePromiseThen = Promise.prototype.then;
  const NativePromiseResolve = Promise.resolve.bind(Promise);
  const NativeResponseText = typeof Response === 'function' ? Response.prototype.text : null;
  const nativeEncodeURI = globalThis.encodeURIComponent;
  const rawSetTimeout = typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout.bind(globalThis) : null;
  const nativeSetTimeout = (fn, delay) => {
    if (rawSetTimeout) return rawSetTimeout(fn, delay);
    if (typeof globalThis.setTimeout === 'function') return globalThis.setTimeout(fn, delay);
    FunctionCall.call(NativePromiseThen, NativePromiseResolve(), fn);
    return 0;
  };
  const FunctionCall = Function.prototype.call;
  const ObjectCreate = Object.create;
  const ObjectDefineProperties = Object.defineProperties;
  const ObjectDefineProperty = Object.defineProperty;
  const NativeAddEventListener = typeof globalThis.addEventListener === 'function' ? globalThis.addEventListener.bind(globalThis) : null;
  const NativeRemoveEventListener = typeof globalThis.removeEventListener === 'function' ? globalThis.removeEventListener.bind(globalThis) : null;
  const ALLOW_LOOPBACK = ${allowLoopbackLiteral};
  const HAS_GUARD_PROXY = ${hasGuardProxyLiteral};

  const isMetaV4 = (a, b, c, d) =>
    (a === 169 && b === 254)
    || (a === 168 && b === 63 && c === 129 && d === 16)
    || (a === 100 && b === 100 && c === 100 && d === 200);

  const parseIpv6Bytes = (bare) => {
    if (!bare || bare.indexOf(':') === -1) return null;
    const pieces = bare.split('::');
    if (pieces.length > 2) return null;
    const expand = (part) => {
      if (!part) return [];
      const tokens = part.split(':');
      const words = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok) return null;
        if (tok.indexOf('.') !== -1) {
          const octs = tok.split('.');
          if (octs.length !== 4) return null;
          const nums = [];
          for (let j = 0; j < 4; j += 1) {
            const n = Number(octs[j]);
            if (!Number.isInteger(n) || n < 0 || n > 255) return null;
            nums.push(n);
          }
          words.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]);
        } else {
          const w = parseInt(tok, 16);
          if (!Number.isInteger(w) || w < 0 || w > 0xffff) return null;
          words.push(w);
        }
      }
      return words;
    };
    const left = expand(pieces[0]);
    const right = pieces.length === 2 ? expand(pieces[1]) : [];
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (pieces.length === 1 && missing !== 0)) return null;
    const words = left.concat(new Array(missing).fill(0), right);
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 8; i += 1) {
      bytes[i * 2] = (words[i] >> 8) & 0xff;
      bytes[i * 2 + 1] = words[i] & 0xff;
    }
    return bytes;
  };

  // Mirrors ds-bot/src/host/browser/url-safety.js isMetadataBrowserHost() completely.
  const isMeta = (h) => {
    const s = String(h || '').trim().toLowerCase().replace(/^\\[|\\]$/g, '').replace(/%.*$/, '').replace(/\\.$/, '');
    if (!s) return true;
    if (s === 'metadata.google.internal' || s === 'metadata' || s.endsWith('.metadata.google.internal')) return true;
    const v4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(s);
    if (v4) return isMetaV4(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
    const b = parseIpv6Bytes(s);
    if (!b) return false;
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;
    if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2
      && b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0
      && b[8] === 0 && b[9] === 0 && b[10] === 0 && b[11] === 0
      && b[12] === 0 && b[13] === 0 && b[14] === 0x02 && b[15] === 0x54) return true;
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x00
      && b[6] === 0 && b[7] === 0 && b[8] === 0 && b[9] === 0 && b[10] === 0 && b[11] === 0) {
      return isMetaV4(b[12], b[13], b[14], b[15]);
    }
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) {
      if (b[8] === 0) {
        if (isMetaV4(b[6], b[7], b[9], b[10]) || isMetaV4(b[7], b[9], b[10], b[11]) || isMetaV4(b[9], b[10], b[11], b[12])) return true;
      }
      return isMetaV4(b[12], b[13], b[14], b[15]);
    }
    let first8Zero = true;
    for (let i = 0; i < 8; i += 1) { if (b[i] !== 0) { first8Zero = false; break; } }
    if (!first8Zero) return false;
    const isMapped = b[8] === 0 && b[9] === 0 && b[10] === 0xff && b[11] === 0xff;
    const isCompat = b[8] === 0 && b[9] === 0 && b[10] === 0 && b[11] === 0;
    const isSiit = b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0;
    return (isMapped || isCompat || isSiit) ? isMetaV4(b[12], b[13], b[14], b[15]) : false;
  };
  const isLoopback = (h) => {
    const s = String(h || '').toLowerCase().replace(/^\\[|\\]$/g, '').replace(/\\.$/, '');
    return s === '127.0.0.1' || s === 'localhost' || s === '::1' || s.endsWith('.localhost');
  };
  function GuardedWebSocket(url, protocols) {
    // Coerce url and protocols strictly ONCE to prevent stateful toString() TOCTOU bypasses.
    const rawUrl = NativeString(url);
    let safeProtocols;
    if (protocols !== undefined) {
      if (NativeArrayIsArray(protocols)) {
        safeProtocols = [];
        for (let i = 0; i < protocols.length; i += 1) safeProtocols.push(NativeString(protocols[i]));
      } else {
        safeProtocols = NativeString(protocols);
      }
    }
    let parsed;
    try {
      parsed = new NativeURL(rawUrl, globalThis.location && globalThis.location.href);
    } catch {
      return safeProtocols !== undefined ? new NativeWS(rawUrl, safeProtocols) : new NativeWS(rawUrl);
    }
    // WHATWG WebSocket spec upgrades http:/https: and relative URLs to ws:/wss:.
    let proto = parsed.protocol;
    if (proto === 'http:') proto = 'ws:';
    else if (proto === 'https:') proto = 'wss:';
    if (proto !== 'ws:' && proto !== 'wss:') {
      return safeProtocols !== undefined ? new NativeWS(rawUrl, safeProtocols) : new NativeWS(rawUrl);
    }
    const normalizedHref = proto + parsed.href.slice(parsed.protocol.length);
    if (ALLOW_LOOPBACK && isLoopback(parsed.hostname)) {
      return safeProtocols !== undefined ? new NativeWS(normalizedHref, safeProtocols) : new NativeWS(normalizedHref);
    }

    const pendingListeners = [];
    let state = 0;
    let real = null;
    let closedEarly = false;
    let pendingBinaryType = 'blob';
    let onopen = null;
    let onmessage = null;
    let onerror = null;
    let onclose = null;

    const captureOf = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));

    const proxy = ObjectCreate(GuardedWebSocket.prototype);
    ObjectDefineProperties(proxy, {
      readyState: { get() { return real ? real.readyState : state; }, enumerable: true },
      url: { get() { return real ? real.url : normalizedHref; }, enumerable: true },
      protocol: { get() { return real ? real.protocol : ''; }, enumerable: true },
      extensions: { get() { return real ? real.extensions : ''; }, enumerable: true },
      bufferedAmount: { get() { return real ? real.bufferedAmount : 0; }, enumerable: true },
      binaryType: {
        get() { return real ? real.binaryType : pendingBinaryType; },
        set(v) {
          if (v === 'blob' || v === 'arraybuffer') {
            pendingBinaryType = v;
            if (real) real.binaryType = v;
          }
        },
        enumerable: true,
      },
      onopen: { get() { return onopen; }, set(v) { onopen = typeof v === 'function' ? v : null; }, enumerable: true },
      onmessage: { get() { return onmessage; }, set(v) { onmessage = typeof v === 'function' ? v : null; }, enumerable: true },
      onerror: { get() { return onerror; }, set(v) { onerror = typeof v === 'function' ? v : null; }, enumerable: true },
      onclose: { get() { return onclose; }, set(v) { onclose = typeof v === 'function' ? v : null; }, enumerable: true },
      send: { value(d) { if (real) real.send(d); }, enumerable: true },
      close: { value(code, reason) { closedEarly = true; if (real) real.close(code, reason); else state = 3; }, enumerable: true },
      addEventListener: {
        value(type, listener, options) {
          if (real) { real.addEventListener(type, listener, options); return; }
          if (typeof listener !== 'function' && (!listener || typeof listener.handleEvent !== 'function')) return;
          const cap = captureOf(options);
          for (let i = 0; i < pendingListeners.length; i += 1) {
            const p = pendingListeners[i];
            if (p.type === type && p.listener === listener && p.capture === cap) return;
          }
          pendingListeners.push({ type, listener, options, capture: cap });
        },
        enumerable: true,
      },
      removeEventListener: {
        value(type, listener, options) {
          if (real) { real.removeEventListener(type, listener, options); return; }
          const cap = captureOf(options);
          for (let i = pendingListeners.length - 1; i >= 0; i -= 1) {
            const p = pendingListeners[i];
            if (p.type === type && p.listener === listener && p.capture === cap) pendingListeners.splice(i, 1);
          }
        },
        enumerable: true,
      },
      dispatchEvent: {
        value(e) { return real ? real.dispatchEvent(e) : false; },
        enumerable: true,
      },
    });

    const openReal = () => {
      if (closedEarly) return;
      real = safeProtocols !== undefined ? new NativeWS(normalizedHref, safeProtocols) : new NativeWS(normalizedHref);
      real.binaryType = pendingBinaryType;
      real.onopen = (e) => { if (onopen) onopen.call(proxy, e); };
      real.onmessage = (e) => { if (onmessage) onmessage.call(proxy, e); };
      real.onerror = (e) => { if (onerror) onerror.call(proxy, e); };
      real.onclose = (e) => { if (onclose) onclose.call(proxy, e); };
      for (let i = 0; i < pendingListeners.length; i += 1) {
        const p = pendingListeners[i];
        real.addEventListener(p.type, p.listener, p.options);
      }
      pendingListeners.length = 0;
    };

    const block = () => {
      state = 3;
      nativeSetTimeout(() => {
        const ev = new NativeCloseEvent('close', { code: 1008, reason: 'Blocked', wasClean: true });
        try {
          ObjectDefineProperty(ev, 'target', { value: proxy, configurable: true });
          ObjectDefineProperty(ev, 'currentTarget', { value: proxy, configurable: true });
        } catch {}
        try { if (onclose) onclose.call(proxy, ev); } catch {}
        const listenersCopy = pendingListeners.slice();
        pendingListeners.length = 0;
        for (let i = 0; i < listenersCopy.length; i += 1) {
          const p = listenersCopy[i];
          if (p.type !== 'close') continue;
          try {
            if (typeof p.listener === 'function') p.listener.call(proxy, ev);
            else if (p.listener && typeof p.listener.handleEvent === 'function') p.listener.handleEvent(ev);
          } catch {}
        }
      }, 0);
    };

    if (isMeta(parsed.hostname)) { block(); return proxy; }

    const locProto = globalThis.location ? globalThis.location.protocol : '';
    const isWorker = typeof WorkerGlobalScope === 'function' && globalThis instanceof WorkerGlobalScope;
    const base = (locProto === 'http:' || locProto === 'https:')
      ? globalThis.location.origin
      : (isWorker && locProto === 'blob:' && typeof globalThis.origin === 'string' && (globalThis.origin.startsWith('http://') || globalThis.origin.startsWith('https://')))
        ? globalThis.origin
        : null;
    // Fail-closed for non-http(s) document origins (about:blank, about:srcdoc, data:, blob:).
    if (!base || !NativeFetch || !NativeResponseText) { block(); return proxy; }

    const guardUrl = base + '${WS_GUARD_PATH}?u=' + nativeEncodeURI(normalizedHref);
    let cspBlocked = false;
    let onCspViolation = null;
    if (HAS_GUARD_PROXY && NativeAddEventListener && NativeRemoveEventListener) {
      onCspViolation = (ev) => {
        if (!ev || ev.isTrusted !== true) return;
        const dir = String(ev.effectiveDirective || ev.violatedDirective || '');
        const uri = String(ev.blockedURI || '');
        if (dir.indexOf('connect-src') !== -1 && (uri.indexOf('${WS_GUARD_PATH}') !== -1 || uri === base || uri === base + '/')) {
          cspBlocked = true;
        }
      };
      NativeAddEventListener('securitypolicyviolation', onCspViolation, true);
    }
    const clearCspListener = () => {
      if (onCspViolation && NativeRemoveEventListener) {
        NativeRemoveEventListener('securitypolicyviolation', onCspViolation, true);
        onCspViolation = null;
      }
    };

    const guardReq = NativeFetch(guardUrl);
    const textPromise = FunctionCall.call(NativePromiseThen, guardReq, (r) => FunctionCall.call(NativeResponseText, r));
    FunctionCall.call(
      NativePromiseThen,
      textPromise,
      (verdict) => {
        clearCspListener();
        if (closedEarly) return;
        if (verdict !== 'allow') { block(); return; }
        openReal();
      },
      () => {
        // Blink dispatches SecurityPolicyViolationEvent as a queued macrotask that can arrive
        // right after fetch()'s rejection microtask; wait one short macrotask when guardProxy
        // is active before deciding whether the failure was a trusted connect-src CSP block.
        const finishReject = () => {
          clearCspListener();
          if (closedEarly) return;
          if (HAS_GUARD_PROXY && cspBlocked) { openReal(); return; }
          block();
        };
        if (HAS_GUARD_PROXY && !cspBlocked) {
          nativeSetTimeout(finishReject, 15);
          return;
        }
        finishReject();
      },
    );
    return proxy;
  }
  GuardedWebSocket.CONNECTING = 0; GuardedWebSocket.OPEN = 1; GuardedWebSocket.CLOSING = 2; GuardedWebSocket.CLOSED = 3;
  GuardedWebSocket.prototype = NativeWS.prototype;
  GuardedWebSocket.__dsbGuarded = true;
  globalThis.WebSocket = GuardedWebSocket;
})();`
}

export const WS_GUARD_INIT_SCRIPT = createWsGuardInitScript()

/**
 * Install CDP Fetch + WebSocket SSRF metadata guard onto a gateway session.
 * Uses browser-level Fetch.enable when supported (covering pages, OOPIFs, Dedicated Workers,
 * SharedWorkers, and ServiceWorkers) and falls back to per-session Fetch + worker guards.
 */
export function installCdpNavigationGuard(gateway, { dnsLookup, pacOnly = false, hasGuardProxy = !pacOnly } = {}) {
  const wsGuardScript = createWsGuardInitScript({ allowLoopback: true, hasGuardProxy })
  let browserFetchEnabled = false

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
    if (!requestId) return
    const sendOpts = sessionId ? { sessionId } : {}
    const reqUrl = String(request?.url ?? '')
    let parsedGuardUrl = null
    if (reqUrl.includes(WS_GUARD_PATH)) {
      try { parsedGuardUrl = new URL(reqUrl) } catch {}
    }
    if (parsedGuardUrl?.pathname === WS_GUARD_PATH && parsedGuardUrl.searchParams.has('u')) {
      let verdict = 'block'
      try {
        const targetWsUrl = parsedGuardUrl.searchParams.get('u') ?? ''
        if (await isAllowed(targetWsUrl, { navigation: false })) verdict = 'allow'
      } catch {
        verdict = 'block'
      }
      await gateway.transport.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }],
        body: Buffer.from(verdict, 'utf8').toString('base64'),
      }, sendOpts).catch(() => {})
      return
    }
    const navigation = resourceType === 'Document'
    const ok = await isAllowed(reqUrl, { navigation }).catch(() => false)
    if (ok) {
      await gateway.transport.send('Fetch.continueRequest', { requestId }, sendOpts).catch(() => {})
    } else {
      await gateway.transport.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sendOpts).catch(() => {})
    }
  }

  const onWebSocketCreated = async (evt) => {
    if (!pacOnly) return
    const url = evt?.url ?? ''
    if (!url) return
    const ok = await isAllowed(url, { navigation: false }).catch(() => false)
    if (ok) return
    const worker = evt.sessionId ? gateway.getWorkerSession(evt.sessionId) : null
    if (worker) {
      await Promise.all([
        gateway.transport.send('Runtime.terminateExecution', {}, { sessionId: evt.sessionId }).catch(() => {}),
        gateway.transport.send('Target.closeTarget', { targetId: worker.targetId }).catch(() => {}),
      ])
      return
    }
    if (evt.targetId && evt.sessionId) {
      // Fail-closed: if a page in pac-only mode attempts a WS connection to a metadata host,
      // navigate that page to about:blank immediately to sever the handshake.
      await gateway.transport.send('Page.navigate', { url: 'about:blank' }, { sessionId: evt.sessionId }).catch(() => {})
    }
  }

  gateway.on('Fetch.requestPaused', onPaused)
  gateway.on('Network.webSocketCreated', onWebSocketCreated)

  gateway.setNavigationGuard(async (_record, sessionId) => {
    const cmds = [
      gateway.transport.send('Page.addScriptToEvaluateOnNewDocument', {
        source: wsGuardScript,
      }, { sessionId }).catch(() => {}),
    ]
    if (!browserFetchEnabled) {
      cmds.push(
        gateway.transport.send('Fetch.enable', {
          patterns: [{ urlPattern: '*', requestStage: 'Request' }],
        }, { sessionId }).catch(() => {}),
      )
    }
    await Promise.all(cmds)
  })

  if (pacOnly) {
    // In pac-only proxy mode there is no local TCP guardProxy, so guard Dedicated Workers,
    // SharedWorkers, and ServiceWorkers before their first JS line runs (without Runtime.enable).
    gateway.setWorkerGuard(async (_info, workerSessionId) => {
      const cmds = [
        gateway.transport.send('Network.enable', {}, { sessionId: workerSessionId }).catch(() => {}),
        gateway.transport.send('Runtime.evaluate', { expression: wsGuardScript }, { sessionId: workerSessionId }).catch(() => {}),
      ]
      if (!browserFetchEnabled) {
        cmds.push(
          gateway.transport.send('Fetch.enable', {
            patterns: [{ urlPattern: '*', requestStage: 'Request' }],
          }, { sessionId: workerSessionId }).catch(() => {}),
        )
      }
      await Promise.all(cmds)
    })
  }

  const enableBrowserFetch = async () => {
    try {
      await gateway.transport.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      })
      browserFetchEnabled = true
    } catch {
      browserFetchEnabled = false
    }
    return browserFetchEnabled
  }

  const dispose = () => {
    gateway.off('Fetch.requestPaused', onPaused)
    gateway.off('Network.webSocketCreated', onWebSocketCreated)
    gateway.setNavigationGuard(null)
    if (pacOnly) gateway.setWorkerGuard(null)
  }
  dispose.enableBrowserFetch = enableBrowserFetch
  return dispose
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

    const disposeNavGuard = installCdpNavigationGuard(gateway, { dnsLookup, pacOnly, hasGuardProxy: Boolean(guardProxy) })
    await disposeNavGuard.enableBrowserFetch()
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
