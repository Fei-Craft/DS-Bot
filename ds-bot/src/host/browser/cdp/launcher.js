// Native Chromium/Chrome/Edge process launcher over raw CDP (zero playwright-core dependency).
// Reuses DS Bot's IP-pinned SSRF guard proxy (`proxy.js`), URL safety checks (`url-safety.js`),
// and cross-platform executable discovery (`executable.js`).
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBrowserLaunchCandidates } from '../executable.js'
import { createBrowserGuardProxy, detectOsSystemProxy, hasEnvProxy } from '../proxy.js'
import { hostResolvesToMetadata, isMetadataBrowserHost, safeBrowserRequestUrl } from '../url-safety.js'
import { BROWSER_ERROR_CODES, BrowserEngineError, redactSensitiveText } from './errors.js'
import { CdpTransport, SESSION_SETUP_WAIT_MS } from './transport.js'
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
  if (!child || child.exitCode !== null || child.signalCode !== null || child.killed) return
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
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
  }, 800)
  killTimer.unref?.()
  child.once?.('exit', () => clearTimeout(killTimer))
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolve => {
    let done = false
    const finish = (exited) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(exited)
    }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    child.once('exit', onExit)
  })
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
      // Drain post-startup stderr so Chromium logging never fills the OS pipe buffer and deadlocks.
      child.stderr?.resume()
      resolve({ child, wsUrl })
    }
    const finishReject = (err) => {
      if (settled) return
      settled = true
      cleanup()
      killProcessTree(child)
      // Wait for the killed candidate to release Chromium's profile SingletonLock before
      // rejecting so launchNativeBrowser's next candidate does not collide on userDataDir.
      void waitForChildExit(child, 1_500).finally(() => reject(err))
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

const STRIP_FULFILL_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding'])

/**
 * Append ONLY the exact path-scoped `${origin}${WS_GUARD_PATH}` source to a Content-Security-Policy
 * header value so pacOnly WS_GUARD_INIT_SCRIPT preflight fetches succeed on strict `connect-src`
 * (or `default-src`) pages without relaxing CSP for any other URL or directive.
 */
export function allowWsGuardInCspHeader(cspValue, origin) {
  const raw = String(cspValue ?? '')
  if (!raw || !origin || (!origin.startsWith('http://') && !origin.startsWith('https://'))) {
    return { value: raw, changed: false }
  }
  const guardSource = `${origin}${WS_GUARD_PATH}`
  const policies = raw.split(',')
  let anyChanged = false
  const rewrittenPolicies = policies.map((policy) => {
    const directives = policy.split(';').map(d => d.trim()).filter(Boolean)
    if (directives.length === 0) return policy
    let connectIdx = -1
    let defaultIdx = -1
    for (let i = 0; i < directives.length; i += 1) {
      const name = directives[i].split(/\s+/, 1)[0].toLowerCase()
      if (name === 'connect-src' && connectIdx === -1) connectIdx = i
      else if (name === 'default-src' && defaultIdx === -1) defaultIdx = i
    }
    if (connectIdx !== -1) {
      const tokens = directives[connectIdx].split(/\s+/)
      const sources = tokens.slice(1)
      if (sources.includes(guardSource)) return policy
      const filtered = sources.filter(s => s.toLowerCase() !== "'none'")
      directives[connectIdx] = `connect-src ${[...filtered, guardSource].join(' ')}`
      anyChanged = true
      return directives.join('; ')
    }
    if (defaultIdx !== -1) {
      const tokens = directives[defaultIdx].split(/\s+/)
      const sources = tokens.slice(1).filter(s => s.toLowerCase() !== "'none'")
      directives.push(`connect-src ${[...sources, guardSource].join(' ')}`)
      anyChanged = true
      return directives.join('; ')
    }
    return policy
  })
  return {
    value: anyChanged ? rewrittenPolicies.join(', ') : raw,
    changed: anyChanged,
  }
}

export function buildFetchEnablePatterns({ pacOnly = false } = {}) {
  const patterns = [{ urlPattern: '*', requestStage: 'Request' }]
  if (pacOnly) {
    patterns.push(
      { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
      { urlPattern: '*', resourceType: 'Script', requestStage: 'Response' },
    )
  }
  return patterns
}

export async function handlePacCspResponsePaused(transport, evt, sendOpts = {}) {
  const { requestId, request, responseStatusCode, responseErrorReason, responseHeaders } = evt
  const continueResp = () => transport.send('Fetch.continueResponse', { requestId }, sendOpts).catch(() => {})
  if (responseErrorReason || typeof responseStatusCode !== 'number' || responseStatusCode < 200 || responseStatusCode >= 300 || responseStatusCode === 204 || responseStatusCode === 205) {
    await continueResp()
    return
  }
  let origin = ''
  let hostname = ''
  try {
    const parsed = new URL(String(request?.url ?? ''))
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      origin = parsed.origin
      hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    }
  } catch {}
  // Never replace loopback documents with a synthetic Fetch.fulfillRequest response: Chromium
  // marks fulfilled responses as kUnknown/public IPAddressSpace, causing Local Network Access
  // checks to block loopback documents from opening loopback WebSockets (literal loopback WS
  // is allowed directly by GuardedWebSocket when ALLOW_LOOPBACK is true).
  const isLoopbackDoc = hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '::1'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  if (!origin || isLoopbackDoc || !Array.isArray(responseHeaders) || responseHeaders.length === 0) {
    await continueResp()
    return
  }
  let cspChanged = false
  const patchedHeaders = []
  for (const h of responseHeaders) {
    const lower = String(h?.name ?? '').toLowerCase()
    if (STRIP_FULFILL_HEADERS.has(lower)) continue
    if (lower === 'content-security-policy') {
      const res = allowWsGuardInCspHeader(h.value, origin)
      if (res.changed) cspChanged = true
      patchedHeaders.push({ name: h.name, value: res.value })
    } else {
      patchedHeaders.push({ name: h.name, value: h.value })
    }
  }
  if (!cspChanged) {
    await continueResp()
    return
  }
  let bodyRes
  try {
    bodyRes = await transport.send('Fetch.getResponseBody', { requestId }, sendOpts)
  } catch {
    await continueResp()
    return
  }
  const bodyB64 = bodyRes?.base64Encoded
    ? String(bodyRes.body ?? '')
    : Buffer.from(String(bodyRes?.body ?? ''), 'utf8').toString('base64')
  await transport.send('Fetch.fulfillRequest', {
    requestId,
    responseCode: responseStatusCode,
    responseHeaders: patchedHeaders,
    body: bodyB64,
  }, sendOpts).catch(() => continueResp())
}

/**
 * Compute a per-request, URL-bound allow token for WS_GUARD_PATH responses.
 * Binding both `targetWsUrl` and `reqId` under the session-private `guardNonce` ensures
 * even a malicious same-origin ServiceWorker that observes benign guard responses cannot
 * forge or replay an allow token for a metadata or DNS-rebound WebSocket URL.
 */
export function computeWsGuardToken(guardNonce, targetWsUrl, reqId = '') {
  return `allow:${createHash('sha256').update(`${String(guardNonce || '')}|${String(targetWsUrl || '')}|${String(reqId || '')}`, 'utf8').digest('hex')}`
}

export function computeWsGuardBlockToken(guardNonce, targetWsUrl, reqId = '') {
  return `block:${createHash('sha256').update(`${String(guardNonce || '')}|block|${String(targetWsUrl || '')}|${String(reqId || '')}`, 'utf8').digest('hex')}`
}

export function createWsGuardInitScript({
  allowLoopback = true,
  guardNonce = randomBytes(16).toString('hex'),
} = {}) {
  const allowLoopbackLiteral = allowLoopback ? 'true' : 'false'
  const guardNonceLiteral = JSON.stringify(String(guardNonce || ''))
  return `(() => {
  const NativeWS = globalThis.WebSocket;
  if (typeof NativeWS !== 'function' || NativeWS.__dsbGuarded) return;
  const _bind = Function.prototype.bind;
  const _call = Function.prototype.call;
  const _apply = Function.prototype.apply;
  const uncurry = (fn) => _bind.call(_call, fn);
  const fnCall = uncurry(_call);
  const fnApply = uncurry(_apply);
  const getOwnDesc = Object.getOwnPropertyDescriptor;
  const getProtoOf = Object.getPrototypeOf;
  const getterOf = (proto, prop) => {
    const d = proto ? getOwnDesc(proto, prop) : null;
    return d && typeof d.get === 'function' ? uncurry(d.get) : null;
  };
  const setterOf = (proto, prop) => {
    const d = proto ? getOwnDesc(proto, prop) : null;
    return d && typeof d.set === 'function' ? uncurry(d.set) : null;
  };
  const isWorkerScope = typeof WorkerGlobalScope === 'function' && globalThis instanceof WorkerGlobalScope;
  const locProtoObj = typeof WorkerLocation === 'function'
    ? WorkerLocation.prototype
    : (typeof Location === 'function' ? Location.prototype : null);
  const captureLocGetter = (prop) => {
    // Never dereference globalThis.location inside a paused Worker before Runtime.runIfWaitingForDebugger:
    // Blink initializes WorkerLocation after resume, so reading WorkerLocation.prototype directly avoids a renderer crash.
    if (!isWorkerScope && globalThis.location) {
      const own = getOwnDesc(globalThis.location, prop);
      if (own && typeof own.get === 'function') return uncurry(own.get);
    }
    return getterOf(locProtoObj, prop);
  };

  const NativeString = globalThis.String;
  const NativeNumber = globalThis.Number;
  const NumberIsInteger = Number.isInteger;
  const NativeParseInt = globalThis.parseInt;
  const NativeUint8Array = globalThis.Uint8Array;
  const NativeInt32Array = globalThis.Int32Array;
  const NativeArrayIsArray = Array.isArray;
  const NativeFetch = typeof globalThis.fetch === 'function' ? _bind.call(globalThis.fetch, globalThis) : null;
  const NativeURL = globalThis.URL;
  const NativeCloseEvent = globalThis.CloseEvent;
  const NativeDOMException = typeof globalThis.DOMException === 'function' ? globalThis.DOMException : null;
  const NativeError = globalThis.Error;
  const NativeSyntaxError = globalThis.SyntaxError;
  const NativeTypeError = globalThis.TypeError;
  const NativePromise = globalThis.Promise;
  const NativeDocument = !isWorkerScope && typeof globalThis.document === 'object' && globalThis.document ? globalThis.document : null;
  const promiseThen = uncurry(Promise.prototype.then);
  const NativePromiseResolve = _bind.call(Promise.resolve, Promise);
  const responseText = typeof Response === 'function' && Response.prototype.text ? uncurry(Response.prototype.text) : null;
  const nativeEncodeURI = globalThis.encodeURIComponent;
  const rawSetTimeout = typeof globalThis.setTimeout === 'function' ? _bind.call(globalThis.setTimeout, globalThis) : null;
  const nativeSetTimeout = (fn, delay) => {
    if (rawSetTimeout) return rawSetTimeout(fn, delay);
    if (typeof globalThis.setTimeout === 'function') return globalThis.setTimeout(fn, delay);
    promiseThen(NativePromiseResolve(), fn);
    return 0;
  };
  const ObjectCreate = Object.create;
  const ObjectDefineProperties = Object.defineProperties;
  const ObjectDefineProperty = Object.defineProperty;
  const markGuarded = (fn) => {
    try {
      ObjectDefineProperty(fn, '__dsbGuarded', { value: true });
    } catch {}
  };

  const urlProtocol = getterOf(NativeURL.prototype, 'protocol');
  const urlHostname = getterOf(NativeURL.prototype, 'hostname');
  const urlHref = getterOf(NativeURL.prototype, 'href');
  const urlUsername = getterOf(NativeURL.prototype, 'username');
  const urlPassword = getterOf(NativeURL.prototype, 'password');
  const locHrefGetter = captureLocGetter('href');
  const locProtoGetter = captureLocGetter('protocol');
  const locOriginGetter = captureLocGetter('origin');
  const docBaseUriGetter = (typeof Document === 'function' ? getterOf(Document.prototype, 'baseURI') : null)
    || (typeof Node === 'function' ? getterOf(Node.prototype, 'baseURI') : null);
  const strTrim = uncurry(String.prototype.trim);
  const strLower = uncurry(String.prototype.toLowerCase);
  const strReplace = uncurry(String.prototype.replace);
  const strSlice = uncurry(String.prototype.slice);
  const strSplit = uncurry(String.prototype.split);
  const strIndexOf = uncurry(String.prototype.indexOf);
  const strStartsWith = uncurry(String.prototype.startsWith);
  const strEndsWith = uncurry(String.prototype.endsWith);
  const strCharCodeAt = uncurry(String.prototype.charCodeAt);
  const regexExec = uncurry(RegExp.prototype.exec);
  const arrPush = uncurry(Array.prototype.push);
  const arrSplice = uncurry(Array.prototype.splice);
  const arrSlice = uncurry(Array.prototype.slice);
  const symIterator = typeof Symbol === 'function' ? Symbol.iterator : null;
  const wsReadyState = getterOf(NativeWS.prototype, 'readyState');
  const wsUrl = getterOf(NativeWS.prototype, 'url');
  const wsProtocol = getterOf(NativeWS.prototype, 'protocol');
  const wsExtensions = getterOf(NativeWS.prototype, 'extensions');
  const wsBufferedAmount = getterOf(NativeWS.prototype, 'bufferedAmount');
  const wsGetBinaryType = getterOf(NativeWS.prototype, 'binaryType');
  const wsSetBinaryType = setterOf(NativeWS.prototype, 'binaryType');
  const wsSetOnOpen = setterOf(NativeWS.prototype, 'onopen');
  const wsSetOnMessage = setterOf(NativeWS.prototype, 'onmessage');
  const wsSetOnError = setterOf(NativeWS.prototype, 'onerror');
  const wsSetOnClose = setterOf(NativeWS.prototype, 'onclose');
  const wsSend = uncurry(NativeWS.prototype.send);
  const wsClose = uncurry(NativeWS.prototype.close);
  const etAddEventListener = typeof EventTarget === 'function' && EventTarget.prototype.addEventListener
    ? uncurry(EventTarget.prototype.addEventListener) : null;
  const etRemoveEventListener = typeof EventTarget === 'function' && EventTarget.prototype.removeEventListener
    ? uncurry(EventTarget.prototype.removeEventListener) : null;
  const etDispatchEvent = typeof EventTarget === 'function' && EventTarget.prototype.dispatchEvent
    ? uncurry(EventTarget.prototype.dispatchEvent) : null;

  const ALLOW_LOOPBACK = ${allowLoopbackLiteral};
  const GUARD_NONCE = ${guardNonceLiteral};
  let guardReqSeq = 0;
  const HEX = '0123456789abcdef';
  const SHA256_K = new NativeInt32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const sha256Hex = (input) => {
    const raw = [];
    for (let i = 0; i < input.length; i += 1) {
      let c = strCharCodeAt(input, i);
      if (c < 0x80) {
        arrPush(raw, c);
      } else if (c < 0x800) {
        arrPush(raw, 0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < input.length) {
        const c2 = strCharCodeAt(input, i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          c = 0x10000 + (((c - 0xd800) << 10) | (c2 - 0xdc00));
          i += 1;
          arrPush(raw, 0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          arrPush(raw, 0xef, 0xbf, 0xbd);
        }
      } else if (c >= 0xd800 && c <= 0xdfff) {
        arrPush(raw, 0xef, 0xbf, 0xbd);
      } else {
        arrPush(raw, 0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    const byteLen = raw.length;
    const totalLen = ((byteLen + 9 + 63) >> 6) << 6;
    const buf = new NativeUint8Array(totalLen);
    for (let i = 0; i < byteLen; i += 1) buf[i] = raw[i];
    buf[byteLen] = 0x80;
    const bitLenHi = (byteLen / 0x20000000) | 0;
    const bitLenLo = (byteLen << 3) >>> 0;
    buf[totalLen - 8] = (bitLenHi >>> 24) & 0xff;
    buf[totalLen - 7] = (bitLenHi >>> 16) & 0xff;
    buf[totalLen - 6] = (bitLenHi >>> 8) & 0xff;
    buf[totalLen - 5] = bitLenHi & 0xff;
    buf[totalLen - 4] = (bitLenLo >>> 24) & 0xff;
    buf[totalLen - 3] = (bitLenLo >>> 16) & 0xff;
    buf[totalLen - 2] = (bitLenLo >>> 8) & 0xff;
    buf[totalLen - 1] = bitLenLo & 0xff;
    let h0 = 0x6a09e667 | 0, h1 = 0xbb67ae85 | 0, h2 = 0x3c6ef372 | 0, h3 = 0xa54ff53a | 0;
    let h4 = 0x510e527f | 0, h5 = 0x9b05688c | 0, h6 = 0x1f83d9ab | 0, h7 = 0x5be0cd19 | 0;
    const w = new NativeInt32Array(64);
    for (let off = 0; off < totalLen; off += 64) {
      for (let i = 0; i < 16; i += 1) {
        const j = off + i * 4;
        w[i] = (buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3];
      }
      for (let i = 16; i < 64; i += 1) {
        const v1 = w[i - 15], v2 = w[i - 2];
        const s0 = ((v1 >>> 7) | (v1 << 25)) ^ ((v1 >>> 18) | (v1 << 14)) ^ (v1 >>> 3);
        const s1 = ((v2 >>> 17) | (v2 << 15)) ^ ((v2 >>> 19) | (v2 << 13)) ^ (v2 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i += 1) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    let out = '';
    for (let i = 0; i < 8; i += 1) {
      const v = hs[i];
      for (let sh = 28; sh >= 0; sh -= 4) out += HEX[(v >>> sh) & 0xf];
    }
    return out;
  };
  const RE_BRACKETS = /^\\[|\\]$/g;
  const RE_ZONE = /%.*$/;
  const RE_TRAILING_DOT = /\\.$/;
  const RE_IPV4 = /^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/;

  const getLocHref = () => {
    const loc = globalThis.location;
    if (!loc) return '';
    try { return locHrefGetter ? NativeString(locHrefGetter(loc) || '') : NativeString(loc.href || ''); } catch { return ''; }
  };
  const getLocProto = () => {
    const loc = globalThis.location;
    if (!loc) return '';
    try { return locProtoGetter ? NativeString(locProtoGetter(loc) || '') : NativeString(loc.protocol || ''); } catch { return ''; }
  };
  const getLocOrigin = () => {
    const loc = globalThis.location;
    if (!loc) return '';
    try { return locOriginGetter ? NativeString(locOriginGetter(loc) || '') : NativeString(loc.origin || ''); } catch { return ''; }
  };
  const resolveBaseHref = () => {
    const doc = NativeDocument || (typeof document !== 'undefined' ? document : null);
    if (docBaseUriGetter && doc) {
      try {
        const b = docBaseUriGetter(doc);
        if (typeof b === 'string' && b) return b;
      } catch {}
    }
    return getLocHref();
  };
  const throwSyntax = (msg) => {
    if (NativeDOMException) throw new NativeDOMException(msg, 'SyntaxError');
    throw new NativeSyntaxError(msg);
  };

  const isMetaV4 = (a, b, c, d) =>
    (a === 169 && b === 254)
    || (a === 168 && b === 63 && c === 129 && d === 16)
    || (a === 100 && b === 100 && c === 100 && d === 200);

  const parseIpv6Bytes = (bare) => {
    if (!bare || strIndexOf(bare, ':') === -1) return null;
    const pieces = strSplit(bare, '::');
    if (pieces.length > 2) return null;
    const expand = (part) => {
      if (!part) return [];
      const tokens = strSplit(part, ':');
      const words = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok) return null;
        if (strIndexOf(tok, '.') !== -1) {
          const octs = strSplit(tok, '.');
          if (octs.length !== 4) return null;
          const nums = [];
          for (let j = 0; j < 4; j += 1) {
            const n = NativeNumber(octs[j]);
            if (!NumberIsInteger(n) || n < 0 || n > 255) return null;
            arrPush(nums, n);
          }
          arrPush(words, (nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]);
        } else {
          const w = NativeParseInt(tok, 16);
          if (!NumberIsInteger(w) || w < 0 || w > 0xffff) return null;
          arrPush(words, w);
        }
      }
      return words;
    };
    const left = expand(pieces[0]);
    const right = pieces.length === 2 ? expand(pieces[1]) : [];
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (pieces.length === 1 && missing !== 0)) return null;
    const words = [];
    for (let i = 0; i < left.length; i += 1) arrPush(words, left[i]);
    for (let i = 0; i < missing; i += 1) arrPush(words, 0);
    for (let i = 0; i < right.length; i += 1) arrPush(words, right[i]);
    const bytes = new NativeUint8Array(16);
    for (let i = 0; i < 8; i += 1) {
      bytes[i * 2] = (words[i] >> 8) & 0xff;
      bytes[i * 2 + 1] = words[i] & 0xff;
    }
    return bytes;
  };

  // Mirrors ds-bot/src/host/browser/url-safety.js isMetadataBrowserHost() completely.
  const isMeta = (h) => {
    let s = strLower(strTrim(NativeString(h || '')));
    s = strReplace(s, RE_BRACKETS, '');
    s = strReplace(s, RE_ZONE, '');
    s = strReplace(s, RE_TRAILING_DOT, '');
    if (!s) return true;
    if (s === 'metadata.google.internal' || s === 'metadata' || strEndsWith(s, '.metadata.google.internal')) return true;
    const v4 = regexExec(RE_IPV4, s);
    if (v4) return isMetaV4(NativeNumber(v4[1]), NativeNumber(v4[2]), NativeNumber(v4[3]), NativeNumber(v4[4]));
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
  const isLiteralLoopback = (h) => {
    let s = strLower(strTrim(NativeString(h || '')));
    s = strReplace(s, RE_BRACKETS, '');
    s = strReplace(s, RE_TRAILING_DOT, '');
    if (!s) return false;
    const v4 = regexExec(RE_IPV4, s);
    if (v4) return NativeNumber(v4[1]) === 127;
    const b = parseIpv6Bytes(s);
    if (!b) return false;
    for (let i = 0; i < 15; i += 1) { if (b[i] !== 0) return false; }
    return b[15] === 1;
  };
  const isLoopback = (h) => {
    if (isLiteralLoopback(h)) return true;
    let s = strLower(strTrim(NativeString(h || '')));
    s = strReplace(s, RE_BRACKETS, '');
    s = strReplace(s, RE_TRAILING_DOT, '');
    return s === 'localhost' || strEndsWith(s, '.localhost');
  };
  const coerceProtocols = (protocols) => {
    if (protocols === undefined) return undefined;
    if (typeof protocols === 'string' || protocols === null || (typeof protocols !== 'object' && typeof protocols !== 'function')) {
      return NativeString(protocols);
    }
    if (NativeArrayIsArray(protocols)) {
      const out = [];
      for (let i = 0; i < protocols.length; i += 1) arrPush(out, NativeString(protocols[i]));
      return out;
    }
    if (symIterator && typeof protocols[symIterator] === 'function') {
      const out = [];
      for (const item of protocols) arrPush(out, NativeString(item));
      return out;
    }
    return NativeString(protocols);
  };
  const parseAndNormalizeWsUrl = (url, ctorName) => {
    const rawUrl = NativeString(url);
    let parsed;
    try {
      const baseHref = resolveBaseHref();
      parsed = baseHref ? new NativeURL(rawUrl, baseHref) : new NativeURL(rawUrl);
    } catch {
      throwSyntax("Failed to construct '" + ctorName + "': The URL '" + rawUrl + "' is invalid.");
    }
    // Read native URL properties via pre-captured prototype getters so URL.prototype tampering cannot bypass checks.
    const rawProto = urlProtocol ? urlProtocol(parsed) : '';
    let proto = rawProto;
    if (proto === 'http:') proto = 'ws:';
    else if (proto === 'https:') proto = 'wss:';
    if (proto !== 'ws:' && proto !== 'wss:') {
      throwSyntax("Failed to construct '" + ctorName + "': The URL's scheme must be either 'ws' or 'wss'.");
    }
    const fullHref = urlHref ? urlHref(parsed) : '';
    const hostname = urlHostname ? urlHostname(parsed) : '';
    if (!fullHref || !hostname) {
      throwSyntax("Failed to construct '" + ctorName + "': The URL '" + rawUrl + "' is invalid.");
    }
    const hasCredentials = Boolean((urlUsername && urlUsername(parsed)) || (urlPassword && urlPassword(parsed)));
    const normalizedHref = proto + strSlice(fullHref, rawProto.length);
    return { normalizedHref, hostname, hasCredentials };
  };
  const runWsGuardPreflight = (normalizedHref, hostname, hasCredentials, locProto, locOrigin, winOrigin, isClosedEarly, onAllow, onBlock) => {
    if (hasCredentials) { onBlock(); return; }
    if (isMeta(hostname)) { onBlock(); return; }
    if (!ALLOW_LOOPBACK && isLoopback(hostname)) { onBlock(); return; }
    const isWorker = typeof WorkerGlobalScope === 'function' && globalThis instanceof WorkerGlobalScope;
    const base = (locProto === 'http:' || locProto === 'https:')
      ? locOrigin
      : (isWorker && locProto === 'blob:' && typeof winOrigin === 'string' && (strStartsWith(winOrigin, 'http://') || strStartsWith(winOrigin, 'https://')))
        ? winOrigin
        : null;
    // Fail-closed for non-http(s) document origins (about:blank, about:srcdoc, data:, blob:).
    if (!base || !NativeFetch || !responseText) { onBlock(); return; }
    // Literal loopback IPs (127.x.y.z / ::1) perform no DNS lookup and cannot rebind to cloud
    // metadata hosts; allowing them asynchronously when ALLOW_LOOPBACK is enabled avoids needing
    // Fetch.fulfillRequest on loopback pages (preserving Chromium's kLoopback IPAddressSpace).
    if (ALLOW_LOOPBACK && isLiteralLoopback(hostname)) {
      promiseThen(NativePromiseResolve(), () => { if (!isClosedEarly()) onAllow(); });
      return;
    }

    const reqId = NativeString(++guardReqSeq);
    const expectedAllow = 'allow:' + sha256Hex(GUARD_NONCE + '|' + normalizedHref + '|' + reqId);
    const expectedBlock = 'block:' + sha256Hex(GUARD_NONCE + '|block|' + normalizedHref + '|' + reqId);
    const guardUrl = base + '${WS_GUARD_PATH}?u=' + nativeEncodeURI(normalizedHref) + '&r=' + nativeEncodeURI(reqId);

    const guardReq = NativeFetch(guardUrl);
    const textPromise = promiseThen(guardReq, (r) => responseText(r));
    promiseThen(
      textPromise,
      (verdict) => {
        if (isClosedEarly()) return;
        if (verdict === expectedAllow) { onAllow(); return; }
        if (verdict === expectedBlock) { onBlock(); return; }
        // Always fail closed on unrecognized bodies (this init script is only injected in pacOnly mode).
        onBlock();
      },
      () => {
        if (isClosedEarly()) return;
        onBlock();
      },
    );
  };
  const installOnWindow = (targetWin, isRoot) => {
    if (!targetWin) return;
    try {
      const WinWS = targetWin.WebSocket;
      if (typeof WinWS !== 'function') return;
      // Key re-entry on the active realm's constructors rather than WindowProxy identity so
      // same-origin iframe/popup inner-Window resets (e.g. document.open()) are always re-guarded.
      if (
        WinWS.__dsbGuarded
        && (!targetWin.WebSocketStream || targetWin.WebSocketStream.__dsbGuarded)
        && (isWorkerScope || typeof targetWin.open !== 'function' || targetWin.open.__dsbGuarded)
      ) {
        return;
      }

      // Capture child window Location/Document getters at install time (before attacker code
      // receives the popup/iframe WindowProxy) so prototype tampering cannot forge origins.
      const childLocProtoObj = !isRoot && targetWin.Location ? targetWin.Location.prototype : null;
      const childCaptureLoc = (prop) => {
        if (isRoot) return null;
        try {
          if (targetWin.location) {
            const own = getOwnDesc(targetWin.location, prop);
            if (own && typeof own.get === 'function') return uncurry(own.get);
          }
        } catch {}
        return getterOf(childLocProtoObj, prop);
      };
      const childLocProtoGet = childCaptureLoc('protocol');
      const childLocOriginGet = childCaptureLoc('origin');
      const childLocHrefGet = childCaptureLoc('href');
      const childBaseUriGet = !isRoot
        ? (getterOf(targetWin.Document ? targetWin.Document.prototype : null, 'baseURI')
          || getterOf(targetWin.Node ? targetWin.Node.prototype : null, 'baseURI'))
        : null;

      const readWinLoc = () => {
        if (isRoot) return { proto: getLocProto(), origin: getLocOrigin(), winOrigin: typeof globalThis.origin === 'string' ? globalThis.origin : '', baseHref: resolveBaseHref() };
        let proto = '';
        let origin = '';
        let href = '';
        let baseHref = '';
        try {
          const loc = targetWin.location;
          if (loc) {
            proto = strLower(NativeString(childLocProtoGet ? childLocProtoGet(loc) : (loc.protocol || '')));
            origin = NativeString(childLocOriginGet ? childLocOriginGet(loc) : (loc.origin || ''));
            href = NativeString(childLocHrefGet ? childLocHrefGet(loc) : (loc.href || ''));
          }
        } catch {}
        try {
          const doc = targetWin.document;
          if (doc) {
            const b = childBaseUriGet ? childBaseUriGet(doc) : doc.baseURI;
            if (typeof b === 'string' && b) baseHref = b;
          }
        } catch {}
        return { proto, origin, winOrigin: typeof targetWin.origin === 'string' ? targetWin.origin : '', baseHref: baseHref || href };
      };

      const parseWinWsUrl = (url, ctorName) => {
        if (isRoot) return parseAndNormalizeWsUrl(url, ctorName);
        const rawUrl = NativeString(url);
        const locInfo = readWinLoc();
        let parsed;
        try {
          parsed = locInfo.baseHref ? new NativeURL(rawUrl, locInfo.baseHref) : new NativeURL(rawUrl);
        } catch {
          throwSyntax("Failed to construct '" + ctorName + "': The URL '" + rawUrl + "' is invalid.");
        }
        const rawProto = urlProtocol ? urlProtocol(parsed) : '';
        let proto = rawProto;
        if (proto === 'http:') proto = 'ws:';
        else if (proto === 'https:') proto = 'wss:';
        if (proto !== 'ws:' && proto !== 'wss:') {
          throwSyntax("Failed to construct '" + ctorName + "': The URL's scheme must be either 'ws' or 'wss'.");
        }
        const fullHref = urlHref ? urlHref(parsed) : '';
        const hostname = urlHostname ? urlHostname(parsed) : '';
        if (!fullHref || !hostname) {
          throwSyntax("Failed to construct '" + ctorName + "': The URL '" + rawUrl + "' is invalid.");
        }
        const hasCredentials = Boolean((urlUsername && urlUsername(parsed)) || (urlPassword && urlPassword(parsed)));
        return { normalizedHref: proto + strSlice(fullHref, rawProto.length), hostname, hasCredentials };
      };

      if (!WinWS.__dsbGuarded) {
        const wProto = isRoot ? NativeWS.prototype : WinWS.prototype;
        const wSend = isRoot ? wsSend : uncurry(wProto.send);
        const wClose = isRoot ? wsClose : uncurry(wProto.close);
        const wReadyState = isRoot ? wsReadyState : getterOf(wProto, 'readyState');
        const wUrl = isRoot ? wsUrl : getterOf(wProto, 'url');
        const wProtocol = isRoot ? wsProtocol : getterOf(wProto, 'protocol');
        const wExtensions = isRoot ? wsExtensions : getterOf(wProto, 'extensions');
        const wBufferedAmount = isRoot ? wsBufferedAmount : getterOf(wProto, 'bufferedAmount');
        const wGetBinaryType = isRoot ? wsGetBinaryType : getterOf(wProto, 'binaryType');
        const wSetBinaryType = isRoot ? wsSetBinaryType : setterOf(wProto, 'binaryType');
        const wSetOnOpen = isRoot ? wsSetOnOpen : setterOf(wProto, 'onopen');
        const wSetOnMessage = isRoot ? wsSetOnMessage : setterOf(wProto, 'onmessage');
        const wSetOnError = isRoot ? wsSetOnError : setterOf(wProto, 'onerror');
        const wSetOnClose = isRoot ? wsSetOnClose : setterOf(wProto, 'onclose');
        const wEtProto = isRoot ? (typeof EventTarget === 'function' ? EventTarget.prototype : null) : (wProto ? getProtoOf(wProto) : null);
        const wAddEL = isRoot ? etAddEventListener : (wEtProto && typeof wEtProto.addEventListener === 'function' ? uncurry(wEtProto.addEventListener) : null);
        const wRemEL = isRoot ? etRemoveEventListener : (wEtProto && typeof wEtProto.removeEventListener === 'function' ? uncurry(wEtProto.removeEventListener) : null);
        const wDispE = isRoot ? etDispatchEvent : (wEtProto && typeof wEtProto.dispatchEvent === 'function' ? uncurry(wEtProto.dispatchEvent) : null);
        const WinCloseEvent = isRoot ? NativeCloseEvent : (targetWin.CloseEvent || NativeCloseEvent);

        function GuardedWebSocket(url, protocols) {
          // Coerce url and protocols strictly ONCE to prevent stateful toString()/iterator TOCTOU bypasses,
          // preserving native WebIDL string-vs-iterable subprotocol semantics (e.g. Set, Array, generator).
          const { normalizedHref, hostname, hasCredentials } = parseWinWsUrl(url, 'WebSocket');
          const safeProtocols = coerceProtocols(protocols);

          const listenerEntries = [];
          let state = 0;
          let real = null;
          let closedEarly = false;
          let closeDispatched = false;
          let pendingBinaryType = 'blob';
          let onopen = null;
          let onmessage = null;
          let onerror = null;
          let onclose = null;

          const captureOf = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));

          const proxy = ObjectCreate(GuardedWebSocket.prototype);
          const retargetEvent = (e) => {
            if (e && typeof e === 'object') {
              try { ObjectDefineProperty(e, 'target', { value: proxy, configurable: true }); } catch {}
              try { ObjectDefineProperty(e, 'currentTarget', { value: proxy, configurable: true }); } catch {}
            }
            return e;
          };
          const wrapListener = (listener) => function (e) {
            const ev = retargetEvent(e);
            if (typeof listener === 'function') return fnCall(listener, proxy, ev);
            if (listener && typeof listener.handleEvent === 'function') return fnCall(listener.handleEvent, listener, ev);
          };
          const dispatchSyntheticClose = (code, reason) => {
            if (closeDispatched) return;
            closeDispatched = true;
            state = 3;
            nativeSetTimeout(() => {
              const ev = retargetEvent(new WinCloseEvent('close', { code, reason, wasClean: true }));
              try { if (onclose) fnCall(onclose, proxy, ev); } catch {}
              const listenersCopy = arrSlice(listenerEntries);
              listenerEntries.length = 0;
              for (let i = 0; i < listenersCopy.length; i += 1) {
                const p = listenersCopy[i];
                if (p.type !== 'close') continue;
                try { p.wrapped(ev); } catch {}
              }
            }, 0);
          };
          ObjectDefineProperties(proxy, {
            readyState: { get() { return real ? (wReadyState ? wReadyState(real) : real.readyState) : state; }, enumerable: true, configurable: true },
            url: { get() { return real ? (wUrl ? wUrl(real) : real.url) : normalizedHref; }, enumerable: true, configurable: true },
            protocol: { get() { return real ? (wProtocol ? wProtocol(real) : real.protocol) : ''; }, enumerable: true, configurable: true },
            extensions: { get() { return real ? (wExtensions ? wExtensions(real) : real.extensions) : ''; }, enumerable: true, configurable: true },
            bufferedAmount: { get() { return real ? (wBufferedAmount ? wBufferedAmount(real) : real.bufferedAmount) : 0; }, enumerable: true, configurable: true },
            binaryType: {
              get() { return real ? (wGetBinaryType ? wGetBinaryType(real) : real.binaryType) : pendingBinaryType; },
              set(v) {
                if (v === 'blob' || v === 'arraybuffer') {
                  pendingBinaryType = v;
                  if (real) {
                    if (wSetBinaryType) wSetBinaryType(real, v);
                    else real.binaryType = v;
                  }
                }
              },
              enumerable: true,
              configurable: true,
            },
            onopen: { get() { return onopen; }, set(v) { onopen = typeof v === 'function' ? v : null; }, enumerable: true, configurable: true },
            onmessage: { get() { return onmessage; }, set(v) { onmessage = typeof v === 'function' ? v : null; }, enumerable: true, configurable: true },
            onerror: { get() { return onerror; }, set(v) { onerror = typeof v === 'function' ? v : null; }, enumerable: true, configurable: true },
            onclose: { get() { return onclose; }, set(v) { onclose = typeof v === 'function' ? v : null; }, enumerable: true, configurable: true },
            send: {
              value(d) {
                if (!real) {
                  throw (NativeDOMException
                    ? new NativeDOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError')
                    : new NativeError("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state."));
                }
                wSend(real, d);
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            close: {
              value(code, reason) {
                closedEarly = true;
                if (real) {
                  wClose(real, code, reason);
                } else {
                  dispatchSyntheticClose(typeof code === 'number' ? code : 1000, typeof reason === 'string' ? reason : '');
                }
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            addEventListener: {
              value(type, listener, options) {
                if (typeof listener !== 'function' && (!listener || typeof listener.handleEvent !== 'function')) return;
                const cap = captureOf(options);
                for (let i = 0; i < listenerEntries.length; i += 1) {
                  const p = listenerEntries[i];
                  if (p.type === type && p.listener === listener && p.capture === cap) return;
                }
                const entry = { type, listener, options, capture: cap, wrapped: wrapListener(listener) };
                arrPush(listenerEntries, entry);
                if (real) {
                  if (wAddEL) wAddEL(real, type, entry.wrapped, options);
                  else real.addEventListener(type, entry.wrapped, options);
                }
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            removeEventListener: {
              value(type, listener, options) {
                const cap = captureOf(options);
                for (let i = listenerEntries.length - 1; i >= 0; i -= 1) {
                  const p = listenerEntries[i];
                  if (p.type === type && p.listener === listener && p.capture === cap) {
                    arrSplice(listenerEntries, i, 1);
                    if (real) {
                      if (wRemEL) wRemEL(real, type, p.wrapped, options);
                      else real.removeEventListener(type, p.wrapped, options);
                    }
                  }
                }
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
            dispatchEvent: {
              value(e) { return real ? (wDispE ? wDispE(real, e) : real.dispatchEvent(e)) : false; },
              writable: true,
              enumerable: true,
              configurable: true,
            },
          });

          const openReal = () => {
            if (closedEarly) return;
            try {
              real = safeProtocols !== undefined ? new WinWS(normalizedHref, safeProtocols) : new WinWS(normalizedHref);
            } catch {
              block();
              return;
            }
            if (wSetBinaryType) wSetBinaryType(real, pendingBinaryType);
            else real.binaryType = pendingBinaryType;
            const onOpenWrap = (e) => { if (onopen) fnCall(onopen, proxy, retargetEvent(e)); };
            const onMsgWrap = (e) => { if (onmessage) fnCall(onmessage, proxy, retargetEvent(e)); };
            const onErrWrap = (e) => { if (onerror) fnCall(onerror, proxy, retargetEvent(e)); };
            const onCloseWrap = (e) => { if (onclose) fnCall(onclose, proxy, retargetEvent(e)); };
            if (wSetOnOpen) wSetOnOpen(real, onOpenWrap); else real.onopen = onOpenWrap;
            if (wSetOnMessage) wSetOnMessage(real, onMsgWrap); else real.onmessage = onMsgWrap;
            if (wSetOnError) wSetOnError(real, onErrWrap); else real.onerror = onErrWrap;
            if (wSetOnClose) wSetOnClose(real, onCloseWrap); else real.onclose = onCloseWrap;
            for (let i = 0; i < listenerEntries.length; i += 1) {
              const p = listenerEntries[i];
              if (wAddEL) wAddEL(real, p.type, p.wrapped, p.options);
              else real.addEventListener(p.type, p.wrapped, p.options);
            }
          };

          const block = () => {
            dispatchSyntheticClose(1008, 'Blocked');
          };

          const locInfo = readWinLoc();
          runWsGuardPreflight(normalizedHref, hostname, hasCredentials, locInfo.proto, locInfo.origin, locInfo.winOrigin, () => closedEarly, openReal, block);
          return proxy;
        }
        GuardedWebSocket.CONNECTING = 0; GuardedWebSocket.OPEN = 1; GuardedWebSocket.CLOSING = 2; GuardedWebSocket.CLOSED = 3;
        GuardedWebSocket.prototype = wProto;
        try {
          ObjectDefineProperty(wProto, 'constructor', {
            value: GuardedWebSocket,
            writable: true,
            configurable: true,
          });
        } catch {}
        markGuarded(GuardedWebSocket);
        targetWin.WebSocket = GuardedWebSocket;
      }

      const NativeWSS = typeof targetWin.WebSocketStream === 'function' ? targetWin.WebSocketStream : null;
      if (NativeWSS && !NativeWSS.__dsbGuarded) {
        const wssProto = NativeWSS.prototype;
        const wssUrl = getterOf(wssProto, 'url');
        const wssOpened = getterOf(wssProto, 'opened');
        const wssClosed = getterOf(wssProto, 'closed');
        const wssClose = wssProto && typeof wssProto.close === 'function' ? uncurry(wssProto.close) : null;
        function GuardedWebSocketStream(url, options) {
          if (!(this instanceof GuardedWebSocketStream)) {
            throw new NativeTypeError("Failed to construct 'WebSocketStream': Please use the 'new' operator.");
          }
          const { normalizedHref, hostname, hasCredentials } = parseWinWsUrl(url, 'WebSocketStream');
          let safeOptions;
          if (options !== undefined && options !== null) {
            if (typeof options !== 'object') {
              throw new NativeTypeError("Failed to construct 'WebSocketStream': The provided value is not of type 'WebSocketStreamOptions'.");
            }
            safeOptions = {};
            if (options.protocols !== undefined) safeOptions.protocols = coerceProtocols(options.protocols);
            if (options.signal !== undefined) safeOptions.signal = options.signal;
          }
          let real = null;
          let closedEarly = false;
          let resolveOpened, rejectOpened, resolveClosed, rejectClosed;
          const openedPromise = new NativePromise((resolve, reject) => { resolveOpened = resolve; rejectOpened = reject; });
          const closedPromise = new NativePromise((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });
          const makeBlockedError = () => (NativeDOMException
            ? new NativeDOMException('WebSocket blocked by security policy.', 'SecurityError')
            : new NativeSyntaxError('WebSocket blocked by security policy.'));
          const openReal = () => {
            if (closedEarly) return;
            try {
              real = safeOptions !== undefined ? new NativeWSS(normalizedHref, safeOptions) : new NativeWSS(normalizedHref);
            } catch (err) {
              rejectOpened(err);
              rejectClosed(err);
              return;
            }
            const realOpened = wssOpened ? wssOpened(real) : real.opened;
            const realClosed = wssClosed ? wssClosed(real) : real.closed;
            promiseThen(realOpened, resolveOpened, rejectOpened);
            promiseThen(realClosed, resolveClosed, rejectClosed);
          };
          const block = () => {
            const err = makeBlockedError();
            rejectOpened(err);
            rejectClosed(err);
          };
          const streamProxy = ObjectCreate(GuardedWebSocketStream.prototype);
          ObjectDefineProperties(streamProxy, {
            url: { get() { return real ? (wssUrl ? wssUrl(real) : real.url) : normalizedHref; }, enumerable: true, configurable: true },
            opened: { get() { return openedPromise; }, enumerable: true, configurable: true },
            closed: { get() { return closedPromise; }, enumerable: true, configurable: true },
            close: {
              value(closeInfo) {
                closedEarly = true;
                if (real) {
                  if (wssClose) wssClose(real, closeInfo);
                  else real.close(closeInfo);
                } else {
                  const err = makeBlockedError();
                  rejectOpened(err);
                  rejectClosed(err);
                }
              },
              writable: true,
              enumerable: true,
              configurable: true,
            },
          });
          const locInfo = readWinLoc();
          runWsGuardPreflight(normalizedHref, hostname, hasCredentials, locInfo.proto, locInfo.origin, locInfo.winOrigin, () => closedEarly, openReal, block);
          return streamProxy;
        }
        GuardedWebSocketStream.prototype = NativeWSS.prototype;
        try {
          ObjectDefineProperty(NativeWSS.prototype, 'constructor', {
            value: GuardedWebSocketStream,
            writable: true,
            configurable: true,
          });
        } catch {}
        markGuarded(GuardedWebSocketStream);
        targetWin.WebSocketStream = GuardedWebSocketStream;
      }

      // Guard synchronous same-origin popup/iframe WindowProxy creation (window.open('about:blank'),
      // iframe.contentWindow, and indexed window[i] subframes) before browser-process CDP
      // Target.attachedToTarget -> Page.addScriptToEvaluateOnNewDocument can run.
      if (!isWorkerScope) {
        const winLenDesc = getOwnDesc(targetWin, 'length');
        const winLengthGet = winLenDesc && typeof winLenDesc.get === 'function'
          ? uncurry(winLenDesc.get)
          : getterOf(getProtoOf(targetWin), 'length');
        const guardChildFrames = () => {
          try {
            const len = winLengthGet ? winLengthGet(targetWin) : targetWin.length;
            if (typeof len === 'number' && len > 0) {
              for (let i = 0; i < len; i += 1) {
                try {
                  const child = targetWin[i];
                  if (!child || child === targetWin) continue;
                  // Rely on installOnWindow's O(1) __dsbGuarded check on the active realm's
                  // constructors instead of caching WindowProxy identities (which may initially
                  // be cross-origin and later navigate to same-origin / about:blank, or reset
                  // their inner Window via document.open()).
                  installOnWindow(child, false);
                } catch {}
              }
            }
          } catch {}
        };
        if (typeof targetWin.open === 'function' && !targetWin.open.__dsbGuarded) {
          const origOpen = targetWin.open;
          const guardedOpen = function open() {
            const popup = fnApply(origOpen, targetWin, arguments);
            if (popup && popup !== targetWin) {
              try { installOnWindow(popup, false); } catch {}
            }
            return popup;
          };
          markGuarded(guardedOpen);
          try {
            ObjectDefineProperty(targetWin, 'open', {
              value: guardedOpen,
              writable: true,
              configurable: true,
            });
          } catch {
            try { targetWin.open = guardedOpen; } catch {}
          }
        }
        const wrapWindowGetter = (ctorName, propName, extractWin) => {
          try {
            const Ctor = targetWin[ctorName];
            const proto = Ctor && Ctor.prototype;
            if (!proto) return;
            const desc = getOwnDesc(proto, propName);
            if (!desc || typeof desc.get !== 'function' || desc.get.__dsbGuarded) return;
            const origGet = uncurry(desc.get);
            const wrappedGet = function () {
              const val = origGet(this);
              try {
                const win = extractWin(val);
                if (win && win !== targetWin) installOnWindow(win, false);
              } catch {}
              return val;
            };
            markGuarded(wrappedGet);
            ObjectDefineProperty(proto, propName, {
              get: wrappedGet,
              set: desc.set,
              enumerable: desc.enumerable,
              configurable: true,
            });
          } catch {}
        };
        wrapWindowGetter('HTMLIFrameElement', 'contentWindow', (v) => v);
        wrapWindowGetter('HTMLIFrameElement', 'contentDocument', (d) => d && d.defaultView);
        wrapWindowGetter('HTMLFrameElement', 'contentWindow', (v) => v);
        wrapWindowGetter('HTMLFrameElement', 'contentDocument', (d) => d && d.defaultView);
        wrapWindowGetter('HTMLObjectElement', 'contentWindow', (v) => v);
        wrapWindowGetter('HTMLObjectElement', 'contentDocument', (d) => d && d.defaultView);

        const wrapDomMutator = (ctorName, methodName) => {
          try {
            const Ctor = targetWin[ctorName];
            const proto = Ctor && Ctor.prototype;
            if (!proto || typeof proto[methodName] !== 'function' || proto[methodName].__dsbGuarded) return;
            const origFn = proto[methodName];
            const wrapped = function () {
              const res = fnApply(origFn, this, arguments);
              guardChildFrames();
              return res;
            };
            markGuarded(wrapped);
            ObjectDefineProperty(proto, methodName, {
              value: wrapped,
              writable: true,
              configurable: true,
            });
          } catch {}
        };
        wrapDomMutator('Node', 'appendChild');
        wrapDomMutator('Node', 'insertBefore');
        wrapDomMutator('Node', 'replaceChild');
        wrapDomMutator('Element', 'append');
        wrapDomMutator('Element', 'prepend');
        wrapDomMutator('Element', 'after');
        wrapDomMutator('Element', 'before');
        wrapDomMutator('Element', 'replaceWith');
        wrapDomMutator('Element', 'replaceChildren');
        wrapDomMutator('Element', 'insertAdjacentHTML');
        wrapDomMutator('Element', 'insertAdjacentElement');
        wrapDomMutator('Element', 'setHTMLUnsafe');
        wrapDomMutator('CharacterData', 'after');
        wrapDomMutator('CharacterData', 'before');
        wrapDomMutator('CharacterData', 'replaceWith');
        wrapDomMutator('DocumentType', 'after');
        wrapDomMutator('DocumentType', 'before');
        wrapDomMutator('DocumentType', 'replaceWith');
        wrapDomMutator('Document', 'append');
        wrapDomMutator('Document', 'prepend');
        wrapDomMutator('Document', 'replaceChildren');
        wrapDomMutator('Document', 'write');
        wrapDomMutator('Document', 'writeln');
        // Wrap 3+ arg Document.prototype.open(url, name, features), which invokes Blink's
        // C++ DOMWindow::open() directly (bypassing window.open) and synchronously returns
        // a new WindowProxy before browser-process Target.attachedToTarget can inject guards.
        try {
          const DocCtor = targetWin.Document;
          const docProto = DocCtor && DocCtor.prototype;
          if (docProto && typeof docProto.open === 'function' && !docProto.open.__dsbGuarded) {
            const origDocOpen = docProto.open;
            const wrappedDocOpen = function () {
              const res = fnApply(origDocOpen, this, arguments);
              try {
                if (res && res !== this && res !== targetWin) {
                  installOnWindow(res, false);
                }
              } catch {}
              guardChildFrames();
              return res;
            };
            markGuarded(wrappedDocOpen);
            ObjectDefineProperty(docProto, 'open', {
              value: wrappedDocOpen,
              writable: true,
              configurable: true,
            });
          }
        } catch {}
        wrapDomMutator('ShadowRoot', 'append');
        wrapDomMutator('ShadowRoot', 'prepend');
        wrapDomMutator('ShadowRoot', 'replaceChildren');
        wrapDomMutator('ShadowRoot', 'setHTMLUnsafe');
        wrapDomMutator('Range', 'insertNode');
        wrapDomMutator('Range', 'surroundContents');
        const wrapHtmlSetter = (ctorName, propName) => {
          try {
            const Ctor = targetWin[ctorName];
            const proto = Ctor && Ctor.prototype;
            const desc = proto ? getOwnDesc(proto, propName) : null;
            if (desc && typeof desc.set === 'function' && !desc.set.__dsbGuarded) {
              const origSet = uncurry(desc.set);
              const wrappedSet = function (v) {
                origSet(this, v);
                guardChildFrames();
              };
              markGuarded(wrappedSet);
              ObjectDefineProperty(proto, propName, {
                get: desc.get,
                set: wrappedSet,
                enumerable: desc.enumerable,
                configurable: true,
              });
            }
          } catch {}
        };
        wrapHtmlSetter('Element', 'innerHTML');
        wrapHtmlSetter('Element', 'outerHTML');
        wrapHtmlSetter('ShadowRoot', 'innerHTML');
        guardChildFrames();
      }
    } catch (err) {
      if (isRoot) throw err;
    }
  };
  installOnWindow(globalThis, true);
})();`
}

export const WS_GUARD_INIT_SCRIPT = createWsGuardInitScript()

/**
 * Install CDP Fetch + WebSocket SSRF metadata guard onto a gateway session.
 * Uses browser-level Fetch.enable when supported (covering pages, OOPIFs, Dedicated Workers,
 * SharedWorkers, and ServiceWorkers) and falls back to per-session Fetch + worker guards.
 */
export function installCdpNavigationGuard(gateway, { dnsLookup, pacOnly = false, hasGuardProxy = !pacOnly } = {}) {
  // Only inject the JS WebSocket/DOM init-script shim when no local IP-pinned TCP guardProxy
  // sits in front (pacOnly mode). When guardProxy is active, all non-loopback WS/WSS traffic
  // (including link-local 169.254.0.0/16 & fe80::/10 via <-loopback>) is blocked at TCP CONNECT
  // time without wrapping native WebSocket or hot DOM mutators.
  const needsJsWsGuard = !hasGuardProxy
  const guardNonce = needsJsWsGuard ? randomBytes(16).toString('hex') : ''
  const wsGuardScript = needsJsWsGuard ? createWsGuardInitScript({ allowLoopback: true, guardNonce }) : null
  let browserFetchEnabled = false

  const isAllowed = async (rawUrl, { navigation = false } = {}) => {
    if (!safeBrowserRequestUrl(rawUrl, { navigation })) return false
    if (/^(?:https?|wss?):/i.test(rawUrl)) {
      let host = ''
      try { host = new URL(rawUrl).hostname } catch { return false }
      if (isMetadataBrowserHost(host)) return false
      if (await hostResolvesToMetadata(host, dnsLookup, 1500, { failClosed: pacOnly })) return false
    }
    return true
  }

  const fetchPatterns = buildFetchEnablePatterns({ pacOnly: Boolean(pacOnly && wsGuardScript) })

  const onPaused = async (evt) => {
    const { requestId, request, resourceType, sessionId, responseStatusCode, responseErrorReason } = evt
    if (!requestId) return
    const sendOpts = sessionId ? { sessionId } : {}
    if (responseStatusCode !== undefined || responseErrorReason !== undefined) {
      if (pacOnly && wsGuardScript) {
        await handlePacCspResponsePaused(gateway.transport, evt, sendOpts)
      } else {
        await gateway.transport.send('Fetch.continueResponse', { requestId }, sendOpts).catch(() => {})
      }
      return
    }
    const reqUrl = String(request?.url ?? '')
    let parsedGuardUrl = null
    if (reqUrl.includes(WS_GUARD_PATH)) {
      try { parsedGuardUrl = new URL(reqUrl) } catch {}
    }
    if (wsGuardScript && parsedGuardUrl?.pathname === WS_GUARD_PATH && parsedGuardUrl.searchParams.has('u')) {
      const targetWsUrl = parsedGuardUrl.searchParams.get('u') ?? ''
      const reqId = parsedGuardUrl.searchParams.get('r') ?? ''
      let verdict = computeWsGuardBlockToken(guardNonce, targetWsUrl, reqId)
      try {
        if (await isAllowed(targetWsUrl, { navigation: false })) {
          verdict = computeWsGuardToken(guardNonce, targetWsUrl, reqId)
        }
      } catch {
        verdict = computeWsGuardBlockToken(guardNonce, targetWsUrl, reqId)
      }
      await gateway.transport.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
          // Allow sandboxed iframes (opaque Origin: null) to read the session-nonce-bound verdict.
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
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
      // Terminate only the worker's JS execution; Target.closeTarget on a dedicated worker
      // can tear down its parent renderer process in Chromium.
      await gateway.transport.send('Runtime.terminateExecution', {}, { sessionId: evt.sessionId }).catch(() => {})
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
    const cmds = []
    if (wsGuardScript) {
      const addScript = gateway.transport.send('Page.addScriptToEvaluateOnNewDocument', {
        source: wsGuardScript,
      }, { sessionId, timeoutMs: SESSION_SETUP_WAIT_MS })
      cmds.push(pacOnly ? addScript : addScript.catch(() => {}))
    }
    if (!browserFetchEnabled) {
      const enableFetch = gateway.transport.send('Fetch.enable', {
        patterns: fetchPatterns,
      }, { sessionId, timeoutMs: SESSION_SETUP_WAIT_MS })
      cmds.push(pacOnly ? enableFetch : enableFetch.catch(() => {}))
    }
    if (cmds.length > 0) await Promise.all(cmds)
  })

  if (pacOnly && wsGuardScript) {
    // In pac-only proxy mode there is no local TCP guardProxy, so guard Dedicated Workers,
    // SharedWorkers, and ServiceWorkers before their first JS line runs (fail-closed: never
    // swallow wsGuardScript or per-session Fetch.enable errors when browserFetchEnabled is false).
    gateway.setWorkerGuard(async (_info, workerSessionId) => {
      const evalGuard = gateway.transport.send('Runtime.evaluate', {
        expression: wsGuardScript,
      }, { sessionId: workerSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).then((res) => {
        if (res?.exceptionDetails) {
          const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'unknown error'
          throw new Error(`Worker WS guard script failed: ${desc}`)
        }
      })
      const cmds = [
        gateway.transport.send('Network.enable', {}, { sessionId: workerSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }).catch(() => {}),
        evalGuard,
      ]
      if (!browserFetchEnabled) {
        cmds.push(
          gateway.transport.send('Fetch.enable', {
            patterns: fetchPatterns,
          }, { sessionId: workerSessionId, timeoutMs: SESSION_SETUP_WAIT_MS }),
        )
      }
      await Promise.all(cmds)
    })
  }

  const enableBrowserFetch = async () => {
    try {
      await gateway.transport.send('Fetch.enable', {
        patterns: fetchPatterns,
      }, { timeoutMs: SESSION_SETUP_WAIT_MS })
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
  try {
    await gateway.initialize()
  } catch (err) {
    await transport.close().catch(() => {})
    throw err
  }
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
  let guardProxy = null
  let launched = null
  let transport = null
  let usedHeadless = Boolean(headless)
  let lastErr = null
  try {
    const profileDir = userDataDir || (ephemeralDir = await mkdtemp(join(tmpdir(), 'dsb-cdp-profile-')))
    await mkdir(profileDir, { recursive: true })

    const envHasProxy = hasEnvProxy(process.env)
    const osProxy = (!envHasProxy && !upstreamResolver)
      ? await detectSystemProxy().catch(() => ({ kind: 'none' }))
      : null
    const pacOnly = osProxy?.kind === 'pac-only'

    if (!pacOnly) {
      guardProxy = await createBrowserGuardProxy({
        dnsLookup,
        upstreamResolver,
        ...(envHasProxy || upstreamResolver ? {} : { detectSystemProxy }),
      })
    }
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

    transport = new CdpTransport()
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
        await transport.send('Browser.close', {}, { timeoutMs: 2_000 }).catch(() => {})
        await transport.close().catch(() => {})
        // Allow Chromium to finish graceful profile/SQLite flushing and SingletonLock removal
        // after Browser.close before escalating to killProcessTree (especially on Windows where
        // taskkill /F terminates immediately).
        const exitedCleanly = await waitForChildExit(launched.child, 1_500)
        if (!exitedCleanly && launched.child.exitCode === null && launched.child.signalCode === null) {
          killProcessTree(launched.child)
          // Cover POSIX's 800ms SIGTERM -> SIGKILL escalation so userDataDir locks are released
          // before close() returns or removes ephemeralDir.
          await waitForChildExit(launched.child, 1_500)
        }
        await guardProxy?.close?.().catch(() => {})
        if (ephemeralDir) await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {})
      },
    }
  } catch (err) {
    await transport?.close?.().catch(() => {})
    if (launched?.child) {
      killProcessTree(launched.child)
      await waitForChildExit(launched.child, 1_500)
    }
    await guardProxy?.close?.().catch(() => {})
    if (ephemeralDir) await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}
