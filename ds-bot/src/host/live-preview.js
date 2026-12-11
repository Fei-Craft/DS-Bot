// Live Preview Side App: safe localhost/127.0.0.1 preview proxy and visual verification
// tools beside a Bot's own chat. Strictly separate from `open_canvas` (/api/bot-canvas),
// whose static HTML sandbox (`connect-src 'none'`) stays completely untouched.
//
// Security invariants:
// 1. Only loopback targets (`localhost`, `127.0.0.1`, `127.x.y.z`, `[::1]`) without
//    embedded credentials are accepted; external hosts, link-local metadata IPs, and
//    wildcards (`0.0.0.0`, `[::]`) are refused fail-closed.
// 2. DS Bot's own host port is refused across every loopback alias so a previewed dev
//    server can never proxy or reach `/api/bot`.
// 3. Two-layer sandboxed delivery (`/api/bot-live-preview/<ticket>/...` outer static
//    wrapper with `script-src 'none'` -> `/api/bot-live-preview/doc/<ticket>/...` inner
//    proxied frame with `sandbox="allow-scripts allow-forms"` and NO `allow-same-origin`):
//    the previewed page executes in an opaque origin, `connect-src` is pinned strictly
//    to its own ticket prefix, upstream cookies stay isolated in a per-ticket host-side
//    jar (never touching DS Bot's browser cookies), and off-target redirects are refused.
import http from 'node:http'
import https from 'node:https'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from './tools.js'

export const LIVE_PREVIEW_ROUTE = '/api/bot-live-preview'
const DOC_SEGMENT = 'doc'
const BRIDGE_FILE = '__dsb_live_preview_bridge.js'
const TICKET_ID_RE = /^[A-Za-z0-9_-]{16,64}$/
const TICKET_TTL_MS = 30 * 60_000
const MAX_TICKETS = 24
const MAX_REQ_BYTES = 8 * 1024 * 1024
const MAX_HTML_BYTES = 8 * 1024 * 1024
const MAX_RESP_BYTES = 32 * 1024 * 1024
const PROXY_TIMEOUT_MS = 15_000
const MAX_INSPECT_REDIRECTS = 8
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const STRIP_INSPECT_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'accept-encoding',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
])
const STRIP_INSPECT_RES_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'keep-alive',
  'content-encoding',
  'content-length',
])

export const LIVE_PREVIEW_ENDPOINTS = [
  'live-preview-open',
  'live-preview-update',
  'live-preview-list',
  'live-preview-close',
  'live-preview-inspect',
]

export const APPEARANCES = new Set(['system', 'light', 'dark'])
export const VIEWPORTS = {
  fit: null,
  desktop: { width: 1280, height: 800 },
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 844 },
}
export const ZOOMS = new Set([100, 150, 200])

const FRAME_AUTH_HEADER = 'x-dsb-preview-frame'
const FRAME_AUTH_QUERY = '__dsb_ft'
const MAX_FRAME_TOKENS = 16

const STRIP_UPSTREAM_HEADERS = new Set([
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'set-cookie',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'www-authenticate',
  'clear-site-data',
  'report-to',
  'nel',
])

const EXPOSABLE_CORS_RES_HEADERS = new Set([
  'content-disposition',
  'content-range',
  'etag',
  'link',
  'location',
  'retry-after',
  'x-request-id',
  'x-total-count',
])

const ALLOWED_PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const ALLOWED_PROXY_METHODS_HEADER = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS'
const HEADER_TOKEN_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/
const MAX_PREFLIGHT_ALLOW_HEADERS = 64
const STRIP_PROXY_REQ_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'expect',
  'cookie',
  'origin',
  'referer',
  'forwarded',
  'via',
  'x-real-ip',
  FRAME_AUTH_HEADER,
  'access-control-request-method',
  'access-control-request-headers',
  'access-control-request-private-network',
])

function isForbiddenProxyReqHeader(lower, connectionTokens) {
  if (!HEADER_TOKEN_RE.test(lower)) return true
  if (STRIP_PROXY_REQ_HEADERS.has(lower)) return true
  if (connectionTokens?.has(lower)) return true
  if (lower.startsWith('sec-') || lower.startsWith('x-forwarded-') || lower.startsWith('proxy-')) return true
  return false
}

function isForbiddenProxyResHeader(lower, connectionTokens) {
  if (!HEADER_TOKEN_RE.test(lower)) return true
  if (STRIP_UPSTREAM_HEADERS.has(lower)) return true
  if (connectionTokens?.has(lower)) return true
  if (
    lower.startsWith('access-control-')
    || lower.startsWith('proxy-')
    || lower.startsWith('sec-')
    || lower.startsWith('x-forwarded-')
  ) return true
  return false
}

function parseConnectionTokens(connectionHeader) {
  const raw = Array.isArray(connectionHeader) ? connectionHeader.join(',') : String(connectionHeader ?? '')
  if (raw.trim() === '') return undefined
  const tokens = new Set()
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase()
    if (token !== '') tokens.add(token)
  }
  return tokens.size > 0 ? tokens : undefined
}

function sanitizePreflightAllowHeaders(rawRequested) {
  const raw = Array.isArray(rawRequested) ? rawRequested.join(',') : String(rawRequested ?? '')
  if (raw.trim() === '') return { headerValue: '', hasFrameAuth: false }
  const allowed = []
  const seen = new Set()
  let hasFrameAuth = false
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase()
    if (token === '' || seen.has(token)) continue
    if (token === FRAME_AUTH_HEADER) {
      hasFrameAuth = true
      seen.add(token)
      allowed.push(token)
      if (allowed.length >= MAX_PREFLIGHT_ALLOW_HEADERS) break
      continue
    }
    if (isForbiddenProxyReqHeader(token)) continue
    seen.add(token)
    allowed.push(token)
    if (allowed.length >= MAX_PREFLIGHT_ALLOW_HEADERS) break
  }
  return { headerValue: allowed.join(', '), hasFrameAuth }
}

function exposedCorsHeaders(headers) {
  const names = []
  for (const key of Object.keys(headers)) {
    if (EXPOSABLE_CORS_RES_HEADERS.has(key)) names.push(key)
  }
  return names.length > 0 ? names.join(', ') : undefined
}

function isStaticSubresourceType(contentType, { isJs, isCss }) {
  if (isJs || isCss) return true
  return contentType.startsWith('font/')
    || contentType.startsWith('image/')
    || contentType.startsWith('audio/')
    || contentType.startsWith('video/')
    || contentType === 'application/wasm'
    || contentType === 'application/font-woff'
    || contentType === 'application/font-woff2'
    || contentType === 'application/vnd.ms-fontobject'
}

function constantTimeMatch(candidate, expected) {
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function mintFrameToken(ticket) {
  const token = randomBytes(24).toString('base64url')
  ticket.frameTokens.add(token)
  while (ticket.frameTokens.size > MAX_FRAME_TOKENS) {
    const oldest = ticket.frameTokens.values().next().value
    if (oldest === undefined) break
    ticket.frameTokens.delete(oldest)
  }
  return token
}

function verifyFrameToken(ticket, candidate) {
  if (typeof candidate !== 'string' || candidate === '' || ticket.frameTokens.size === 0) return false
  let matched = false
  for (const token of ticket.frameTokens) {
    if (constantTimeMatch(candidate, token)) matched = true
  }
  return matched
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/forbidden' })

const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))

function isLoopbackIpv4(host) {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (m === null) return false
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255
}

export function isLoopbackHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '::1' || isLoopbackIpv4(host)
}

function effectivePort(parsed) {
  if (parsed.port !== '') return parsed.port
  return parsed.protocol === 'https:' ? '443' : '80'
}

export function isSameHostPort(parsed, hostOrigin) {
  if (typeof hostOrigin !== 'string' || hostOrigin === '') return false
  let hostUrl
  try { hostUrl = new URL(hostOrigin) } catch { return false }
  if (!isLoopbackHostname(parsed.hostname)) return false
  return effectivePort(parsed) === effectivePort(hostUrl)
}

export function validateLoopbackUrl(rawUrl, { hostOrigin = '' } = {}) {
  const raw = String(rawUrl ?? '').trim()
  if (raw === '') throw invalid('A localhost URL is required (for example http://127.0.0.1:5173/).')
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw invalid('Live preview URL is not a valid URL.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid('Live preview only supports http:// or https:// loopback URLs.')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw invalid('Live preview URL must not include embedded credentials.')
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw forbidden('Live preview only allows loopback addresses (localhost, 127.0.0.1, or [::1]).')
  }
  if (isSameHostPort(parsed, hostOrigin)) {
    throw forbidden('Live preview cannot target the active DS Bot host port itself.')
  }
  return {
    href: parsed.href,
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: effectivePort(parsed),
    pathname: parsed.pathname || '/',
    search: parsed.search || '',
    hash: parsed.hash || '',
  }
}

export function parseLivePreviewRoute(pathname) {
  const prefix = `${LIVE_PREVIEW_ROUTE}/`
  if (typeof pathname !== 'string' || !pathname.startsWith(prefix)) return undefined
  const rest = pathname.slice(prefix.length)
  const segments = rest.split('/')
  let layer = 'wrapper'
  let ticketId
  let assetRest
  if (segments[0] === DOC_SEGMENT) {
    if (segments.length < 3) return undefined
    layer = 'doc'
    ticketId = segments[1] ?? ''
    assetRest = segments.slice(2).join('/')
  } else {
    if (segments.length < 2) return undefined
    ticketId = segments[0] ?? ''
    assetRest = segments.slice(1).join('/')
  }
  if (!TICKET_ID_RE.test(ticketId)) return undefined
  return { layer, ticketId, assetRest }
}

export function normalizeAppearance(value, fallback = 'system') {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return APPEARANCES.has(clean) ? clean : fallback
}

export function normalizeViewport(value, fallback = 'fit') {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return Object.hasOwn(VIEWPORTS, clean) ? clean : fallback
}

export function normalizeZoom(value, fallback = 100) {
  const num = Number(value)
  return ZOOMS.has(num) ? num : fallback
}

function errorPage(status, message, { cors = false } = {}) {
  const body = Buffer.from(`<!doctype html><meta charset="utf-8"><title>Live Preview</title><style>body{font:13px/1.6 system-ui,sans-serif;padding:28px;color:#555;background:#fafafa;margin:0}h3{margin:0 0 6px;font-size:14px;color:#222}p{margin:0}</style><h3>Live Preview</h3><p>${esc(message)}</p>`, 'utf8')
  return {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(cors ? { 'access-control-allow-origin': '*' } : {}),
    },
    body,
  }
}

// Lightweight bridge injected into proxied HTML inside the opaque sandboxed iframe:
// 1. Prevents SecurityError crashes when previewed SPAs touch localStorage/sessionStorage/history.
// 2. Rewrites root-relative fetch/XHR/EventSource URLs onto the ticket prefix so API calls work.
// 3. Applies light/dark theme overrides via initial attribute + postMessage from the panel toolbar.
const BRIDGE_SCRIPT = `(function(){
  if (window.__dsbLivePreviewBridge) return;
  window.__dsbLivePreviewBridge = true;
  var script = document.currentScript;
  var prefix = (script && script.getAttribute('data-prefix')) || '';
  var appearance = (script && script.getAttribute('data-appearance')) || 'system';
  var targetOrigin = (script && script.getAttribute('data-target-origin')) || '';
  var frameToken = (script && script.getAttribute('data-frame-token')) || '';
  if (script && typeof script.removeAttribute === 'function') {
    try { script.removeAttribute('data-frame-token'); } catch (_) {}
  }
  var proxyOrigin = '';
  try {
    if (script && script.src) proxyOrigin = new URL(script.src).origin;
    else if (document.baseURI) proxyOrigin = new URL(document.baseURI).origin;
  } catch (_) {}

  function makeMemoryStorage(){
    var map = Object.create(null);
    return {
      get length(){ return Object.keys(map).length; },
      key: function(i){ return Object.keys(map)[i] || null; },
      getItem: function(k){ return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem: function(k, v){ map[String(k)] = String(v); },
      removeItem: function(k){ delete map[String(k)]; },
      clear: function(){ map = Object.create(null); }
    };
  }
  function guardStorage(name){
    try { var s = window[name]; s.setItem('__dsb_probe','1'); s.removeItem('__dsb_probe'); }
    catch (_) { try { Object.defineProperty(window, name, { value: makeMemoryStorage(), configurable: true }); } catch (_2) {} }
  }
  guardStorage('localStorage');
  guardStorage('sessionStorage');

  if (window.history) {
    ['pushState', 'replaceState'].forEach(function(fn){
      var orig = window.history[fn];
      if (typeof orig !== 'function') return;
      window.history[fn] = function(state, title, url){
        try { return orig.call(this, state, title, url); } catch (_) { return undefined; }
      };
    });
  }

  function urlStringOf(raw){
    if (typeof raw === 'string') return raw;
    if (raw && typeof raw === 'object' && typeof raw.href === 'string') return raw.href;
    return null;
  }
  function rewriteUrl(raw){
    var text = urlStringOf(raw);
    if (text === null || !prefix) return raw;
    if (text.startsWith('/') && !text.startsWith('//')) {
      try {
        var rel = new URL(text, 'http://lp.invalid');
        if (rel.pathname === prefix || rel.pathname.startsWith(prefix + '/')
          || rel.pathname.startsWith('/api/bot-live-preview/')
          || rel.pathname.startsWith('/api/bot-canvas/')) {
          return text;
        }
        return prefix + rel.pathname + rel.search + rel.hash;
      } catch (_) {
        return text;
      }
    }
    if (proxyOrigin || targetOrigin) {
      try {
        var parsed = new URL(text, document.baseURI);
        if (proxyOrigin && parsed.origin === proxyOrigin) {
          if (parsed.pathname !== prefix && !parsed.pathname.startsWith(prefix + '/')
            && !parsed.pathname.startsWith('/api/bot-live-preview/')
            && !parsed.pathname.startsWith('/api/bot-canvas/')) {
            return proxyOrigin + prefix + parsed.pathname + parsed.search + parsed.hash;
          }
        } else if (targetOrigin && parsed.origin === targetOrigin) {
          return (proxyOrigin || '') + prefix + parsed.pathname + parsed.search + parsed.hash;
        }
      } catch (_) {}
    }
    return text;
  }
  function isProxiedUrl(raw){
    var text = urlStringOf(raw);
    if (text === null || !prefix || !proxyOrigin) return false;
    try {
      var parsed = new URL(text, document.baseURI);
      return parsed.origin === proxyOrigin && (parsed.pathname === prefix || parsed.pathname.startsWith(prefix + '/'));
    } catch (_) {
      return false;
    }
  }
  function attachFrameHeader(existing){
    if (!frameToken) return existing;
    var h = new Headers(existing || undefined);
    h.set('${FRAME_AUTH_HEADER}', frameToken);
    return h;
  }
  if (typeof window.Request === 'function') {
    var OrigRequest = window.Request;
    var WrappedRequest = function(input, init){
      var inputText = urlStringOf(input);
      if (inputText !== null) {
        var nextUrl = rewriteUrl(inputText);
        var nextInit = init;
        if (isProxiedUrl(nextUrl)) {
          nextInit = Object.assign({}, init || {});
          if (nextInit.credentials === 'include') nextInit.credentials = 'omit';
          if (frameToken) nextInit.headers = attachFrameHeader(nextInit.headers);
        }
        return new OrigRequest(nextUrl, nextInit);
      }
      if (input && typeof input === 'object' && typeof input.url === 'string') {
        var nextReqInit = init;
        if (isProxiedUrl(input.url)) {
          if ((init && init.credentials === 'include') || (frameToken && init && init.headers)) {
            nextReqInit = Object.assign({}, init || {});
            if (nextReqInit.credentials === 'include') nextReqInit.credentials = 'omit';
            if (frameToken && init && init.headers) nextReqInit.headers = attachFrameHeader(init.headers);
          }
        }
        return new OrigRequest(input, nextReqInit);
      }
      return new OrigRequest(input, init);
    };
    WrappedRequest.prototype = OrigRequest.prototype;
    window.Request = WrappedRequest;
  }
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init){
      var inputText = urlStringOf(input);
      if (inputText !== null) {
        var nextUrl = rewriteUrl(inputText);
        var nextInit = init;
        if (isProxiedUrl(nextUrl)) {
          nextInit = Object.assign({}, init || {});
          if (nextInit.credentials === 'include') nextInit.credentials = 'omit';
          if (frameToken) nextInit.headers = attachFrameHeader(nextInit.headers);
        }
        return origFetch(nextUrl, nextInit);
      }
      if (input && typeof input === 'object' && typeof input.url === 'string') {
        var next = rewriteUrl(input.url);
        var proxied = isProxiedUrl(next);
        var wantsInclude = (init && init.credentials === 'include')
          || ((!init || init.credentials === undefined) && input.credentials === 'include');
        var needsAuth = proxied && Boolean(frameToken) && !(input.headers && typeof input.headers.has === 'function' && input.headers.has('${FRAME_AUTH_HEADER}') && !(init && init.headers));
        var reqInit = proxied && wantsInclude ? Object.assign({}, init || {}, { credentials: 'omit' }) : init;
        if (next === input.url && (!proxied || (!wantsInclude && !needsAuth))) {
          return origFetch(input, reqInit);
        }
        var m = String((reqInit && reqInit.method) || input.method || 'GET').toUpperCase();
        var baseHeaders = (reqInit && reqInit.headers) || input.headers;
        var finalHeaders = needsAuth ? attachFrameHeader(baseHeaders) : baseHeaders;
        if (m === 'GET' || m === 'HEAD') {
          return origFetch(next, Object.assign({ method: m, signal: input.signal }, reqInit || {}, { headers: finalHeaders }, proxied && wantsInclude ? { credentials: 'omit' } : {}));
        }
        return input.arrayBuffer().then(function(buf){
          var merged = Object.assign({ method: m, signal: input.signal }, reqInit || {}, { headers: finalHeaders });
          if (merged.body === undefined && buf.byteLength > 0) merged.body = buf;
          if (proxied && wantsInclude) merged.credentials = 'omit';
          return origFetch(next, merged);
        });
      }
      return origFetch(input, init);
    };
  }
  if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
    var origOpen = window.XMLHttpRequest.prototype.open;
    var origSend = window.XMLHttpRequest.prototype.send;
    var origSetHeader = window.XMLHttpRequest.prototype.setRequestHeader;
    window.XMLHttpRequest.prototype.open = function(method, url){
      var args = Array.prototype.slice.call(arguments);
      var urlText = urlStringOf(url);
      if (urlText !== null) {
        var next = rewriteUrl(urlText);
        args[1] = next;
        this.__dsbProxied = isProxiedUrl(next);
      } else {
        this.__dsbProxied = false;
      }
      this.__dsbAuthAttached = false;
      return origOpen.apply(this, args);
    };
    window.XMLHttpRequest.prototype.send = function(){
      if (this.__dsbProxied) {
        if (this.withCredentials) {
          try { this.withCredentials = false; } catch (_) {}
        }
        if (frameToken && !this.__dsbAuthAttached) {
          try {
            origSetHeader.call(this, '${FRAME_AUTH_HEADER}', frameToken);
            this.__dsbAuthAttached = true;
          } catch (_) {}
        }
      }
      return origSend.apply(this, arguments);
    };
  }
  if (typeof window.EventSource === 'function') {
    var OrigES = window.EventSource;
    var WrappedES = function(url, cfg){
      var next = rewriteUrl(urlStringOf(url) || String(url));
      var nextCfg = cfg;
      if (isProxiedUrl(next)) {
        if (frameToken) {
          try {
            var esUrl = new URL(next, document.baseURI);
            esUrl.searchParams.set('${FRAME_AUTH_QUERY}', frameToken);
            next = esUrl.href;
          } catch (_) {}
        }
        if (cfg && cfg.withCredentials) {
          nextCfg = Object.assign({}, cfg, { withCredentials: false });
        }
      }
      return new OrigES(next, nextCfg);
    };
    WrappedES.prototype = OrigES.prototype;
    WrappedES.CONNECTING = OrigES.CONNECTING;
    WrappedES.OPEN = OrigES.OPEN;
    WrappedES.CLOSED = OrigES.CLOSED;
    window.EventSource = WrappedES;
  }

  var origMatchMedia = typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  var schemeListeners = [];
  function effectiveDark(){
    if (appearance === 'dark') return true;
    if (appearance === 'light') return false;
    return origMatchMedia ? origMatchMedia('(prefers-color-scheme: dark)').matches : false;
  }
  if (origMatchMedia) {
    window.matchMedia = function(query){
      var mql = origMatchMedia(query);
      if (!/prefers-color-scheme/i.test(String(query))) return mql;
      var wantsDark = /dark/i.test(String(query));
      var proxy = {
        media: String(query),
        get matches(){ return wantsDark ? effectiveDark() : !effectiveDark(); },
        onchange: null,
        addEventListener: function(ev, fn){ if (ev === 'change' && typeof fn === 'function') schemeListeners.push({ fn: fn, wantsDark: wantsDark }); },
        removeEventListener: function(ev, fn){ schemeListeners = schemeListeners.filter(function(item){ return item.fn !== fn; }); },
        addListener: function(fn){ if (typeof fn === 'function') schemeListeners.push({ fn: fn, wantsDark: wantsDark }); },
        removeListener: function(fn){ schemeListeners = schemeListeners.filter(function(item){ return item.fn !== fn; }); }
      };
      return proxy;
    };
  }

  function applyAppearance(next){
    appearance = next === 'dark' || next === 'light' ? next : 'system';
    var dark = effectiveDark();
    var root = document.documentElement;
    if (root) {
      root.style.colorScheme = appearance === 'system' ? '' : appearance;
      if (appearance === 'system') {
        root.removeAttribute('data-dsb-preview-theme');
      } else {
        root.setAttribute('data-dsb-preview-theme', appearance);
        root.setAttribute('data-theme', appearance);
        root.setAttribute('data-color-scheme', appearance);
        root.classList.toggle('dark', dark);
        root.classList.toggle('light', !dark);
      }
    }
    for (var i = 0; i < schemeListeners.length; i++) {
      try { schemeListeners[i].fn({ matches: schemeListeners[i].wantsDark ? dark : !dark }); } catch (_) {}
    }
  }
  if (appearance !== 'system') {
    applyAppearance(appearance);
    document.addEventListener('DOMContentLoaded', function(){ applyAppearance(appearance); }, { once: true });
  }

  window.addEventListener('message', function(event){
    var data = event && event.data;
    if (!data || typeof data !== 'object' || data.type !== 'dsb-preview:cmd') return;
    if (data.action === 'set-appearance') {
      applyAppearance(data.appearance);
    } else if (data.action === 'reload') {
      window.location.reload();
    }
  });
})();`

export function rewriteProxiedHtml(html, { mountPrefix, appearance = 'system', targetOrigin = '', frameToken = '' }) {
  const prefix = mountPrefix.replace(/\/+$/, '')
  const safePrefix = esc(prefix)
  const safeAppearance = esc(normalizeAppearance(appearance))
  const safeTargetOrigin = typeof targetOrigin === 'string' && targetOrigin !== '' ? ` data-target-origin="${esc(targetOrigin)}"` : ''
  const safeFrameToken = typeof frameToken === 'string' && frameToken !== '' ? ` data-frame-token="${esc(frameToken)}"` : ''
  const rewritten = String(html ?? '')
    .replace(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '')
    .replace(/\b(src|href|action)=(["'])\/(?!\/|api\/bot-live-preview\/)/gi, (_m, attr, quote) => `${attr}=${quote}${prefix}/`)
    .replace(/\bsrcset=(["'])([^"']+)\1/gi, (_m, quote, value) => {
      const next = value.replace(/(^|,\s*)\/(?!\/|api\/bot-live-preview\/)/g, (_s, lead) => `${lead}${prefix}/`)
      return `srcset=${quote}${next}${quote}`
    })
  const injection = [
    `<base href="${safePrefix}/">`,
    `<script src="${safePrefix}/${BRIDGE_FILE}" data-prefix="${safePrefix}" data-appearance="${safeAppearance}"${safeTargetOrigin}${safeFrameToken}></script>`,
  ].join('\n')
  if (/<head(\s[^>]*)?>/i.test(rewritten)) {
    return rewritten.replace(/<head(\s[^>]*)?>/i, match => `${match}\n${injection}`)
  }
  if (/<html(\s[^>]*)?>/i.test(rewritten)) {
    return rewritten.replace(/<html(\s[^>]*)?>/i, match => `${match}\n<head>${injection}</head>`)
  }
  return `${injection}\n${rewritten}`
}

export function rewriteProxiedCss(css, mountPrefix) {
  const prefix = mountPrefix.replace(/\/+$/, '')
  return String(css ?? '')
    .replace(/\burl\(\s*(["']?)\/(?!\/|api\/bot-live-preview\/)/gi, (_m, quote) => `url(${quote}${prefix}/`)
    .replace(/(@import\s+)(["'])\/(?!\/|api\/bot-live-preview\/)/gi, (_m, lead, quote) => `${lead}${quote}${prefix}/`)
}

export function rewriteProxiedJs(js, mountPrefix) {
  const prefix = mountPrefix.replace(/\/+$/, '')
  return String(js ?? '')
    .replace(/(\bfrom\s*)(["'])\/(?!\/|api\/bot-live-preview\/)/g, (_m, lead, quote) => `${lead}${quote}${prefix}/`)
    .replace(/(\bimport\s*)(["'])\/(?!\/|api\/bot-live-preview\/)/g, (_m, lead, quote) => `${lead}${quote}${prefix}/`)
    .replace(/(\bimport\s*\(\s*)(["'])\/(?!\/|api\/bot-live-preview\/)/g, (_m, lead, quote) => `${lead}${quote}${prefix}/`)
}

function captureUpstreamCookies(jar, rawSetCookie) {
  const list = Array.isArray(rawSetCookie) ? rawSetCookie : (typeof rawSetCookie === 'string' ? [rawSetCookie] : [])
  for (const header of list) {
    const first = String(header).split(';', 1)[0]
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (name === '') continue
    if (value === '' || /;\s*max-age=0\b/i.test(header)) jar.delete(name)
    else jar.set(name, value)
  }
}

function cookieHeaderOf(jar) {
  if (!jar || jar.size === 0) return undefined
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function mergeCookieHeader(existingCookieHeader, jar) {
  const merged = new Map()
  if (typeof existingCookieHeader === 'string' && existingCookieHeader.trim() !== '') {
    for (const part of existingCookieHeader.split(';')) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const k = part.slice(0, eq).trim()
      const v = part.slice(eq + 1).trim()
      if (k !== '') merged.set(k, v)
    }
  }
  for (const [k, v] of jar.entries()) merged.set(k, v)
  return merged.size > 0 ? [...merged.entries()].map(([k, v]) => `${k}=${v}`).join('; ') : undefined
}

function requestSingleLoopbackHop(parsedUrl, { method, headers, body, timeoutMs, maxBytes }) {
  const client = parsedUrl.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    const succeed = (val) => {
      if (settled) return
      settled = true
      resolve(val)
    }
    const upReq = client.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }, (upRes) => {
      const status = upRes.statusCode ?? 502
      const chunks = []
      let total = 0
      if (method === 'HEAD') {
        upRes.resume()
        succeed({ status, headers: upRes.headers, body: Buffer.alloc(0) })
        return
      }
      upRes.on('data', (chunk) => {
        if (settled) return
        total += chunk.length
        if (total > maxBytes) {
          upRes.destroy()
          fail(Object.assign(new Error('Preview response exceeds the size limit.'), { code: 'bot/invalid', status: 413 }))
          return
        }
        chunks.push(chunk)
      })
      upRes.on('end', () => succeed({ status, headers: upRes.headers, body: Buffer.concat(chunks) }))
      upRes.on('error', fail)
    })
    upReq.on('timeout', () => upReq.destroy(new Error('Loopback preview inspection request timed out.')))
    upReq.on('error', fail)
    if (body !== undefined && body.length > 0 && method !== 'GET' && method !== 'HEAD') {
      upReq.write(body)
    }
    upReq.end()
  })
}

/**
 * Fetches an HTTP(S) loopback URL with manual hop-by-hop redirect validation.
 * Every hop is validated against `validateLoopbackUrl` AND pinned strictly to
 * `approvedOrigin` BEFORE any socket is opened, preventing cross-origin 3xx SSRF.
 */
export async function fetchConfinedLoopback(initialUrl, {
  approvedOrigin,
  hostOrigin = '',
  method = 'GET',
  headers = {},
  body,
  maxRedirects = MAX_INSPECT_REDIRECTS,
  timeoutMs = PROXY_TIMEOUT_MS,
  maxBytes = MAX_RESP_BYTES,
} = {}) {
  const first = validateLoopbackUrl(initialUrl, { hostOrigin })
  const pinnedOrigin = approvedOrigin || first.origin
  if (first.origin !== pinnedOrigin) {
    throw forbidden(`Blocked request outside approved loopback origin (${first.origin}).`)
  }
  let currentUrl = first.href
  let currentMethod = String(method ?? 'GET').toUpperCase()
  let currentBody = body !== undefined && body !== null
    ? (Buffer.isBuffer(body) ? body : Buffer.from(body))
    : undefined
  const baseHeaders = {}
  let incomingCookie = ''
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue
    const lower = key.toLowerCase()
    if (lower.startsWith(':') || STRIP_INSPECT_REQ_HEADERS.has(lower)) continue
    if (lower === 'cookie') {
      incomingCookie = Array.isArray(value) ? value.join('; ') : String(value)
      continue
    }
    baseHeaders[lower] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  const hopCookies = new Map()
  const accumulatedSetCookies = []
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = validateLoopbackUrl(currentUrl, { hostOrigin })
    if (validated.origin !== pinnedOrigin) {
      throw forbidden(`Blocked redirect outside approved loopback origin (${validated.origin}).`)
    }
    const parsed = new URL(validated.href)
    const reqHeaders = {
      ...baseHeaders,
      host: parsed.host,
      'accept-encoding': 'identity',
    }
    const cookieVal = mergeCookieHeader(incomingCookie, hopCookies)
    if (cookieVal !== undefined) reqHeaders.cookie = cookieVal
    if (currentMethod === 'GET' || currentMethod === 'HEAD') {
      delete reqHeaders['content-type']
    } else if (currentBody !== undefined) {
      reqHeaders['content-length'] = String(currentBody.length)
    }
    const res = await requestSingleLoopbackHop(parsed, {
      method: currentMethod,
      headers: reqHeaders,
      body: currentBody,
      timeoutMs,
      maxBytes,
    })
    const rawSetCookie = res.headers['set-cookie']
    if (rawSetCookie !== undefined) {
      captureUpstreamCookies(hopCookies, rawSetCookie)
      const list = Array.isArray(rawSetCookie) ? rawSetCookie : [String(rawSetCookie)]
      accumulatedSetCookies.push(...list)
    }
    const rawLocation = res.headers.location
    if (REDIRECT_STATUSES.has(res.status) && rawLocation !== undefined) {
      if (hop >= maxRedirects) {
        throw forbidden(`Blocked preview request after exceeding ${maxRedirects} redirects.`)
      }
      const locStr = Array.isArray(rawLocation) ? rawLocation[0] : String(rawLocation)
      let resolved
      try {
        resolved = new URL(locStr, parsed)
      } catch {
        throw forbidden('Blocked redirect with invalid Location header.')
      }
      const nextValidated = validateLoopbackUrl(resolved.href, { hostOrigin })
      if (nextValidated.origin !== pinnedOrigin) {
        throw forbidden(`Blocked redirect to off-origin target (${nextValidated.origin}).`)
      }
      currentUrl = nextValidated.href
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET'
        currentBody = undefined
      }
      continue
    }
    const outHeaders = {}
    for (const [key, value] of Object.entries(res.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (STRIP_INSPECT_RES_HEADERS.has(lower) || lower === 'set-cookie') continue
      outHeaders[lower] = Array.isArray(value) ? value.join(', ') : String(value)
    }
    if (accumulatedSetCookies.length > 0) {
      outHeaders['set-cookie'] = accumulatedSetCookies.join('\n')
    }
    return {
      status: res.status,
      headers: outHeaders,
      body: res.body,
      finalUrl: parsed.href,
    }
  }
  throw forbidden('Blocked preview redirect loop.')
}

function readIncomingBody(req, limitBytes = MAX_REQ_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limitBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(chunks.length > 0 ? Buffer.concat(chunks) : undefined))
    req.on('error', reject)
  })
}

export function createLivePreview(rt, { pendingOpens, sweepOpens }) {
  const { ctx } = rt
  /** @type {Map<string, {id:string, targetOrigin:string, targetUrl:string, initialPath:string, title:string, appearance:string, viewport:string, zoom:number, sessionId:string|null, createdAt:number, expiresAt:number, revision:number, cookies:Map<string,string>}>} */
  const tickets = new Map()

  const hostOriginOf = () => {
    const server = ctx.get?.('webServer')
    try {
      const origin = typeof server?.getOrigin === 'function' ? server.getOrigin() : ''
      if (origin) return new URL(origin).origin
    } catch { /* ignore */ }
    return ''
  }

  const requestOrigin = (req) => {
    const host = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
    if (host) {
      try {
        const parsed = new URL(`http://${host}`)
        if (isLoopbackHostname(parsed.hostname)) return parsed.origin
      } catch { /* fall through */ }
    }
    const origin = hostOriginOf()
    if (origin) return origin
    return host ? `http://${host}` : ''
  }

  const sweepTickets = (now = Date.now()) => {
    for (const [id, ticket] of tickets) {
      if (ticket.expiresAt <= now) tickets.delete(id)
    }
    while (tickets.size > MAX_TICKETS) {
      const oldest = tickets.keys().next().value
      if (oldest === undefined) break
      tickets.delete(oldest)
    }
  }

  const frameUrlOf = (ticket, origin = hostOriginOf()) => {
    const path = ticket.initialPath.replace(/^\/+/, '')
    const suffix = path === '' ? '' : path
    return `${origin}${LIVE_PREVIEW_ROUTE}/${ticket.id}/${suffix}${ticket.initialSearch || ''}`
  }

  const ticketViewOf = (ticket) => ({
    ticketId: ticket.id,
    url: ticket.targetUrl,
    title: ticket.title,
    appearance: ticket.appearance,
    viewport: ticket.viewport,
    zoom: ticket.zoom,
    revision: ticket.revision,
    frameUrl: frameUrlOf(ticket),
    expiresAt: ticket.expiresAt,
    sessionId: ticket.sessionId,
  })

  const canonicalSessionId = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '') return null
    if (rt.chatOwners?.has(id)) return id
    if (rt.botOf?.(id) !== undefined) return rt.chatOf?.(id) ?? id
    const past = rt.pastOwners?.get?.(id)
    if (past?.botId) return rt.chatOf?.(past.botId) ?? id
    return id
  }

  function openTicket({ url, title, appearance, viewport, zoom, sessionId = null } = {}) {
    sweepTickets()
    const validated = validateLoopbackUrl(url, { hostOrigin: hostOriginOf() })
    const ownerSessionId = canonicalSessionId(sessionId)
    const cleanTitle = typeof title === 'string' && title.trim() !== ''
      ? title.trim().slice(0, 80)
      : `${validated.hostname}:${validated.port}`
    const cleanAppearance = normalizeAppearance(appearance, 'system')
    const cleanViewport = normalizeViewport(viewport, 'fit')
    const cleanZoom = normalizeZoom(zoom, 100)
    // Reuse an existing ticket ONLY for the exact same non-null canonical session + targetUrl
    // when still live (refreshing LRU position). Unscoped (null-session) opens never share a
    // ticket so separate callers never share an upstream cookie jar.
    if (ownerSessionId !== null) {
      for (const existing of tickets.values()) {
        if (existing.sessionId === ownerSessionId && existing.targetUrl === validated.href && existing.expiresAt > Date.now()) {
          existing.title = cleanTitle
          existing.appearance = cleanAppearance
          existing.viewport = cleanViewport
          existing.zoom = cleanZoom
          existing.expiresAt = Date.now() + TICKET_TTL_MS
          existing.revision += 1
          tickets.delete(existing.id)
          tickets.set(existing.id, existing)
          return existing
        }
      }
    }
    const id = randomBytes(24).toString('base64url')
    const now = Date.now()
    const ticket = {
      id,
      targetOrigin: validated.origin,
      targetUrl: validated.href,
      initialPath: validated.pathname,
      initialSearch: validated.search,
      title: cleanTitle,
      appearance: cleanAppearance,
      viewport: cleanViewport,
      zoom: cleanZoom,
      sessionId: ownerSessionId,
      createdAt: now,
      expiresAt: now + TICKET_TTL_MS,
      revision: 1,
      cookies: new Map(),
      frameTokens: new Set(),
    }
    tickets.set(id, ticket)
    sweepTickets(now)
    return ticket
  }

  function updateTicket(body = {}) {
    sweepTickets()
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
    const ticket = tickets.get(ticketId)
    if (ticket === undefined) throw notFound('Live preview session expired or not found.')
    if (typeof body.url === 'string' && body.url.trim() !== '') {
      const validated = validateLoopbackUrl(body.url, { hostOrigin: hostOriginOf() })
      if (validated.origin !== ticket.targetOrigin) {
        ticket.cookies.clear()
        ticket.frameTokens.clear()
      }
      ticket.targetOrigin = validated.origin
      ticket.targetUrl = validated.href
      ticket.initialPath = validated.pathname
      ticket.initialSearch = validated.search
    }
    if (typeof body.title === 'string' && body.title.trim() !== '') ticket.title = body.title.trim().slice(0, 80)
    if (body.appearance !== undefined) ticket.appearance = normalizeAppearance(body.appearance, ticket.appearance)
    if (body.viewport !== undefined) ticket.viewport = normalizeViewport(body.viewport, ticket.viewport)
    if (body.zoom !== undefined) ticket.zoom = normalizeZoom(body.zoom, ticket.zoom)
    ticket.expiresAt = Date.now() + TICKET_TTL_MS
    ticket.revision += 1
    return ticket
  }

  function closeTicket(ticketId) {
    const id = String(ticketId ?? '').trim()
    const existed = tickets.delete(id)
    return { closed: existed }
  }

  function listTickets({ sessionId } = {}) {
    sweepTickets()
    const ownerSessionId = canonicalSessionId(sessionId)
    const out = []
    for (const ticket of tickets.values()) {
      if (ownerSessionId !== null && ticket.sessionId !== ownerSessionId) continue
      out.push(ticketViewOf(ticket))
    }
    return { previews: out }
  }

  async function proxyToUpstream(ticket, req, res, route, parsedUrl) {
    const origin = requestOrigin(req)
    const mountPrefix = `${LIVE_PREVIEW_ROUTE}/${DOC_SEGMENT}/${ticket.id}`
    if (route.assetRest === BRIDGE_FILE) {
      const body = Buffer.from(BRIDGE_SCRIPT, 'utf8')
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': '*',
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    const method = String(req.method ?? 'GET').toUpperCase()
    const rawOriginHeader = req.headers.origin
    const reqOrigin = Array.isArray(rawOriginHeader) ? rawOriginHeader[0] : rawOriginHeader
    const hasOriginHeader = typeof reqOrigin === 'string' && reqOrigin !== ''
    const isOpaqueOrigin = reqOrigin === 'null'

    // Extract and strip the host-only frame authorization token (header for fetch/XHR,
    // query param for EventSource GET) before forwarding anything upstream.
    let queryFrameToken = null
    let cleanSearch = parsedUrl.search
    if (parsedUrl.search.includes(FRAME_AUTH_QUERY)) {
      const cleanParams = new URLSearchParams(parsedUrl.search)
      queryFrameToken = method === 'GET' ? cleanParams.get(FRAME_AUTH_QUERY) : null
      if (cleanParams.has(FRAME_AUTH_QUERY)) {
        cleanParams.delete(FRAME_AUTH_QUERY)
        const serialized = cleanParams.toString()
        cleanSearch = serialized !== '' ? `?${serialized}` : ''
      }
    }
    const upstreamPath = `/${route.assetRest}${cleanSearch}`
    const upstreamUrl = new URL(upstreamPath, ticket.targetOrigin)
    if (upstreamUrl.origin !== ticket.targetOrigin) {
      const page = errorPage(403, 'Blocked redirect outside loopback preview target.')
      res.writeHead(page.status, page.headers)
      res.end(page.body)
      return
    }
    if (!ALLOWED_PROXY_METHODS.has(method)) {
      res.writeHead(405, {
        allow: ALLOWED_PROXY_METHODS_HEADER,
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end('Method not allowed')
      return
    }
    // Answer CORS preflight requests ONLY for our opaque-origin sandboxed iframe
    // (`Origin: null` + requesting the host-verifiable `X-DSB-Preview-Frame` header).
    // External origins and generic cross-origin probes without frame-auth fail closed.
    const rawRequestedMethod = req.headers['access-control-request-method']
    const requestedMethod = Array.isArray(rawRequestedMethod) ? rawRequestedMethod[0] : rawRequestedMethod
    if (method === 'OPTIONS' && typeof requestedMethod === 'string' && requestedMethod.trim() !== '') {
      const normalizedMethod = requestedMethod.trim().toUpperCase()
      if (!ALLOWED_PROXY_METHODS.has(normalizedMethod)) {
        res.writeHead(405, {
          allow: ALLOWED_PROXY_METHODS_HEADER,
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        })
        res.end('Method not allowed')
        return
      }
      const { headerValue: allowHeaders, hasFrameAuth } = sanitizePreflightAllowHeaders(req.headers['access-control-request-headers'])
      if (!isOpaqueOrigin || !hasFrameAuth) {
        const refused = errorPage(403, 'Blocked cross-origin preflight outside authorized live preview frame.')
        res.writeHead(refused.status, refused.headers)
        res.end(refused.body)
        return
      }
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': ALLOWED_PROXY_METHODS_HEADER,
        'access-control-allow-headers': allowHeaders,
        'access-control-max-age': '600',
        'cache-control': 'no-store',
        vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
        'x-content-type-options': 'nosniff',
        'content-length': '0',
      })
      res.end()
      return
    }
    const rawFrameHeader = req.headers[FRAME_AUTH_HEADER]
    const headerFrameToken = Array.isArray(rawFrameHeader) ? rawFrameHeader[0] : rawFrameHeader
    const frameAuthValid = verifyFrameToken(ticket, typeof headerFrameToken === 'string' && headerFrameToken !== '' ? headerFrameToken : queryFrameToken)
    // Fail-closed cross-origin isolation:
    // 1. Any non-opaque Origin (e.g. https://evil.example) is refused outright.
    // 2. Any opaque-origin write (POST/PUT/PATCH/DELETE/OPTIONS) without a valid per-document
    //    frame token minted on a real HTML navigation is refused before touching upstream.
    // 3. Unauthenticated opaque-origin GET/HEAD requests (e.g. `<script type="module" crossorigin>`)
    //    NEVER receive upstream `ticket.cookies`, NEVER mutate `ticket.cookies`, and ONLY receive
    //    CORS headers for static subresources (JS/CSS/fonts/media), never HTML/JSON/SSE/API data.
    if (hasOriginHeader && !isOpaqueOrigin) {
      const refused = errorPage(403, 'Blocked cross-origin request outside sandboxed live preview frame.')
      res.writeHead(refused.status, refused.headers)
      res.end(refused.body)
      return
    }
    if (hasOriginHeader && !frameAuthValid && method !== 'GET' && method !== 'HEAD') {
      const refused = errorPage(403, 'Blocked unauthorized cross-origin write to live preview proxy.')
      res.writeHead(refused.status, refused.headers)
      res.end(refused.body)
      return
    }
    const allowUpstreamCookies = !hasOriginHeader || frameAuthValid
    const allowCorsForFrame = hasOriginHeader && isOpaqueOrigin && frameAuthValid
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readIncomingBody(req)
    const connectionTokens = parseConnectionTokens(req.headers.connection)
    const forwardHeaders = {}
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      if (value === undefined || value === null) continue
      const lower = key.toLowerCase()
      if (isForbiddenProxyReqHeader(lower, connectionTokens)) continue
      const str = Array.isArray(value) ? value.join(', ') : String(value)
      if (/[\r\n]/.test(str)) continue
      forwardHeaders[lower] = str
    }
    forwardHeaders.host = upstreamUrl.host
    forwardHeaders.accept = forwardHeaders.accept ?? '*/*'
    forwardHeaders['accept-encoding'] = 'identity'
    if (body !== undefined) forwardHeaders['content-length'] = String(body.length)
    if (allowUpstreamCookies) {
      const cookieHeader = cookieHeaderOf(ticket.cookies)
      if (cookieHeader !== undefined) forwardHeaders.cookie = cookieHeader
    }

    const client = upstreamUrl.protocol === 'https:' ? https : http
    const wantsEventStream = String(req.headers.accept ?? '').toLowerCase().includes('text/event-stream')
    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const upReq = client.request({
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method,
        headers: forwardHeaders,
        timeout: wantsEventStream ? 0 : PROXY_TIMEOUT_MS,
      }, (upRes) => {
        const status = upRes.statusCode ?? 502
        if (allowUpstreamCookies) {
          captureUpstreamCookies(ticket.cookies, upRes.headers['set-cookie'])
        }
        const resConnectionTokens = parseConnectionTokens(upRes.headers.connection)
        const headers = {}
        for (const [key, value] of Object.entries(upRes.headers)) {
          if (value === undefined) continue
          const lower = key.toLowerCase()
          if (isForbiddenProxyResHeader(lower, resConnectionTokens)) continue
          headers[lower] = value
        }
        // Rewrite same-target redirects strictly inside this ticket's inner prefix;
        // refuse any redirect that attempts to escape the validated loopback origin.
        if (headers.location !== undefined) {
          const rawLoc = Array.isArray(headers.location) ? headers.location[0] : String(headers.location)
          try {
            const locUrl = new URL(rawLoc, upstreamUrl)
            if (locUrl.origin !== ticket.targetOrigin) {
              upRes.resume()
              const blocked = errorPage(403, `Blocked redirect to external origin (${locUrl.origin}).`, { cors: allowCorsForFrame })
              res.writeHead(blocked.status, blocked.headers)
              res.end(blocked.body)
              done()
              return
            }
            headers.location = `${mountPrefix}${locUrl.pathname}${locUrl.search}${locUrl.hash}`
          } catch {
            delete headers.location
          }
        }
        headers['cache-control'] = 'no-store'
        headers['x-content-type-options'] = 'nosniff'
        const contentType = String(headers['content-type'] ?? '').toLowerCase()
        const isHtml = contentType.startsWith('text/html')
        const isCss = contentType.startsWith('text/css')
        const isJs = contentType.includes('javascript') || contentType.includes('ecmascript')
        const isStaticAsset = isStaticSubresourceType(contentType, { isJs, isCss })
        // Never emit Access-Control-Allow-Origin on HTML documents so no cross-origin script
        // can fetch() the HTML to steal the injected per-frame token. Only frame-authorized
        // API/SSE requests and unauthenticated static subresources (JS/CSS/fonts/media) receive ACAO.
        if (!isHtml && (allowCorsForFrame || (isOpaqueOrigin && isStaticAsset))) {
          headers['access-control-allow-origin'] = '*'
          if (allowCorsForFrame) {
            const expose = exposedCorsHeaders(headers)
            if (expose !== undefined) headers['access-control-expose-headers'] = expose
          }
        }
        if (isHtml || isCss || isJs) {
          const chunks = []
          let total = 0
          let overflowed = false
          const finishOverflow = () => {
            if (!res.headersSent) {
              const tooBig = errorPage(413, 'Preview document exceeds the 8 MiB limit.', { cors: allowCorsForFrame })
              res.writeHead(tooBig.status, tooBig.headers)
              res.end(tooBig.body)
            }
            done()
          }
          upRes.on('data', (chunk) => {
            if (overflowed) return
            total += chunk.length
            if (total > MAX_HTML_BYTES) {
              overflowed = true
              upRes.destroy()
              finishOverflow()
              return
            }
            chunks.push(chunk)
          })
          upRes.on('end', () => {
            if (overflowed || settled) return
            const rawText = Buffer.concat(chunks).toString('utf8')
            if (isHtml) {
              const secDest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase()
              const canMintFrameToken = !hasOriginHeader && (secDest === '' || secDest === 'iframe' || secDest === 'document')
              const frameToken = canMintFrameToken ? mintFrameToken(ticket) : ''
              const rewritten = rewriteProxiedHtml(rawText, {
                mountPrefix,
                appearance: ticket.appearance,
                targetOrigin: ticket.targetOrigin,
                frameToken,
              })
              const out = Buffer.from(rewritten, 'utf8')
              const connectAllow = origin ? `${origin}${mountPrefix}/` : "'self'"
              const targetUrlObj = new URL(ticket.targetOrigin)
              const wsProto = targetUrlObj.protocol === 'https:' ? 'wss:' : 'ws:'
              const wsAllow = `${wsProto}//${targetUrlObj.host}`
              headers['content-type'] = 'text/html; charset=utf-8'
              headers['content-length'] = String(out.length)
              headers['referrer-policy'] = 'no-referrer'
              headers['content-security-policy'] = [
                'sandbox allow-scripts allow-forms',
                `default-src ${connectAllow} data: blob:`,
                `script-src ${connectAllow} 'unsafe-inline' 'unsafe-eval' blob:`,
                `style-src ${connectAllow} 'unsafe-inline'`,
                `img-src ${connectAllow} data: blob:`,
                `font-src ${connectAllow} data:`,
                `media-src ${connectAllow} data: blob:`,
                `connect-src ${connectAllow} ${wsAllow}`,
                `frame-src ${connectAllow} blob:`,
                "object-src 'none'",
                "base-uri 'self'",
                `form-action ${connectAllow}`,
              ].join('; ')
              res.writeHead(status, headers)
              res.end(method === 'HEAD' ? undefined : out)
              done()
              return
            }
            const rewritten = isCss ? rewriteProxiedCss(rawText, mountPrefix) : rewriteProxiedJs(rawText, mountPrefix)
            const out = Buffer.from(rewritten, 'utf8')
            headers['content-length'] = String(out.length)
            headers['content-security-policy'] = "sandbox; default-src 'none'"
            res.writeHead(status, headers)
            res.end(method === 'HEAD' ? undefined : out)
            done()
          })
          upRes.on('error', () => {
            if (overflowed) { finishOverflow(); return }
            if (!res.headersSent) {
              const failed = errorPage(502, 'The loopback preview server closed the connection.', { cors: allowCorsForFrame })
              res.writeHead(failed.status, failed.headers)
              res.end(failed.body)
            }
            done()
          })
          upRes.on('close', () => {
            if (overflowed) finishOverflow()
            else done()
          })
          return
        }
        // Stream non-HTML assets directly (images, fonts, SSE, JSON, SVG) with sandbox CSP so
        // untrusted SVGs or typeless payloads can never execute script on DS Bot's origin.
        const isEventStream = contentType.includes('text/event-stream')
        if (isEventStream) {
          upReq.setTimeout(0)
          upRes.socket?.setTimeout?.(0)
        }
        headers['content-security-policy'] = "sandbox; default-src 'none'"
        res.writeHead(status, headers)
        if (isEventStream) res.flushHeaders?.()
        if (method === 'HEAD') {
          upRes.resume()
          res.end()
          done()
          return
        }
        let sent = 0
        upRes.on('data', (chunk) => {
          sent += chunk.length
          if (sent > MAX_RESP_BYTES && !isEventStream) {
            upRes.destroy()
            res.end()
            done()
            return
          }
          res.write(chunk)
        })
        upRes.on('end', () => { res.end(); done() })
        upRes.on('error', () => { res.end(); done() })
        upRes.on('close', () => { if (!res.writableEnded) res.end(); done() })
      })
      res.on?.('close', () => {
        if (!res.writableEnded && !upReq.destroyed) upReq.destroy()
        done()
      })
      upReq.on('timeout', () => {
        upReq.destroy(new Error('Upstream loopback preview timed out'))
      })
      upReq.on('error', (error) => {
        if (!res.headersSent) {
          const msg = error?.code === 'ECONNREFUSED'
            ? `Cannot connect to ${ticket.targetOrigin}. Start the local dev server and retry.`
            : `Loopback preview error: ${error?.message ?? 'connection failed'}`
          const failed = errorPage(502, msg, { cors: allowCorsForFrame })
          res.writeHead(failed.status, failed.headers)
          res.end(failed.body)
        }
        done()
      })
      if (body !== undefined) upReq.write(body)
      upReq.end()
    })
  }

  async function livePreviewRouteHandler(req, res) {
    const method = String(req.method ?? 'GET').toUpperCase()
    try {
      const parsedUrl = new URL(req.url ?? '/', 'http://live-preview.invalid')
      const route = parseLivePreviewRoute(parsedUrl.pathname)
      const ticket = route === undefined ? undefined : tickets.get(route.ticketId)
      if (ticket === undefined || ticket.expiresAt <= Date.now()) {
        const gone = errorPage(404, 'This live preview ticket expired. Click Refresh to reopen it.', { cors: route?.layer === 'doc' })
        res.writeHead(gone.status, gone.headers)
        res.end(method === 'HEAD' ? undefined : gone.body)
        return
      }
      ticket.expiresAt = Date.now() + TICKET_TTL_MS
      if (route.layer === 'wrapper') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' })
          res.end('Method not allowed')
          return
        }
        const origin = requestOrigin(req)
        const innerPath = `${LIVE_PREVIEW_ROUTE}/${DOC_SEGMENT}/${ticket.id}/${route.assetRest}${parsedUrl.search}`
        const innerSrc = origin ? `${origin}${innerPath}` : innerPath
        const frameAllow = origin ? `${origin}${LIVE_PREVIEW_ROUTE}/${DOC_SEGMENT}/${ticket.id}/` : "'none'"
        const wrapperCsp = [
          'sandbox allow-scripts allow-forms',
          "default-src 'none'",
          "script-src 'none'",
          "style-src 'unsafe-inline'",
          `frame-src ${frameAllow}`,
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
        ].join('; ')
        const html = `<!doctype html><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style><iframe src="${esc(innerSrc)}" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"></iframe>`
        const body = Buffer.from(html, 'utf8')
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.length),
          'cache-control': 'no-store',
          'content-security-policy': wrapperCsp,
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        })
        res.end(method === 'HEAD' ? undefined : body)
        return
      }
      await proxyToUpstream(ticket, req, res, route, parsedUrl)
    } catch (error) {
      rt.warn?.('ds-bot: live preview route failed: %s', error?.message ?? error)
      if (!res.headersSent) {
        const failed = errorPage(error?.status ?? 500, error?.message ?? 'Live preview failed.')
        res.writeHead(failed.status, failed.headers)
        res.end(method === 'HEAD' ? undefined : failed.body)
      }
    }
  }

  async function launchInspectBrowser(pw) {
    const cdpUrl = typeof rt.config?.playwrightUrl === 'string' ? rt.config.playwrightUrl.trim() : ''
    if (cdpUrl) {
      const browser = await pw.chromium.connectOverCDP(cdpUrl)
      return { browser, closeBrowser: false }
    }
    const executablePath = typeof rt.config?.browserExecutablePath === 'string' && rt.config.browserExecutablePath.trim() !== ''
      ? rt.config.browserExecutablePath.trim()
      : undefined
    if (executablePath) {
      return { browser: await pw.chromium.launch({ headless: true, executablePath }), closeBrowser: true }
    }
    try {
      return { browser: await pw.chromium.launch({ headless: true }), closeBrowser: true }
    } catch {
      return { browser: await pw.chromium.launch({ headless: true, channel: 'chrome' }), closeBrowser: true }
    }
  }

  async function runPlaywrightInspect({ url, action, appearance = 'light', viewport = 'desktop', zoom = 100, selector, text, fullPage = false, saveAttachment = false, playwright: injectedPlaywright }) {
    const activeHostOrigin = hostOriginOf()
    const validated = validateLoopbackUrl(url, { hostOrigin: activeHostOrigin })
    const approvedOrigin = validated.origin
    let pw = injectedPlaywright
    if (!pw) {
      try {
        pw = await import('playwright-core')
      } catch {
        throw Object.assign(new Error('Playwright is not installed in this environment for headless live-preview inspection.'), { code: 'bot/unavailable' })
      }
    }
    const size = VIEWPORTS[normalizeViewport(viewport, 'desktop')] ?? VIEWPORTS.desktop
    const scale = normalizeZoom(zoom, 100) / 100
    const colorScheme = appearance === 'dark' ? 'dark' : 'light'
    const { browser, closeBrowser } = await launchInspectBrowser(pw)
    let context
    try {
      context = await browser.newContext({
        viewport: size,
        deviceScaleFactor: scale,
        colorScheme,
        serviceWorkers: 'block',
      })
      // Block all WebSockets before any connection opens; fall back to disabling WebSocket in-page
      // if an older Playwright build lacks `context.routeWebSocket`.
      if (typeof context.routeWebSocket === 'function') {
        await context.routeWebSocket('**/*', (ws) => {
          try {
            ws.close({ code: 1008, reason: 'WebSocket blocked during live preview inspection' })
          } catch {
            try { ws.close() } catch { /* ignore */ }
          }
        })
      } else if (typeof context.addInitScript === 'function') {
        await context.addInitScript(() => {
          const BlockedWebSocket = function BlockedWebSocket() {
            throw new DOMException('WebSocket blocked during live preview inspection', 'SecurityError')
          }
          try {
            Object.defineProperty(globalThis, 'WebSocket', { value: BlockedWebSocket, configurable: false, writable: false })
          } catch { /* ignore */ }
        })
      }
      // Fail-closed single-origin loopback confinement: never call bare `route.continue()` for HTTP(S)
      // requests (which would let Chromium follow unchecked 3xx redirects). Fetch manually hop-by-hop,
      // validating every redirect against the single approved loopback origin before connecting.
      await context.route('**/*', async (route) => {
        const req = route.request()
        const reqUrl = req.url()
        if (reqUrl === 'about:blank') {
          await route.continue()
          return
        }
        if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
          if (typeof req.resourceType === 'function' && req.resourceType() === 'document') {
            await route.abort('blockedbyclient')
            return
          }
          await route.continue()
          return
        }
        try {
          const rawHeaders = typeof req.allHeaders === 'function'
            ? await req.allHeaders()
            : (typeof req.headers === 'function' ? req.headers() : {})
          const postBuf = typeof req.postDataBuffer === 'function' ? req.postDataBuffer() : undefined
          const fetched = await fetchConfinedLoopback(reqUrl, {
            approvedOrigin,
            hostOrigin: activeHostOrigin,
            method: typeof req.method === 'function' ? req.method() : 'GET',
            headers: rawHeaders,
            body: postBuf ?? undefined,
          })
          await route.fulfill({
            status: fetched.status,
            headers: fetched.headers,
            body: fetched.body,
          })
        } catch {
          await route.abort('blockedbyclient')
        }
      })
      const page = await context.newPage()
      const consoleErrors = []
      const pageErrors = []
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300)) })
      page.on('pageerror', (err) => { pageErrors.push(String(err?.message ?? err).slice(0, 300)) })
      await page.goto(validated.href, { waitUntil: 'domcontentloaded', timeout: PROXY_TIMEOUT_MS })
      await page.waitForTimeout(300)
      if (action === 'click') {
        if (typeof selector !== 'string' || selector.trim() === '') throw invalid('click action requires a CSS selector.')
        await page.locator(selector).first().click({ timeout: 5_000 })
        await page.waitForTimeout(200)
      } else if (action === 'fill') {
        if (typeof selector !== 'string' || selector.trim() === '') throw invalid('fill action requires a CSS selector.')
        await page.locator(selector).first().fill(String(text ?? ''), { timeout: 5_000 })
        await page.waitForTimeout(150)
      }
      // Defense-in-depth: re-validate final landed URL against both loopback rules and approved origin.
      const landed = validateLoopbackUrl(page.url(), { hostOrigin: activeHostOrigin })
      if (landed.origin !== approvedOrigin) {
        throw forbidden(`Blocked live preview navigation outside approved loopback origin (${landed.origin}).`)
      }
      const summary = await page.evaluate(() => {
        const doc = document.documentElement
        const bodyText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200)
        const interactive = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="tab"]')]
          .slice(0, 40)
          .map((el) => {
            const rect = el.getBoundingClientRect()
            return {
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
            }
          })
        return {
          title: document.title || '',
          url: window.location.href,
          scrollWidth: doc?.scrollWidth ?? 0,
          clientWidth: doc?.clientWidth ?? 0,
          horizontalOverflow: (doc?.scrollWidth ?? 0) > (doc?.clientWidth ?? 0) + 1,
          bodyExcerpt: bodyText,
          interactiveCount: interactive.length,
          interactive,
        }
      })
      let attachment = null
      let imageBase64 = null
      if (action === 'screenshot') {
        const png = await page.screenshot({ type: 'png', fullPage: fullPage === true })
        if (saveAttachment) {
          const attachments = ctx.get?.('attachments')
          if (typeof attachments?.saveImage === 'function') {
            attachment = await attachments.saveImage({
              mediaType: 'image/png',
              data: png,
              name: `live-preview-${colorScheme}-${zoom}pct.png`,
            })
          }
        } else {
          imageBase64 = png.toString('base64')
        }
      }
      return {
        ok: true,
        action,
        url: summary.url,
        title: summary.title,
        appearance: colorScheme,
        viewport: size,
        zoom: Math.round(scale * 100),
        horizontalOverflow: summary.horizontalOverflow,
        consoleErrors,
        pageErrors,
        bodyExcerpt: summary.bodyExcerpt,
        interactiveCount: summary.interactiveCount,
        interactive: summary.interactive,
        ...(attachment ? { attachment } : {}),
        ...(imageBase64 ? { imageBase64 } : {}),
      }
    } finally {
      if (context) await context.close().catch(() => {})
      if (closeBrowser) await browser.close().catch(() => {})
    }
  }

  async function inspectEndpoint(body = {}) {
    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'snapshot'
    if (!['snapshot', 'screenshot', 'click', 'fill', 'set_appearance', 'resize', 'reload'].includes(action)) {
      throw invalid(`Unsupported live preview action "${action}".`)
    }
    const ticket = typeof body.ticketId === 'string' ? tickets.get(body.ticketId.trim()) : undefined
    if (action === 'set_appearance' || action === 'resize' || action === 'reload') {
      if (ticket === undefined) throw notFound('Live preview ticket not found.')
      const updated = updateTicket({
        ticketId: ticket.id,
        ...(body.appearance !== undefined ? { appearance: body.appearance } : {}),
        ...(body.viewport !== undefined ? { viewport: body.viewport } : {}),
        ...(body.zoom !== undefined ? { zoom: body.zoom } : {}),
      })
      return { ok: true, action, preview: ticketViewOf(updated) }
    }
    const targetUrl = typeof body.url === 'string' && body.url.trim() !== '' ? body.url.trim() : ticket?.targetUrl
    if (!targetUrl) throw invalid('Provide either a live ticketId or a localhost URL.')
    return await runPlaywrightInspect({
      url: targetUrl,
      action,
      appearance: body.appearance ?? ticket?.appearance ?? 'light',
      viewport: body.viewport ?? ticket?.viewport ?? 'desktop',
      zoom: body.zoom ?? ticket?.zoom ?? 100,
      selector: body.selector,
      text: body.text,
      fullPage: body.fullPage === true,
      saveAttachment: false,
    })
  }

  async function handleEndpoint(endpoint, body) {
    switch (endpoint) {
      case 'live-preview-open': return ticketViewOf(openTicket(body))
      case 'live-preview-update': return ticketViewOf(updateTicket(body))
      case 'live-preview-list': return listTickets(body)
      case 'live-preview-close': return closeTicket(body?.ticketId)
      case 'live-preview-inspect': return inspectEndpoint(body)
      default: throw notFound(`Unknown live preview endpoint ${endpoint}`)
    }
  }

  async function openLivePreviewTool(args, exec) {
    await rt.load?.()
    const id = exec.agent?.id
    if (rt.taskOwners?.has(id)) return 'Background tasks cannot open a live preview panel. Open it from your own chat instead.'
    if (rt.groupOwners?.get(id) !== undefined) return 'Live preview only opens from your own chat with the user. In a group, share the localhost URL instead.'
    if (!rt.chatOwners?.has(id)) return 'Only Bots on the team can open a live preview panel.'
    let ticket
    try {
      ticket = openTicket({
        url: args?.url,
        title: args?.title,
        appearance: args?.appearance,
        viewport: args?.viewport,
        zoom: args?.zoom,
        sessionId: id,
      })
    } catch (error) {
      return `Could not open live preview: ${error.message}`
    }
    const descriptor = {
      v: 1,
      app: 'live-preview',
      sessionId: id,
      workspaceTag: 'live-preview',
      displayPath: ticket.targetUrl,
      title: ticket.title,
      appearance: ticket.appearance,
      viewport: ticket.viewport,
      zoom: ticket.zoom,
    }
    sweepOpens()
    const openId = randomUUID()
    pendingOpens.set(openId, { openId, app: 'live-preview', sessionId: id, descriptor, at: Date.now() })
    return [
      JSON.stringify(descriptor),
      `Live preview opened for ${ticket.targetUrl} (${ticket.appearance}, ${ticket.viewport}, ${ticket.zoom}%). The card in this chat reopens it in the side panel.`,
    ].join('\n')
  }

  async function inspectLivePreviewTool(args, exec) {
    await rt.load?.()
    const id = exec.agent?.id
    if (rt.taskOwners?.has(id)) return 'Background tasks cannot inspect a live preview. Inspect from your own chat instead.'
    if (rt.groupOwners?.get(id) !== undefined) return 'Live preview inspection only runs from your own chat with the user.'
    if (!rt.chatOwners?.has(id)) return 'Only Bots on the team can inspect a live preview.'
    const ownerId = canonicalSessionId(id)
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'snapshot'
    let ticket = typeof args?.ticketId === 'string' ? tickets.get(args.ticketId.trim()) : undefined
    if (ticket !== undefined && ticket.sessionId !== ownerId) {
      return 'That live preview ticket belongs to another conversation.'
    }
    if (ticket === undefined && !args?.url && ownerId !== null) {
      for (const candidate of tickets.values()) {
        if (candidate.sessionId === ownerId && candidate.expiresAt > Date.now()) ticket = candidate
      }
    }
    if (action === 'set_appearance' || action === 'resize' || action === 'reload') {
      if (ticket === undefined) return 'No active live preview ticket found. Call open_live_preview first.'
      const updated = updateTicket({
        ticketId: ticket.id,
        ...(args?.appearance !== undefined ? { appearance: args.appearance } : {}),
        ...(args?.viewport !== undefined ? { viewport: args.viewport } : {}),
        ...(args?.zoom !== undefined ? { zoom: args.zoom } : {}),
      })
      return `Updated live preview ${updated.targetUrl}: appearance=${updated.appearance}, viewport=${updated.viewport}, zoom=${updated.zoom}% (rev ${updated.revision}).`
    }
    const targetUrl = typeof args?.url === 'string' && args.url.trim() !== '' ? args.url.trim() : ticket?.targetUrl
    if (!targetUrl) return 'Give a localhost URL or open a live preview first.'
    try {
      const result = await runPlaywrightInspect({
        url: targetUrl,
        action,
        appearance: args?.appearance ?? ticket?.appearance ?? 'light',
        viewport: args?.viewport ?? ticket?.viewport ?? 'desktop',
        zoom: args?.zoom ?? ticket?.zoom ?? 100,
        selector: args?.selector,
        text: args?.text,
        fullPage: args?.fullPage === true,
        saveAttachment: true,
      })
      const summaryLine = `Live preview ${action} (${result.appearance}, ${result.viewport.width}x${result.viewport.height}, ${result.zoom}%): "${result.title || result.url}" · overflow=${result.horizontalOverflow} · consoleErrors=${result.consoleErrors.length} · pageErrors=${result.pageErrors.length}`
      const textPayload = JSON.stringify({
        url: result.url,
        title: result.title,
        appearance: result.appearance,
        viewport: result.viewport,
        zoom: result.zoom,
        horizontalOverflow: result.horizontalOverflow,
        consoleErrors: result.consoleErrors,
        pageErrors: result.pageErrors,
        bodyExcerpt: result.bodyExcerpt,
        interactiveCount: result.interactiveCount,
        interactive: result.interactive.slice(0, 20),
      }, null, 2)
      if (result.attachment) {
        return {
          text: `${summaryLine}\n${textPayload}`,
          attachment: result.attachment,
        }
      }
      return `${summaryLine}\n${textPayload}`
    } catch (error) {
      return `Live preview inspection failed: ${error.message}`
    }
  }

  const tools = [
    defineTool({
      name: 'open_live_preview',
      description: 'Open a localhost/127.0.0.1 URL in the sandboxed Live Preview side panel (light/dark, viewport, zoom).',
      parameters: {
        url: { type: 'string', required: true, description: 'Loopback http(s) URL' },
        title: { type: 'string', description: 'Short tab label' },
        appearance: { type: 'string', enum: ['system', 'light', 'dark'], description: 'Theme override (default system)' },
        viewport: { type: 'string', enum: ['fit', 'desktop', 'tablet', 'phone'], description: 'Viewport preset (default fit)' },
        zoom: { type: 'number', enum: [100, 150, 200], description: 'Zoom % (default 100)' },
      },
      output,
      execute: openLivePreviewTool,
    }),
    defineTool({
      name: 'inspect_live_preview',
      description: 'Verify a localhost live preview: screenshot, DOM/overflow snapshot, click/fill, or update panel appearance/viewport/zoom.',
      parameters: {
        action: { type: 'string', enum: ['snapshot', 'screenshot', 'click', 'fill', 'set_appearance', 'resize', 'reload'], required: true, description: 'Action to run' },
        url: { type: 'string', description: 'Loopback URL (optional if open)' },
        ticketId: { type: 'string', description: 'Live preview ticket ID' },
        appearance: { type: 'string', enum: ['system', 'light', 'dark'], description: 'Color scheme' },
        viewport: { type: 'string', enum: ['fit', 'desktop', 'tablet', 'phone'], description: 'Viewport preset' },
        zoom: { type: 'number', enum: [100, 150, 200], description: 'Zoom % (200 = 2x detail)' },
        selector: { type: 'string', description: 'CSS selector for click/fill' },
        text: { type: 'string', description: 'Text for fill' },
        fullPage: { type: 'boolean', description: 'Full-page screenshot' },
      },
      output: {
        schema: {
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                text: { type: 'string', required: true },
                attachment: {
                  type: 'object',
                  properties: {
                    attachmentId: { type: 'string', required: true },
                    mediaType: { type: 'string', required: true },
                    bytes: { type: 'number' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                    name: { type: 'string' },
                  },
                  additionalProperties: true,
                },
              },
              additionalProperties: false,
            },
          ],
        },
        render(_args, value) {
          if (value && typeof value === 'object') {
            const blocks = [{ type: 'text', text: String(value.text ?? '') }]
            if (value.attachment) blocks.push({ type: 'image', attachment: value.attachment })
            return blocks
          }
          return [{ type: 'text', text: String(value) }]
        },
      },
      execute: inspectLivePreviewTool,
    }),
  ]

  return {
    tools,
    tickets,
    routeHandler: livePreviewRouteHandler,
    handleEndpoint,
    openTicket,
    updateTicket,
    closeTicket,
    listTickets,
    frameUrlOf,
    runPlaywrightInspect,
    dispose() {
      tickets.clear()
    },
  }
}
