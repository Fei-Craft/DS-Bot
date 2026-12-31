// Lazy compatibility runtime for standard third-party DSH Web client plugins (`dsh.client`).
// This module is dynamically imported by `ui-plugin-loader.js` ONLY when `/api/ui-plugins/manifest`
// contains a `kind: 'dsh-client'` plugin, keeping zero eager bytes in the desktop first-load bundle.
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as DshClientStore from './dsh-client-store-compat.js'
import { noteClientError } from '../../../ds-bot/src/client/diagnostics.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import { getAppLocale } from './locale.js'
import { appearanceHostFor } from './appearance-host.js'
import { bustImportUrl } from './import-url.js'
import * as OwnPrimitives from './primitives.js'

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/
const DSH_BOT_REFUSALS = new Set([
  'bot/refused', 'bot/invalid', 'bot/read-only', 'bot/not-found', 'bot/stale', 'bot/browser-off', 'bot/forbidden',
  'bot/session-corrupt',
])
const DSH_BOT_GATEWAY_TRANSPORT_CODES = new Set(['gateway/internal', 'gateway/timeout', 'gateway/unavailable'])

const DSH_TOKEN_BRIDGE_CSS = `
html body {
  --dsw-font-family: var(--bt-font, system-ui, -apple-system, sans-serif);
  --dsw-font-markdown-code-font-family: var(--bt-mono, ui-monospace, SFMono-Regular, monospace);
  --dsw-font-xs-13: 13px;
  --dsw-font-markdown-base: 14px;
  --dsw-font-markdown-base-strong: 600;
  --dsw-font-markdown-code: 13px;
  --dsw-font-markdown-code-block: 13px;
  --dsw-font-markdown-h1: 20px;
  --dsw-font-markdown-h2: 17px;
  --dsw-font-markdown-h3: 15px;
  --dsw-font-markdown-h4: 14px;
  --dsw-font-markdown-table: 13px;
  --dsw-font-markdown-table-head: 13px;
  --dsw-radius-xs: 4px;
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 8px;
  --dsw-radius-lg: 12px;
  --dsw-radius-xl: 16px;
  --dsw-radius-panel: 12px;
  --dsw-focus-ring-width: 2px;
  --dsw-focus-ring-color: var(--bt-accent);
  --dsw-alias-bg-base: var(--bt-main);
  --dsw-alias-bg-layer-1: var(--bt-sidebar);
  --dsw-alias-bg-layer-2: var(--bt-card);
  --dsw-alias-bg-layer-3: var(--bt-hover);
  --dsw-alias-bg-layer-4: var(--bt-active);
  --dsw-alias-bg-mask-1: color-mix(in srgb, var(--bt-ink) 32%, transparent);
  --dsw-alias-bg-module-platform: var(--bt-card);
  --dsw-alias-bg-skeleton: var(--bt-hover);
  --dsw-alias-border-l1: var(--bt-line);
  --dsw-alias-border-l2: var(--bt-line-2);
  --dsw-alias-border-l2-darkmode-thin: var(--bt-line);
  --dsw-alias-border-l3: var(--bt-line-2);
  --dsw-alias-border-l4: var(--bt-line-2);
  --dsw-alias-brand-primary: var(--bt-accent);
  --dsw-alias-link: var(--bt-accent);
  --dsw-alias-label-primary: var(--bt-ink);
  --dsw-alias-label-primary-foreground: #fff;
  --dsw-alias-label-secondary: var(--bt-ink-2);
  --dsw-alias-label-tertiary: var(--bt-ink-3);
  --dsw-alias-label-caption: var(--bt-ink-3);
  --dsw-alias-label-dimmed: var(--bt-ink-3);
  --dsw-alias-label-error: var(--bt-danger);
  --dsw-alias-label-shimmer: var(--bt-ink-2);
  --dsw-alias-button-primary-fill: var(--bt-accent);
  --dsw-alias-button-primary-hover: color-mix(in srgb, var(--bt-accent) 88%, var(--bt-ink));
  --dsw-alias-button-ghost-active-fill: var(--bt-active);
  --dsw-alias-button-ghost-active-border: var(--bt-line-2);
  --dsw-alias-button-tool-bar-fill: var(--bt-hover);
  --dsw-alias-button-tool-bar-hover: var(--bt-active);
  --dsw-alias-interactive-bg-hover: var(--bt-hover);
  --dsw-alias-interactive-bg-active: var(--bt-active);
  --dsw-alias-interactive-bg-hover-danger: var(--bt-danger-soft);
  --dsw-alias-state-business-primary: var(--bt-accent);
  --dsw-alias-state-error-primary: var(--bt-danger);
  --dsw-alias-state-idle-primary: var(--bt-ink-3);
  --dsw-alias-state-success-primary: var(--bt-ok, #16a34a);
  --dsw-alias-state-success-tertiary: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-state-warn-primary: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-label: var(--bt-warn, #d97706);
  --dsw-alias-state-warn-tertiary: color-mix(in srgb, var(--bt-warn, #d97706) 14%, transparent);
  --dsw-alias-hovercard-bg: var(--bt-card);
  --dsw-alias-hovercard-label-primary: var(--bt-ink);
  --dsw-alias-tooltip-bg: var(--bt-ink);
  --dsw-alias-tooltip-label: var(--bt-main);
  --dsw-alias-tooltip-key-bg: color-mix(in srgb, var(--bt-main) 18%, transparent);
  --dsw-alias-toast-bg: var(--bt-card);
  --dsw-alias-toast-label: var(--bt-ink);
  --dsw-alias-toast-action: var(--bt-accent);
  --dsw-alias-switch-thumb: #fff;
  --dsw-alias-menu-group-header-fill: var(--bt-sidebar);
  --dsw-alias-menu-icon: var(--bt-ink-2);
  --dsw-alias-markdown-code-block: color-mix(in srgb, var(--bt-ink) 4%, var(--bt-main));
  --dsw-alias-markdown-code-block-banner: color-mix(in srgb, var(--bt-ink) 6%, var(--bt-main));
  --dsw-alias-markdown-inline-code: var(--bt-hover);
  --dsw-alias-code-diff-added: color-mix(in srgb, var(--bt-ok, #16a34a) 16%, transparent);
  --dsw-alias-code-diff-deleted: color-mix(in srgb, var(--bt-danger) 16%, transparent);
  --dsw-alias-file-diff-added-bg: color-mix(in srgb, var(--bt-ok, #16a34a) 14%, transparent);
  --dsw-alias-file-diff-added-marker: var(--bt-ok, #16a34a);
  --dsw-alias-file-diff-deleted-bg: color-mix(in srgb, var(--bt-danger) 14%, transparent);
  --dsw-alias-file-diff-deleted-marker: var(--bt-danger);
  --dsw-alias-json-tree-hover: var(--bt-hover);
  --dsw-alias-json-tree-icon: var(--bt-ink-3);
  --dsw-alias-json-tree-keyword: var(--bt-accent);
  --dsw-alias-json-tree-number: var(--bt-warn, #d97706);
  --dsw-alias-json-tree-property: var(--bt-ink);
  --dsw-alias-json-tree-punctuation: var(--bt-ink-3);
  --dsw-alias-json-tree-string: var(--bt-ok, #16a34a);
  --dsw-alias-scrollbar-bg-l2: var(--bt-line-2);
  --dsw-alias-scrollbar-hover-l2: var(--bt-ink-3);
  --dsw-specific-bubble: var(--bt-card);
  --dsw-specific-input-major: var(--bt-card);
  --dsw-specific-menu: var(--bt-card);
  --dsw-menu-surface-fill: var(--bt-card);
  --dsw-menu-backdrop-filter: blur(16px);
  --dsw-mask-blur: blur(4px);
  --dsw-elevation-stroke-color: var(--bt-line);
  --dsw-elevation-soft: 0 2px 8px color-mix(in srgb, var(--bt-ink) 8%, transparent);
  --dsw-elevation-panel: var(--bt-dialog-shadow, 0 8px 24px rgba(0, 0, 0, .14));
  --dsw-elevation-prominent: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-shadow-lv3: var(--bt-dialog-shadow, 0 12px 32px rgba(0, 0, 0, .2));
  --dsw-static-amber-400: #fbbf24;
  --dsw-static-amber-500: #f59e0b;
  --dsw-static-deepseek-450: #4d6bfe;
  --dsw-static-deepseek-500: #3b5bfd;
  --dsw-static-green-500: #22c55e;
  --dsw-static-neutral-bluish-300: #94a3b8;
  --dsw-static-red-600: #dc2626;
}
html body[data-ds-dark-theme] {
  --dsw-alias-bg-mask-1: rgba(0, 0, 0, .56);
  --dsw-elevation-soft: 0 2px 10px rgba(0, 0, 0, .32);
}
`

export function stripClientSuffix(spec) {
  return typeof spec === 'string' && spec.endsWith('/client') ? spec.slice(0, -7) : spec
}

export function ensureDshTokenStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.head) return
  if (doc.head.querySelector('style[data-dsb-dsh-tokens]')) return
  const style = doc.createElement('style')
  style.setAttribute('data-dsb-dsh-tokens', '1')
  style.textContent = DSH_TOKEN_BRIDGE_CSS
  doc.head.append(style)
}

function untaggedStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return new Set()
  return new Set(doc.querySelectorAll('style:not([data-plugin])'))
}

function addedStyles(before, doc = typeof document !== 'undefined' ? document : null) {
  return Array.from(untaggedStyles(doc)).filter(el => !before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens'))
}

function claimStyles(ownerId, before, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return
  for (const el of untaggedStyles(doc)) {
    if (!before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens')) {
      el.setAttribute('data-plugin', ownerId)
    }
  }
}

export function removeOwnedPluginStyles(ownerId, doc = typeof document !== 'undefined' ? document : null) {
  const removed = []
  if (!doc || !ownerId) return removed
  for (const el of doc.querySelectorAll('style[data-plugin]')) {
    if (el.getAttribute('data-plugin') !== ownerId) continue
    el.remove()
    removed.push(el)
  }
  return removed
}

function randomRpcId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function assertRpcTarget(channel, endpoint) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) {
    throw new TypeError(`dsh-bridge: invalid RPC channel ${JSON.stringify(channel)}`)
  }
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
  const segments = endpoint.split('/')
  if (segments.some(seg => !ENDPOINT_SEGMENT_RE.test(seg))) {
    throw new TypeError(`dsh-bridge: invalid RPC endpoint ${JSON.stringify(endpoint)}`)
  }
}

function createStaticObservable(initial) {
  const listeners = new Set()
  let value = initial
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of Array.from(listeners)) {
        try { listener() } catch { /* ignore */ }
      }
    },
  }
}

/**
 * Create a browser DSH Connection unary RPC caller matching `@deepseek-ai/dsh-client-connection`'s wire format.
 */
export function createDshConnectionRpc(fetchImpl = globalThis.fetch) {
  const send = (input, init) => {
    if (typeof fetchImpl !== 'function') {
      return Promise.reject(new Error('dsh-bridge: fetch is unavailable'))
    }
    return fetchImpl(input, init)
  }
  return {
    async call(channel, endpoint, payload, signal) {
      assertRpcTarget(channel, endpoint)
      const rpcId = randomRpcId()
      const route = `${channel}/${endpoint}`.slice(1)
      const response = await send(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: endpoint,
          payload,
        }),
        ...(signal === undefined ? {} : { signal }),
      })
      if (!response.ok) {
        throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`)
      }
      const envelope = await response.json()
      signal?.throwIfAborted?.()
      if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !envelope.result) {
        throw new Error(`invalid RPC response envelope for ${endpoint}`)
      }
      return envelope.result
    },
  }
}

/**
 * Create a caller for DS Bot's host `api/bot` channel: POST `api/bot` with
 * `{ endpoint, payload }` and unwrap the `{ ok, value, error }` reply.
 */
export function createDshBotCall(fetchImpl = globalThis.fetch) {
  return {
    async call(endpoint, payload, signal) {
      if (typeof endpoint !== 'string' || endpoint === '') throw new TypeError('dsh-bridge: endpoint must be a non-empty string')
      // Capture offline state before fetch() starts so a drop after the request left
      // is never downgraded to not-delivered (same rule as ds-bot's client api.js).
      const offlineBeforeSend = typeof navigator !== 'undefined' && navigator.onLine === false
      let response
      try {
        response = await fetchImpl('api/bot', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint, payload: payload ?? null }),
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        const phase = offlineBeforeSend ? DELIVERY_PHASE.NOT_DELIVERED : DELIVERY_PHASE.DELIVERED_UNKNOWN
        const failure = Object.assign(new Error(`dsh-bridge: host request "${endpoint}" failed: network error: ${error?.message ?? error}`), {
          code: 'NETWORK', transport: true, phase, cause: error,
        })
        noteClientError(endpoint, failure)
        throw failure
      }
      if (!response.ok) {
        const status = response.status
        const transport = status >= 500 || status === 408
        const phase = transport ? DELIVERY_PHASE.DELIVERED_UNKNOWN : DELIVERY_PHASE.NOT_DELIVERED
        const error = Object.assign(new Error(`dsh-bridge: host request "${endpoint}" failed: HTTP ${status}`), {
          code: `HTTP_${status}`, status, transport, phase,
        })
        noteClientError(endpoint, error)
        throw error
      }
      let result
      try {
        result = await response.json()
      } catch (cause) {
        if (cause?.name === 'AbortError') throw cause
        const error = Object.assign(new Error(`dsh-bridge: host request "${endpoint}" returned invalid JSON`), {
          code: 'NETWORK', transport: true, phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
        })
        noteClientError(endpoint, error)
        throw error
      }
      const hasStructuredError = result?.error !== null
        && typeof result?.error === 'object'
        && !Array.isArray(result.error)
        && typeof result.error.code === 'string'
        && result.error.code !== ''
      if (
        result === null
        || typeof result !== 'object'
        || Array.isArray(result)
        || typeof result.ok !== 'boolean'
        || (result.ok === false && !hasStructuredError)
      ) {
        const error = Object.assign(new Error(`dsh-bridge: host request "${endpoint}" returned an invalid response`), {
          code: 'NETWORK', transport: true, phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
        })
        noteClientError(endpoint, error)
        throw error
      }
      if (result.ok) return result.value
      const code = result.error.code
      const message = (typeof result.error.message === 'string' && result.error.message !== '')
        ? result.error.message
        : 'host request failed'
      const transport = DSH_BOT_GATEWAY_TRANSPORT_CODES.has(code)
      const phase = DSH_BOT_REFUSALS.has(code) ? DELIVERY_PHASE.NOT_DELIVERED : DELIVERY_PHASE.DELIVERED_UNKNOWN
      const error = new Error(message)
      error.code = code
      if (transport) error.transport = true
      error.phase = phase
      if (result.error.details !== undefined) error.details = result.error.details
      if (!DSH_BOT_REFUSALS.has(code)) noteClientError(endpoint, error)
      throw error
    },
  }
}

function makeRemoteError(err) {
  const message = typeof err?.message === 'string' && err.message !== '' ? err.message : 'Remote call failed'
  const error = new Error(message)
  if (err && typeof err === 'object') {
    if (err.code !== undefined) error.code = err.code
    if (err.details !== undefined) error.details = err.details
  }
  return error
}

/**
 * Create a DSH `ctx.remote` facade backed by `connection.rpc.call('/api', '<ns>/<method>', ...)`.
 * Supports both generated `$mount(contribution)` namespaces and dynamic `remote.<ns>.<method>(payload)` calls.
 */
export function createDshRemote(rpc) {
  const namespaces = new Map()
  const eventListeners = new Map()

  const invoke = async (namespace, method, payload, signal) => {
    const result = await rpc.call('/api', `${namespace}/${method}`, payload, signal)
    if (result?.ok) return result.value
    throw makeRemoteError(result?.error)
  }

  const getNamespaceProxy = (namespace) => {
    let nsObj = namespaces.get(namespace)
    if (nsObj) return nsObj
    const installed = Object.create(null)
    nsObj = new Proxy(installed, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return target[prop]
        if (prop in target) return target[prop]
        const method = String(prop)
        return (payload, options) => invoke(namespace, method, payload, options?.signal ?? (options instanceof AbortSignal ? options : undefined))
      },
    })
    namespaces.set(namespace, nsObj)
    return nsObj
  }

  const hostFacts = {
    get home() { return undefined },
    get isLoopback() {
      const hostname = typeof globalThis.location?.hostname === 'string' ? globalThis.location.hostname : '127.0.0.1'
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
    },
  }

  const base = {
    $host: hostFacts,
    $on(event, listener) {
      if (typeof listener !== 'function') return () => {}
      let set = eventListeners.get(event)
      if (!set) {
        set = new Set()
        eventListeners.set(event, set)
      }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    $mount(contribution) {
      const descriptors = Array.isArray(contribution)
        ? contribution
        : (Array.isArray(contribution?.descriptors) ? contribution.descriptors : [])
      const mounted = []
      for (const desc of descriptors) {
        if (!desc?.namespace || !desc?.method) continue
        const ns = getNamespaceProxy(desc.namespace)
        const fn = (payload, options) => invoke(
          desc.namespace,
          desc.method,
          payload,
          options?.signal ?? (options instanceof AbortSignal ? options : undefined),
        )
        ns[desc.method] = fn
        mounted.push([ns, desc.method, fn])
      }
      return () => {
        for (const [ns, method, fn] of mounted) {
          if (ns[method] === fn) delete ns[method]
        }
      }
    },
  }

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      return getNamespaceProxy(String(prop))
    },
  })
}

const DSH_DEFAULT_PREFERENCE = 'system'
const DSH_BUILTIN_THEMES = Object.freeze([
  Object.freeze({ id: 'light', colorScheme: 'light', tokens: Object.freeze({}) }),
  Object.freeze({ id: 'dark', colorScheme: 'dark', tokens: Object.freeze({}) }),
])
const DSH_DEFAULT_FONT_SIZES = Object.freeze({ text: 14, code: 11, terminal: 13 })
// DSH applies font sizes through its own boot-theme CSS variables
// (content/code/terminal font-size, plus a per-role font-family variable); this
// bridge only validates and tracks the values so a plugin UI reads a coherent
// snapshot. It never writes DSH's private variables itself, so it must not
// reference their names — that keeps the desktop UI off DSH-private carriers.
const DSH_FONT_SIZE_SPECS = Object.freeze({
  text: Object.freeze({ min: 10, max: 22 }),
  code: Object.freeze({ min: 10, max: 16 }),
  terminal: Object.freeze({ min: 10, max: 20 }),
})
const DSH_FONT_FAMILY_FIELDS = Object.freeze({ text: 'textFontFamily', code: 'codeFontFamily', terminal: 'terminalFontFamily' })
const DSH_GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math',
  'fangsong', '-apple-system', 'blinkmacsystemfont',
])
// DSH's inspectable token catalogue; a client exposes these plus any tokens a
// registered theme or override contributes, so a theme editor can preview them.
const DSH_BUILTIN_INSPECT_TOKENS = Object.freeze([
  { name: '--dsw-alias-bg-base', description: 'Application base background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-base' },
  { name: '--dsw-alias-bg-layer-1', description: 'Primary raised surface background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-layer-1' },
  { name: '--dsw-alias-bg-layer-2', description: 'Secondary nested surface background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-layer-2' },
  { name: '--dsw-alias-bg-overlay', description: 'Overlay and popover background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-overlay' },
  { name: '--dsw-alias-border-l1', description: 'Primary subtle border.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-border-l1' },
  { name: '--dsw-alias-border-l2', description: 'Secondary stronger border.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-border-l2' },
  { name: '--dsw-alias-brand-primary', description: 'Primary brand accent.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-brand-primary' },
  { name: '--dsw-alias-label-primary', description: 'Primary text color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-label-primary' },
  { name: '--dsw-alias-label-secondary', description: 'Secondary text color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-label-secondary' },
  { name: '--dsw-alias-state-error-primary', description: 'Primary error state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-error-primary' },
  { name: '--dsw-alias-state-idle-primary', description: 'Primary inactive state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-idle-primary' },
  { name: '--dsw-alias-state-success-primary', description: 'Primary success state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-success-primary' },
  { name: '--dsw-alias-state-warn-primary', description: 'Primary warning state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-warn-primary' },
  { name: '--dsw-specific-sidebar-fill', description: 'Sidebar column and title-row background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-specific-sidebar-fill' },
])

// Mirrors DSH's normalizeFontFamily: trim quotes/control chars, collapse
// whitespace, drop empties, and quote every concrete family while leaving the
// CSS generic keywords bare.
function normalizeFontFamily(value) {
  if (typeof value !== 'string') return ''
  return value
    .split(',')
    .map((name) => name.replace(/["'\\<>\u0000-\u001f\u007f]/gu, '').replace(/\s+/g, ' ').trim())
    .filter((name) => name !== '')
    .map((name) => (DSH_GENERIC_FAMILIES.has(name.toLowerCase()) ? name : `"${name}"`))
    .join(', ')
}

function dynamicInspectToken(name) {
  return {
    name,
    description: 'Theme token registered by the current Client composition.',
    valueType: 'CSS value',
    requiresLightAndDark: true,
    ...(name.startsWith('--') ? { cssVariable: name } : {}),
  }
}

// Theme tokens are written onto body.style as inline CSS custom properties. Only
// --dsw-* custom properties belong to DSH's theme contract: a non-custom name like
// `display` could restyle the whole app, and DS Bot's own --bt-* palette is not a
// plugin surface.
const DSW_TOKEN_NAME_RE = /^--dsw-[A-Za-z0-9_-]+$/

function validateThemeTokenName(name, context) {
  if (typeof name !== 'string' || !name.startsWith('--')) {
    throw new TypeError(`${context}: token ${JSON.stringify(name)} is not a CSS custom property — theme tokens must be --dsw-* custom properties`)
  }
  if (!name.startsWith('--dsw-')) {
    throw new TypeError(`${context}: token "${name}" is not allowed — theme tokens must be --dsw-* custom properties`)
  }
  if (!DSW_TOKEN_NAME_RE.test(name)) {
    throw new TypeError(`${context}: token "${name}" is not a valid CSS custom property name`)
  }
  return name
}

function validateThemeTokenValue(name, value, context) {
  if (typeof value !== 'string') throw new TypeError(`${context}: token "${name}" value must be a string`)
  if (value.trim() === '') throw new TypeError(`${context}: token "${name}" value must not be empty`)
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`${context}: token "${name}" value must not contain control characters`)
  return value
}

function validateOverrideTokens(sourceId, tokens) {
  if (!tokens || typeof tokens !== 'object') throw new TypeError('overrideTokens: tokens must be an object')
  const validated = {}
  for (const [name, value] of Object.entries(tokens)) {
    validateThemeTokenName(name, `theme override from "${sourceId}"`)
    if (typeof value === 'string') {
      throw new TypeError(`theme override "${name}" from "${sourceId}" is a bare string — pass { light: ${JSON.stringify(value)}, dark: ${JSON.stringify(value)} } (repeat the value when it is the same in both palettes); a single value goes illegible when the user switches color scheme`)
    }
    if (!value || typeof value !== 'object' || typeof value.light !== 'string' || typeof value.dark !== 'string') {
      throw new TypeError(`theme override "${name}" from "${sourceId}" must map to a { light, dark } pair of strings — one value per color scheme`)
    }
    validateThemeTokenValue(name, value.light, `theme override from "${sourceId}"`)
    validateThemeTokenValue(name, value.dark, `theme override from "${sourceId}"`)
    validated[name] = { light: value.light, dark: value.dark }
  }
  return validated
}

// Icon validation depends on DSH's ICON_SYMBOLS catalogue, which DS Bot does not
// ship. When a catalogue is provided we check membership; otherwise we do the
// structural checks DSH also does (SVG namespace, viewBox, no style/script, ids
// namespaced to the icon) and skip only the member lookup.
function validateThemeIcons(id, icons, iconSymbols) {
  if (icons == null) return undefined
  if (typeof icons !== 'object') throw new TypeError(`theme "${id}" icons must be an object`)
  const copy = {}
  for (const [name, markup] of Object.entries(icons)) {
    const fail = (problem) => { throw new TypeError(`theme "${id}" icon "${name}" ${problem}`) }
    if (iconSymbols && !Object.prototype.hasOwnProperty.call(iconSymbols, name)) fail('is not an ICON_SYMBOLS id')
    if (typeof markup !== 'string') fail('must be an SVG document string')
    copy[name] = markup
    if (typeof globalThis.DOMParser === 'undefined') continue
    const parser = new globalThis.DOMParser()
    const root = parser.parseFromString(markup, 'image/svg+xml').documentElement
    if (root.namespaceURI !== 'http://www.w3.org/2000/svg' || root.localName !== 'svg' || root.querySelector('parsererror') !== null) fail('is not a well-formed SVG-namespace <svg> document')
    if (!root.hasAttribute('viewBox')) fail('needs a viewBox')
    if (root.querySelector('style, script') !== null) fail('must not contain <style> or <script>')
    for (const element of root.querySelectorAll('[id]')) {
      if (!element.id.startsWith(`${name}-`)) fail(`element id "${element.id}" must start with "${name}-"`)
    }
  }
  return Object.freeze(copy)
}

// DSH's ThemeRuntime service. The appearance baseline is owned by mode.js (the
// appearance host): this bridge never writes data-ds-* itself; it asks the host
// for a per-owner override and the host paints the document. Theme preferences
// and font entries are per-owner stacks, so unloading a plugin in any order
// falls back to the remaining stack top or the user's own appearance.
export function createThemeBridge(doc = typeof document !== 'undefined' ? document : null, { iconSymbols = null } = {}) {
  const host = appearanceHostFor(doc)
  const hostOwner = {}

  let revision = 0
  let registeredThemes = []
  let themesRef = Object.freeze([...DSH_BUILTIN_THEMES])
  let overrideSeq = 0
  const overrides = new Map()
  // A layer is scoped to the owner that set it: the same source id from two
  // plugins is two independent layers, and one owner's release must not drop
  // the other's.
  const overrideLayerKey = (owner, sourceId) => JSON.stringify([owner ?? null, sourceId])
  const listeners = new Set()
  const themeEntries = []
  const fontEntries = []

  const allThemes = () => themesRef
  const hasTheme = (id) => DSH_BUILTIN_THEMES.some((theme) => theme.id === id) || registeredThemes.some((entry) => entry.theme.id === id)

  const rebuildThemesRef = () => {
    themesRef = Object.freeze([...DSH_BUILTIN_THEMES, ...registeredThemes.map((entry) => entry.theme)])
  }

  const themePreference = () => (themeEntries.length > 0 ? themeEntries[themeEntries.length - 1].id : host.getMode())

  const resolveActive = (preference) => {
    const resolvedId = preference === 'system' ? host.getBaseline() : preference
    return allThemes().find((theme) => theme.id === resolvedId) ?? DSH_BUILTIN_THEMES[host.getBaseline() === 'dark' ? 1 : 0]
  }

  const composeActive = (active) => {
    if (overrides.size === 0) return active
    const tokens = { ...active.tokens }
    for (const layer of [...overrides.values()].sort((a, b) => a.seq - b.seq)) {
      for (const [name, modes] of Object.entries(layer.tokens)) tokens[name] = modes[active.colorScheme]
    }
    return Object.freeze({ ...active, tokens: Object.freeze(tokens) })
  }

  const computedFontSizes = () => {
    const sizes = { ...DSH_DEFAULT_FONT_SIZES }
    for (const entry of fontEntries) if (entry.kind === 'size') sizes[entry.role] = entry.value
    return Object.freeze(sizes)
  }
  const computedFontFamilies = () => {
    const families = { text: '', code: '', terminal: '' }
    for (const entry of fontEntries) if (entry.kind === 'family') families[entry.role] = entry.value
    return Object.freeze(families)
  }

  const fieldsOf = () => {
    const preference = themePreference()
    return {
      preference,
      fontSizes: computedFontSizes(),
      fontFamilies: computedFontFamilies(),
      active: composeActive(resolveActive(preference)),
      themes: themesRef,
    }
  }
  const signatureOf = (fields) => JSON.stringify([
    fields.preference,
    fields.fontSizes,
    fields.fontFamilies,
    fields.active.id,
    fields.active.colorScheme,
    fields.active.tokens,
    fields.themes.map((theme) => theme.id),
  ])

  let fields = fieldsOf()
  let lastSignature = signatureOf(fields)
  let snapshot = Object.freeze({ ...fields, revision: 0 })
  const mode = createStaticObservable(snapshot.active.colorScheme)

  // Tokens we last wrote onto <body>; the next applyTokens removes any of these the
  // active theme no longer defines, so a switch to a tokenless theme (or an unload)
  // does not leave stale --dsw-* inline values behind.
  let writtenTokens = new Set()

  const applyTokens = (current) => {
    if (!doc) return
    const style = doc.body?.style
    const nextTokens = current.active?.tokens || {}
    // Defense in depth: registration validated the names, but a snapshot handed to
    // applyTokens must never put a name outside the --dsw-* prefix on body.style
    // (nor a non-custom property) even if a future caller bypasses the entry checks.
    const nextNames = new Set()
    for (const name of Object.keys(nextTokens)) if (DSW_TOKEN_NAME_RE.test(name)) nextNames.add(name)
    if (style && typeof style.setProperty === 'function') {
      for (const name of writtenTokens) {
        if (!nextNames.has(name)) { try { style.removeProperty(name) } catch { /* skip */ } }
      }
      for (const name of nextNames) {
        try { style.setProperty(name, nextTokens[name]) } catch { /* skip one bad token */ }
      }
      writtenTokens = nextNames
    }
  }

  // Mirror the top preference into the host as one scoped override. The host owns
  // the document attributes; this bridge only expresses the plugin's wish.
  const syncHostOverride = () => {
    const top = themeEntries.length > 0 ? themeEntries[themeEntries.length - 1].id : null
    if (top && top !== 'system') host.setOverride(hostOwner, resolveActive(top).colorScheme)
    else host.clearOverride(hostOwner)
  }

  let reconciling = 0
  let reconcileAgain = false
  const reconcile = () => {
    if (reconciling > 0) { reconcileAgain = true; return }
    reconciling += 1
    try {
      do {
        reconcileAgain = false
        const next = fieldsOf()
        const nextSignature = signatureOf(next)
        const changed = nextSignature !== lastSignature
        if (changed) {
          lastSignature = nextSignature
          fields = next
          revision += 1
          snapshot = Object.freeze({ ...next, revision })
        }
        // Paint the document before any observer runs: a synchronous theme/change
        // listener must already see the new body[data-ds-dark-theme] and tokens.
        syncHostOverride()
        if (changed) {
          applyTokens(snapshot)
          mode.set(snapshot.active.colorScheme)
          for (const listener of Array.from(listeners)) {
            try { listener(snapshot) } catch { /* one subscriber must not break the rest */ }
          }
        }
      } while (reconcileAgain)
    } finally {
      reconciling -= 1
    }
  }

  const stopHost = host.subscribe((event) => {
    if (event.type === 'mode') {
      // The user changed DS Bot's own appearance setting: it wins over any plugin
      // theme preference.
      themeEntries.length = 0
      reconcile()
    } else if (event.type === 'system') {
      reconcile()
    }
  })

  const setFontSizeWithOwner = (owner, role, px) => {
    if (!Object.prototype.hasOwnProperty.call(DSH_FONT_SIZE_SPECS, role)) throw new Error(`unknown font role "${role}"`)
    const spec = DSH_FONT_SIZE_SPECS[role]
    if (!Number.isInteger(px) || px < spec.min || px > spec.max) throw new Error(`${role} font size ${px} is outside ${spec.min}..${spec.max}`)
    const at = fontEntries.findIndex((entry) => entry.owner === owner && entry.kind === 'size' && entry.role === role)
    if (at >= 0) fontEntries.splice(at, 1)
    fontEntries.push({ owner, kind: 'size', role, value: px })
    reconcile()
  }

  const setFontFamilyWithOwner = (owner, role, value) => {
    if (!Object.prototype.hasOwnProperty.call(DSH_FONT_FAMILY_FIELDS, role)) throw new Error(`unknown font role "${role}"`)
    const next = normalizeFontFamily(value)
    const at = fontEntries.findIndex((entry) => entry.owner === owner && entry.kind === 'family' && entry.role === role)
    if (at >= 0) fontEntries.splice(at, 1)
    fontEntries.push({ owner, kind: 'family', role, value: next })
    reconcile()
  }

  const registerWithOwner = (definition, owner) => {
    if (!definition || typeof definition !== 'object') throw new TypeError('theme definition must be an object')
    // Snapshot the own fields once: a getter that returns different values on
    // successive reads must not slip an unvalidated tokens map into the theme.
    const snapshot = { ...definition }
    const id = snapshot.id
    if (id === 'system') throw new Error('"system" is a preference, not a registrable theme id')
    if (typeof id !== 'string' || !id) throw new Error('theme definition needs a string id')
    if (hasTheme(id)) throw new Error(`theme "${id}" is already registered`)
    const icons = validateThemeIcons(id, snapshot.icons, iconSymbols)
    const tokens = {}
    const rawTokens = snapshot.tokens
    if (rawTokens != null) {
      if (typeof rawTokens !== 'object') throw new TypeError(`theme "${id}" tokens must be an object`)
      for (const [name, value] of Object.entries(rawTokens)) {
        validateThemeTokenName(name, `theme "${id}"`)
        validateThemeTokenValue(name, value, `theme "${id}"`)
        tokens[name] = value
      }
    }
    const theme = Object.freeze({
      ...snapshot,
      id,
      colorScheme: snapshot.colorScheme === 'dark' ? 'dark' : 'light',
      tokens: Object.freeze(tokens),
      ...(icons ? { icons } : {}),
    })
    const entry = { theme, owner }
    registeredThemes = [...registeredThemes, entry]
    rebuildThemesRef()
    reconcile()
    return () => {
      if (!registeredThemes.includes(entry)) return
      registeredThemes = registeredThemes.filter((item) => item !== entry)
      rebuildThemesRef()
      for (let i = themeEntries.length - 1; i >= 0; i--) {
        if (themeEntries[i].id !== 'system' && !hasTheme(themeEntries[i].id)) themeEntries.splice(i, 1)
      }
      reconcile()
    }
  }

  const overrideTokensWithOwner = (sourceId, tokens, owner) => {
    if (typeof sourceId !== 'string' || !sourceId) throw new TypeError('overrideTokens: source must be a non-empty string')
    const validated = validateOverrideTokens(sourceId, tokens)
    const key = overrideLayerKey(owner, sourceId)
    overrides.delete(key)
    const layer = { seq: overrideSeq++, tokens: validated, owner }
    overrides.set(key, layer)
    reconcile()
    return () => {
      if (overrides.get(key) !== layer) return
      overrides.delete(key)
      reconcile()
    }
  }

  const setThemeWithOwner = (owner, id) => {
    if (id !== 'system' && !hasTheme(id)) throw new Error(`theme "${id}" is not registered`)
    const at = themeEntries.findIndex((entry) => entry.owner === owner)
    if (at >= 0) themeEntries.splice(at, 1)
    themeEntries.push({ owner, id })
    reconcile()
  }

  const service = {
    getTheme: () => snapshot,
    getSnapshot: () => mode.getSnapshot(),
    subscribe: (listener) => {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setTheme: (id) => setThemeWithOwner(null, id),
    register: (definition) => registerWithOwner(definition, null),
    overrideTokens: (sourceId, tokens) => overrideTokensWithOwner(sourceId, tokens, null),
    exportInspectTokens: () => {
      const map = new Map()
      for (const token of DSH_BUILTIN_INSPECT_TOKENS) map.set(token.name, token)
      for (const theme of allThemes()) for (const name of Object.keys(theme.tokens || {})) if (!map.has(name)) map.set(name, dynamicInspectToken(name))
      for (const layer of overrides.values()) for (const name of Object.keys(layer.tokens)) if (!map.has(name)) map.set(name, dynamicInspectToken(name))
      return [...map.values()].map((token) => ({ ...token })).sort((left, right) => left.name.localeCompare(right.name))
    },
    setFontSize: (role, px) => setFontSizeWithOwner(null, role, px),
    setFontFamily: (role, value) => setFontFamilyWithOwner(null, role, value),
    mode,
  }

  return {
    service,
    setThemeAs: setThemeWithOwner,
    setFontSizeAs: setFontSizeWithOwner,
    setFontFamilyAs: setFontFamilyWithOwner,
    scope(owner) {
      return {
        getTheme: service.getTheme,
        getSnapshot: service.getSnapshot,
        subscribe: service.subscribe,
        setTheme: (id) => setThemeWithOwner(owner, id),
        setFontSize: (role, px) => setFontSizeWithOwner(owner, role, px),
        setFontFamily: (role, value) => setFontFamilyWithOwner(owner, role, value),
        exportInspectTokens: service.exportInspectTokens,
        mode,
        register: (definition) => registerWithOwner(definition, owner),
        overrideTokens: (sourceId, tokens) => overrideTokensWithOwner(sourceId, tokens, owner),
      }
    },
    releaseOwner(owner) {
      let changed = false
      for (let i = themeEntries.length - 1; i >= 0; i--) {
        if (themeEntries[i].owner === owner) { themeEntries.splice(i, 1); changed = true }
      }
      for (let i = fontEntries.length - 1; i >= 0; i--) {
        if (fontEntries[i].owner === owner) { fontEntries.splice(i, 1); changed = true }
      }
      const kept = registeredThemes.filter((entry) => entry.owner !== owner)
      if (kept.length !== registeredThemes.length) { registeredThemes = kept; rebuildThemesRef(); changed = true }
      for (let i = themeEntries.length - 1; i >= 0; i--) {
        if (themeEntries[i].id !== 'system' && !hasTheme(themeEntries[i].id)) themeEntries.splice(i, 1)
      }
      for (const [key, layer] of Array.from(overrides.entries())) {
        if (layer.owner === owner) { overrides.delete(key); changed = true }
      }
      reconcile()
      return changed
    },
    dispose() {
      stopHost()
      listeners.clear()
      // Remove every token this bridge put on body.style; a reload must not inherit
      // them through a fresh bridge that did not write them itself.
      const style = doc?.body?.style
      if (style && typeof style.removeProperty === 'function') {
        for (const name of writtenTokens) {
          try { style.removeProperty(name) } catch { /* keep clearing the rest */ }
        }
      }
      writtenTokens = new Set()
      host.clearOverride(hostOwner)
    },
  }
}

function extractModuleNamespace(mod) {
  if (!mod || typeof mod !== 'object') return null
  const keys = Object.keys(mod).filter(k => k !== 'default' && k !== '__esModule')
  // DSH 0.3.0 package roots are empty Host plugin stubs exporting only `{ apply() {} }`,
  // while `/client` bundles are side-effect `__ModuleLoader__.load(...)` scripts with zero
  // ESM exports. Require at least one real client export before treating `mod` as an ESM seed.
  if (keys.length > 0 && !(keys.length === 1 && keys[0] === 'apply')) return mod
  if (mod.default && typeof mod.default === 'object') {
    const defKeys = Object.keys(mod.default).filter(k => k !== '__esModule')
    if (defKeys.length > 0 && !(defKeys.length === 1 && defKeys[0] === 'apply')) return mod.default
  }
  return null
}

const DEFAULT_SEED_DESCRIPTORS = new Map([
  ['@deepseek-ai/dsh-client-ui-primitives', {
    packageName: '@deepseek-ai/dsh-client-ui-primitives',
    assetsBase: '/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-primitives/',
    clientDir: '',
  }],
  ['@deepseek-ai/dsh-client-ui-slots', {
    packageName: '@deepseek-ai/dsh-client-ui-slots',
    assetsBase: '/api/ui-plugins/files/%40deepseek-ai%2Fdsh-client-ui-slots/',
    clientDir: '',
  }],
])

const SHARED_LOADER_SYM = Symbol.for('ds-bot.dsh-client-bridge.shared-loader')

// Removing a classic script cannot prevent an already scheduled execution.
// Reject its registrations before they reach any loader sharing the global.
const scriptSignals = new WeakMap()

function ensureSharedModuleLoader(targetGlobal) {
  const existing = targetGlobal.__ModuleLoader__
  if (existing && existing[SHARED_LOADER_SYM]) return existing[SHARED_LOADER_SYM]
  const listeners = new Set()
  const upstreamLoad = existing && typeof existing.load === 'function' ? existing.load.bind(existing) : null
  const queued = existing && Array.isArray(existing.pendingQueue) ? existing.pendingQueue.splice(0) : []
  const buffered = [...queued]
  const dispatch = (registration) => {
    if (typeof document !== 'undefined' && scriptSignals.get(document.currentScript)?.aborted) return
    if (listeners.size === 0) {
      buffered.push(registration)
    } else {
      let firstError = null
      for (const listener of Array.from(listeners)) {
        try {
          listener(registration)
        } catch (error) {
          firstError ??= error
        }
      }
      if (firstError !== null) throw firstError
    }
    if (upstreamLoad) upstreamLoad(registration)
  }
  const api = {
    add(listener) {
      listeners.add(listener)
      if (buffered.length > 0) {
        const items = buffered.splice(0)
        for (const item of items) {
          try { listener(item) } catch { /* ignore stale queued item */ }
        }
      }
      return () => { listeners.delete(listener) }
    },
    dispatch,
  }
  const loaderObj = { mode: 'live', load: dispatch }
  Object.defineProperty(loaderObj, SHARED_LOADER_SYM, { value: api, enumerable: false })
  targetGlobal.__ModuleLoader__ = loaderObj
  return api
}

const defaultBundledModules = new Map()
function loadDefaultBundledModule(pkgId, importFn, targetGlobal) {
  let cached = defaultBundledModules.get(pkgId)
  if (!cached) {
    cached = (async () => {
      const registrations = []
      const shared = targetGlobal ? ensureSharedModuleLoader(targetGlobal) : null
      const unsubscribe = shared
        ? shared.add((registration) => {
            if (registration && stripClientSuffix(registration.id) === pkgId) {
              registrations.push(registration)
            }
          })
        : null
      const needWindowShim = targetGlobal === globalThis && typeof globalThis.window === 'undefined'
      if (needWindowShim) {
        try { globalThis.window = targetGlobal } catch { /* ignore non-writable global */ }
      }
      try {
        const mod = await importFn()
        if (extractModuleNamespace(mod) === null && registrations.length === 0) {
          defaultBundledModules.delete(pkgId)
        }
        return { mod, registrations }
      } finally {
        unsubscribe?.()
        if (needWindowShim && globalThis.window === targetGlobal) {
          try { delete globalThis.window } catch { /* ignore */ }
        }
      }
    })().catch((error) => {
      defaultBundledModules.delete(pkgId)
      throw error
    })
    defaultBundledModules.set(pkgId, cached)
  }
  return cached
}

const SCRIPT_LOAD_CONTEXT_SYM = Symbol.for('ds-bot.dsh-client-bridge.script-load-context')

let scriptRequest = 0
function defaultLoadScript(url, loadContext, signal) {
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error(`dsh-bridge: cannot load script ${url} without a DOM document`))
  }
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    // Bind the load that created this element so registration is attributed to
    // it even while another generation's same-URL load is still in flight.
    if (loadContext) el[SCRIPT_LOAD_CONTEXT_SYM] = loadContext
    if (signal) scriptSignals.set(el, signal)
    el.async = true
    // Chromium can coalesce equal URLs before the first no-store response
    // arrives, even after the old <script> was detached.
    el.src = bustImportUrl(url, ++scriptRequest)
    const finish = () => {
      signal?.removeEventListener('abort', finish)
      el.remove()
      resolve()
    }
    signal?.addEventListener('abort', finish, { once: true })
    el.addEventListener('load', finish, { once: true })
    el.addEventListener('error', () => {
      signal?.removeEventListener('abort', finish)
      el.remove()
      reject(new Error(`dsh-bridge: bundle script ${url} failed to load`))
    }, { once: true })
    document.head.append(el)
  })
}

function resolvePluginAssetUrl(descriptor, reference) {
  if (typeof reference !== 'string' || reference.trim() === '') return ''
  const raw = reference.trim()
  if (/^(?:https?:|data:|blob:)/i.test(raw)) return raw
  const base = descriptor?.assetsBase
  if (typeof base !== 'string' || base === '') return raw
  const cleaned = raw
    .replace(/^\/?plugins\/(?:@[^/]+\/[^/]+|[^@/][^/]*)\//, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
  const encoded = cleaned.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

function resolveChunkUrl(descriptor, fileName) {
  const base = descriptor?.assetsBase ?? ''
  const dir = descriptor?.clientDir ? `${descriptor.clientDir.replace(/^\/+|\/+$/g, '')}/` : ''
  const rel = `${dir}${fileName}`
  const encoded = rel.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  return `${base}${encoded}`
}

/**
 * Create an isolated DSH `window.__ModuleLoader__` registry + plugin loader.
 */
export function createDshClientLoader({
  targetGlobal = globalThis,
  scriptLoader = defaultLoadScript,
  fetchImpl = globalThis.fetch,
  seedOverrides = null,
  seedLoaders = null,
  seedDescriptors = null,
} = {}) {
  const factories = new Map()
  const loadCache = new Map()
  const materializedMeta = new Map()
  const descriptors = new Map(DEFAULT_SEED_DESCRIPTORS)
  if (seedDescriptors && typeof seedDescriptors === 'object') {
    for (const [key, desc] of Object.entries(seedDescriptors)) {
      if (desc && typeof desc === 'object') descriptors.set(stripClientSuffix(key), desc)
    }
  }
  const pendingScripts = new Map()
  // A restricted recovery load (onlyModuleId) only accepts that module's
  // registration; it must not stand in for a normal full load of the same URL.
  const pendingScriptKey = (url, onlyModuleId) => (onlyModuleId === undefined ? url : JSON.stringify([url, onlyModuleId]))
  const materializing = new Set()
  // Sibling chunks register into the global factories map under their bare module
  // id. Keep their exports per owner (not in the shared loadCache), so an owner's
  // inject-bound instance is never reused by another owner, and invalidate() can
  // evict them together with the owner's own module.
  const siblingCaches = new Map()
  const ownerSiblings = new Map()
  const siblingCacheFor = (ownerId) => {
    let cache = siblingCaches.get(ownerId)
    if (!cache) { cache = new Map(); siblingCaches.set(ownerId, cache) }
    return cache
  }
  const rememberSibling = (ownerId, moduleId) => {
    let ids = ownerSiblings.get(ownerId)
    if (!ids) { ids = new Set(); ownerSiblings.set(ownerId, ids) }
    ids.add(moduleId)
  }
  const siblingReferencedByAnotherOwner = (ownerId, moduleId) => {
    for (const [otherOwner, ids] of ownerSiblings) {
      if (otherOwner !== ownerId && ids.has(moduleId)) return true
    }
    return false
  }
  const bundleUrls = new Map()
  const generations = new Map()
  const invalidatedSeeds = new Set()
  const activeSeedEpochs = new Map()
  const inFlightSeedLoads = new Map()
  let seedEpoch = 0
  // Bumped by invalidate(): a script load that started under an older generation
  // must not write factories back into the shared map when it finishes late.
  const ownerGenerations = new Map()
  const generationOf = (ownerId) => ownerGenerations.get(ownerId) ?? 0
  const generationFor = (ownerId) => {
    let generation = generations.get(ownerId)
    if (!generation) {
      generation = {
        controller: new AbortController(),
        pendingScripts: new Map(),
        mountedMetaSheets: new Set(),
        mount: null,
        suspendedStyles: [],
      }
      generations.set(ownerId, generation)
    }
    return generation
  }
  // Which bundle URL registered a shared sibling via __ModuleLoader__.load.
  // moduleId -> { ownerId, bundleUrl, generation }
  const siblingRegistrars = new Map()
  // Script loads tied to an owner: { ownerId, generation, url, onlyModuleId? }
  const loadContexts = new Set()
  let currentLoadContext = null
  // AsyncLocalStorage carries the load context across awaits inside scriptLoader()
  // so a late __ModuleLoader__.load is attributed to the exact load that produced
  // it, not guessed from whichever load context happens to be live. Browsers have
  // no async context, so document.currentScript is matched instead.
  const AsyncLocalStorageCtor = (() => {
    try {
      const hooks = typeof globalThis.process?.getBuiltinModule === 'function'
        ? globalThis.process.getBuiltinModule('node:async_hooks')
        : null
      return hooks && typeof hooks.AsyncLocalStorage === 'function' ? hooks.AsyncLocalStorage : null
    } catch {
      return null
    }
  })()
  const loadContextStore = AsyncLocalStorageCtor ? new AsyncLocalStorageCtor() : null
  const AMBIGUOUS_LOAD_CONTEXT = Symbol('dsh-bridge: ambiguous load context')
  // A registrar record outlives invalidate(); replaying its old bundle URL
  // would hand the new generation the old bundle. Prefer the URL the owner is
  // loading now, including a current-generation load that is still in flight.
  const inFlightBundleUrlFor = (ownerId, onlyModuleId) => {
    for (const context of loadContexts) {
      if (context.ownerId !== ownerId) continue
      if (context.generation !== generationOf(ownerId)) continue
      if (context.onlyModuleId !== undefined && context.onlyModuleId !== onlyModuleId) continue
      return context.url
    }
    return ''
  }
  const contextForRegistration = () => {
    const scoped = loadContextStore ? loadContextStore.getStore() : null
    if (scoped) return scoped
    if (currentLoadContext) return currentLoadContext
    const doc = targetGlobal && typeof targetGlobal.document === 'object' ? targetGlobal.document : null
    const currentScript = doc ? doc.currentScript : null
    // defaultLoadScript stamps its load context on the script element it created.
    // Prefer that over URL matching so a same-URL stale load cannot be mistaken
    // for the current one; register's generation guard rejects an expired context.
    const bound = currentScript && typeof currentScript === 'object'
      ? currentScript[SCRIPT_LOAD_CONTEXT_SYM]
      : null
    if (bound) return bound
    if (loadContexts.size === 0) return null
    // No element attribution (e.g. a custom scriptLoader): fall back to the
    // script URL, but refuse multiple same-URL candidates instead of guessing.
    let src = ''
    if (currentScript) {
      src = typeof currentScript.src === 'string' && currentScript.src
        ? currentScript.src
        : (typeof currentScript.getAttribute === 'function' ? currentScript.getAttribute('src') || '' : '')
    }
    if (src) {
      const base = typeof doc.baseURI === 'string' ? doc.baseURI : undefined
      const matches = Array.from(loadContexts).filter((context) => {
        if (context.url === src) return true
        try {
          return new URL(context.url, base).href === src
        } catch {
          return false
        }
      })
      if (matches.length === 1) return matches[0]
    }
    return AMBIGUOUS_LOAD_CONTEXT
  }

  // One ThemeRuntime for the whole client composition: every plugin's ctx.theme
  // is a facade over this shared instance, so a theme set by one plugin is seen
  // by all of them (and reaches the real document through mode.js's appearance host).
  const sharedThemeBridge = createThemeBridge()

  // Map a plugin's declared `dsh.client.inject` specs onto what DS Bot can provide.
  // Unknown specs are recorded so require() fails with a precise message instead
  // of pretending the module exists.
  let warnedSettingsShim = false
  const makeSettingsShim = (ownerId) => {
    const cache = new Map()
    const component = (name) => function DshSettingsShim(props) {
      if (!warnedSettingsShim) {
        warnedSettingsShim = true
        console.warn(`ds-bot: plugin "${ownerId}" required @deepseek-ai/dsh-client-ui-settings; DS Bot provides a minimal compatibility shim, not DSH's full settings UI`)
      }
      return React.createElement('div', { 'data-dsh-settings-shim': name, className: props?.className }, props?.children ?? null)
    }
    return new Proxy({}, {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === '__esModule') return undefined
        if (!cache.has(prop)) cache.set(prop, component(String(prop)))
        return cache.get(prop)
      },
    })
  }
  const buildInjectModule = (spec, ownerId) => {
    if (spec === '@deepseek-ai/dsh-client-locale') {
      const locale = getAppLocale()
      return { getLocale: () => locale, useLocale: () => locale, createLocale: () => locale, locale }
    }
    if (spec === '@deepseek-ai/dsh-client-ui-theme') {
      const themeService = sharedThemeBridge.service
      // DSH's ThemeRuntime.useTheme is SnapshotSelectorHook<ThemeSnapshot>: an
      // optional selector (and equality function) picks a part of the snapshot, e.g.
      // useTheme(s => s.active.colorScheme). getSnapshot stays the stable
      // service.getTheme, so a selector returning a fresh object cannot make React
      // loop; the last selection is kept until the snapshot actually changes.
      const useTheme = (selector, isEqual) => {
        const snapshot = React.useSyncExternalStore(themeService.subscribe, themeService.getTheme)
        const memo = React.useRef(null)
        if (typeof selector !== 'function') return snapshot
        const previous = memo.current
        if (previous && previous.snapshot === snapshot && previous.selector === selector) return previous.value
        const next = selector(snapshot)
        if (previous && typeof isEqual === 'function' && isEqual(previous.value, next)) {
          previous.snapshot = snapshot
          previous.selector = selector
          return previous.value
        }
        memo.current = { snapshot, selector, value: next }
        return next
      }
      return {
        useTheme,
        useThemeSnapshot: useTheme,
        getTheme: themeService.getTheme,
        setTheme: (id) => sharedThemeBridge.setThemeAs(ownerId, id),
        setFontSize: (role, px) => sharedThemeBridge.setFontSizeAs(ownerId, role, px),
        setFontFamily: (role, value) => sharedThemeBridge.setFontFamilyAs(ownerId, role, value),
        subscribe: themeService.subscribe,
        exportInspectTokens: themeService.exportInspectTokens,
        default: { useTheme },
      }
    }
    if (spec === '@deepseek-ai/dsh-client-ui-settings') return makeSettingsShim(ownerId)
    return null
  }
  const resolveInjectModules = (specs, ownerId, seeds) => {
    const modules = new Map()
    const declared = new Set()
    for (const spec of Array.isArray(specs) ? specs : []) {
      if (typeof spec !== 'string' || spec === '') continue
      const normalized = stripClientSuffix(spec)
      if (seeds.has(spec) || seeds.has(normalized)) continue
      const mod = buildInjectModule(normalized, ownerId) || buildInjectModule(spec, ownerId)
      if (mod) {
        modules.set(spec, mod)
        modules.set(normalized, mod)
      } else {
        // Remember every declared spec DS Bot does not itself provide; require()
        // will resolve it from a sibling factory first, and only if none exists
        // fail with a precise "declared but no provider" error.
        declared.add(spec)
        declared.add(normalized)
      }
    }
    return { modules, declared }
  }

  let detachGlobalLoader = null

  const clearPluginStyles = (ownerId) => {
    removeOwnedPluginStyles(ownerId)
    const generation = generations.get(ownerId)
    const prefix = `${ownerId}:`
    for (const key of Array.from(generation?.mountedMetaSheets ?? [])) {
      if (key.startsWith(prefix)) generation.mountedMetaSheets.delete(key)
    }
  }

  const clearFailedStyles = (ownerId, generation) => {
    if (generation.controller.signal.aborted || generation.mount) return
    removeOwnedPluginStyles(ownerId)
    generation.mountedMetaSheets.clear()
  }

  const mountMetaStylesheets = (ownerId, meta, requireFn, key = '', doc = typeof document !== 'undefined' ? document : null) => {
    if (!doc?.head || !meta) return
    let resolvedMeta = meta
    if (typeof meta === 'function') {
      try { resolvedMeta = meta() } catch { return }
    }
    const sheets = resolvedMeta?.stylesheets
    if (!sheets || typeof sheets !== 'object') return
    const { mountedMetaSheets } = generationFor(ownerId)
    const context = { asset: requireFn.asset }
    for (const [sheetId, sheet] of Object.entries(sheets)) {
      // The same sheetId can appear in an entry, a package-local chunk and a
      // sibling subpackage: scope the key to the materialized factory.
      const sheetKey = `${ownerId}:${key}:${sheetId}`
      if (mountedMetaSheets.has(sheetKey)) continue
      let cssText = ''
      try {
        cssText = typeof sheet?.text === 'function'
          ? sheet.text(context)
          : (typeof sheet?.text === 'string' ? sheet.text : (typeof sheet === 'string' ? sheet : ''))
      } catch {
        continue
      }
      if (!cssText) continue
      const style = doc.createElement('style')
      style.setAttribute('data-plugin', ownerId)
      style.setAttribute('data-dsh-sheet', sheetKey)
      style.textContent = cssText
      doc.head.append(style)
      mountedMetaSheets.add(sheetKey)
    }
  }

  const register = (registration, options = {}) => {
    if (!registration || typeof registration.id !== 'string' || typeof registration.factory !== 'function') {
      throw new TypeError('dsh-bridge: __ModuleLoader__.load requires { id, factory }')
    }
    const ownerId = stripClientSuffix(registration.id)
    if (registration.chunk !== undefined && !CLIENT_CHUNK_RE.test(registration.chunk)) {
      throw new Error(`dsh-bridge: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
    }
    // Bundled seed registrations arrive outside any tracked script load; never
    // attribute them to whichever load context happens to be in flight.
    const context = options.unattributed === true ? null : contextForRegistration()
    if (context === AMBIGUOUS_LOAD_CONTEXT) return
    if (context) {
      // A load whose owner was invalidated (or superseded) must not write
      // factories back into the shared map when its script finishes late.
      if (context.generation !== generationOf(context.ownerId)) return
      if (context.onlyModuleId !== undefined && ownerId !== context.onlyModuleId) return
    }
    if (DEFAULT_SEED_DESCRIPTORS.has(ownerId)) {
      if (registration.chunk === undefined) {
        if (seedEpoch > 0 && activeSeedEpochs.get(ownerId) !== seedEpoch) return
      } else if (invalidatedSeeds.has(ownerId) && activeSeedEpochs.get(ownerId) !== seedEpoch) {
        return
      }
    }
    const key = registration.chunk === undefined ? ownerId : `${ownerId}/${registration.chunk}`
    const deps = Array.isArray(registration.deps)
      ? registration.deps.filter(item => typeof item === 'string' && item !== '')
      : []
    factories.set(key, { factory: registration.factory, meta: registration.meta, deps })
    if (context && ownerId !== context.ownerId && registration.chunk === undefined) {
      // A bundle can register sibling subpackages besides its own module. Record
      // which bundle registered the sibling so require.async can reload it later.
      // A sibling's own package-local chunk is not its entry: recording it here
      // would overwrite the registrar's ownerId/bundleUrl with the chunk URL.
      rememberSibling(context.ownerId, ownerId)
      siblingRegistrars.set(ownerId, { ownerId: context.ownerId, bundleUrl: context.url, generation: context.generation })
    }
  }

  const installGlobalLoader = () => {
    if (detachGlobalLoader !== null) return
    const shared = ensureSharedModuleLoader(targetGlobal)
    detachGlobalLoader = shared.add(register)
  }

  const resolveBundledSeed = async (pkgId, customLoader, defaultImport, seeds, seedsEpoch, fallback) => {
    while (inFlightSeedLoads.has(pkgId)) {
      await inFlightSeedLoads.get(pkgId).catch(() => {})
      if (seedsEpoch !== seedEpoch) return fallback
    }
    if (seedsEpoch !== seedEpoch) return fallback
    const materializeIfRegistered = () => {
      if (seedsEpoch !== seedEpoch) return null
      if (!loadCache.has(pkgId) && !factories.has(pkgId)) return null
      try {
        const ns = extractModuleNamespace(materialize(pkgId, pkgId, seeds, null, false, pkgId, seedsEpoch))
        if (!ns) loadCache.delete(pkgId)
        return ns
      } catch {
        return null
      }
    }

    if (!invalidatedSeeds.has(pkgId)) {
      const preRegistered = materializeIfRegistered()
      if (preRegistered) return preRegistered
    }

    let finishSeedLoad = null
    const seedLoadGate = new Promise((resolve) => { finishSeedLoad = resolve })
    inFlightSeedLoads.set(pkgId, seedLoadGate)
    activeSeedEpochs.set(pkgId, seedsEpoch)
    let mod = null
    try {
      try {
        if (typeof customLoader === 'function') {
          mod = await customLoader({
            targetGlobal,
            register: (reg, options) => { if (seedsEpoch === seedEpoch) register(reg, options) },
          })
          if (seedsEpoch !== seedEpoch) return fallback
        } else {
          const loaded = await loadDefaultBundledModule(pkgId, defaultImport, targetGlobal)
          if (seedsEpoch !== seedEpoch) return fallback
          mod = loaded.mod
          for (const reg of loaded.registrations) {
            const ownerId = stripClientSuffix(reg.id)
            const key = reg.chunk === undefined ? ownerId : `${ownerId}/${reg.chunk}`
            if (!factories.has(key)) register(reg, { unattributed: true })
          }
        }
      } catch {
        // Fall through: __ModuleLoader__.load may still have registered before throwing,
        // otherwise we fall back cleanly (e.g. OwnPrimitives in Node/SSR).
      }

      if (seedsEpoch !== seedEpoch) return fallback

      // DSH 0.2.2-rc.5: direct ESM named exports.
      const direct = extractModuleNamespace(mod)
      if (direct) return direct

      // DSH 0.3.0-rc.2: `/client` side-effect script registering via `__ModuleLoader__.load`.
      const materialized = materializeIfRegistered()
      if (materialized) return materialized

      return fallback
    } finally {
      if (activeSeedEpochs.get(pkgId) === seedsEpoch) activeSeedEpochs.delete(pkgId)
      if (inFlightSeedLoads.get(pkgId) === seedLoadGate) inFlightSeedLoads.delete(pkgId)
      finishSeedLoad?.()
    }
  }

  let seedsPromise = null
  let latestSeeds = null
  let latestSeedsEpoch = -1
  const resolveSeeds = (seeds, seedsEpoch) => (
    latestSeeds !== null && latestSeedsEpoch >= seedsEpoch
      ? { seeds: latestSeeds, epoch: latestSeedsEpoch }
      : { seeds, epoch: seedsEpoch }
  )
  const getSeeds = () => {
    if (seedsPromise) return seedsPromise
    const epoch = ++seedEpoch
    const pending = (async () => {
      installGlobalLoader()
      const baseSeeds = new Map([
        ['react', React],
        ['react/jsx-runtime', ReactJsxRuntime],
        ['react-dom', ReactDom],
        ['react-dom/client', ReactDomClient],
        ['@deepseek-ai/cordis', Cordis],
        ['@deepseek-ai/dsh-client-store', DshClientStore],
      ])
      if (seedOverrides && typeof seedOverrides === 'object') {
        for (const [key, value] of Object.entries(seedOverrides)) {
          if (value !== undefined) baseSeeds.set(key, value)
        }
      }
      let slotsFromFallback = false
      if (!baseSeeds.has('@deepseek-ai/dsh-client-ui-slots')) {
        const slots = await resolveBundledSeed(
          '@deepseek-ai/dsh-client-ui-slots',
          seedLoaders?.['@deepseek-ai/dsh-client-ui-slots'],
          () => import('./dsh-client-slots-entry.js'),
          baseSeeds,
          epoch,
          null,
        )
        if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
        invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
        if (slots) {
          baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', slots)
        } else {
          slotsFromFallback = true
          baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', {})
        }
      } else {
        invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
      }
      if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
      if (!baseSeeds.has('@deepseek-ai/dsh-client-ui-primitives')) {
        const primitives = await resolveBundledSeed(
          '@deepseek-ai/dsh-client-ui-primitives',
          seedLoaders?.['@deepseek-ai/dsh-client-ui-primitives'],
          () => import('./dsh-client-primitives-entry.js'),
          baseSeeds,
          epoch,
          OwnPrimitives,
        )
        if (epoch !== seedEpoch) return { seeds: baseSeeds, epoch }
        invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-primitives')
        baseSeeds.set('@deepseek-ai/dsh-client-ui-primitives', primitives)
      }
      if (epoch === seedEpoch) {
        invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-slots')
        invalidatedSeeds.delete('@deepseek-ai/dsh-client-ui-primitives')
        latestSeeds = baseSeeds
        latestSeedsEpoch = epoch
      }
      if (slotsFromFallback && seedsPromise === pending) {
        // Do not pin an empty slots fallback across subsequent loads after global setup changes.
        seedsPromise = null
      }
      return { seeds: baseSeeds, epoch }
    })().catch((error) => {
      if (seedsPromise === pending) seedsPromise = null
      throw error
    })
    if (epoch === seedEpoch) {
      seedsPromise = pending
    }
    return pending
  }

  const loadScriptOnce = (url, scope = null) => {
    const pendingKey = pendingScriptKey(url, scope ? scope.onlyModuleId : undefined)
    let pending = pendingScripts.get(pendingKey)
    if (!pending) {
      const context = scope
        ? { ownerId: scope.ownerId, generation: generationOf(scope.ownerId), url, onlyModuleId: scope.onlyModuleId }
        : null
      const signal = scope?.signal
      if (context) loadContexts.add(context)
      pending = Promise.resolve().then(() => {
        if (signal?.aborted) return undefined
        if (!context) return scriptLoader(url)
        currentLoadContext = context
        try {
          if (loadContextStore) return loadContextStore.run(context, () => scriptLoader(url, context, signal))
          return scriptLoader(url, context, signal)
        } finally {
          if (currentLoadContext === context) currentLoadContext = null
        }
      }).finally(() => {
        if (context) loadContexts.delete(context)
        if (pendingScripts.get(pendingKey) === pending) pendingScripts.delete(pendingKey)
      })
      pendingScripts.set(pendingKey, pending)
    }
    return pending
  }

  const materialize = (key, ownerId, seeds, inject = null, sibling = false, moduleId = ownerId, seedsEpoch = seedEpoch) => {
    const ownerGeneration = generationOf(ownerId)
    const generation = generationFor(ownerId)
    const { signal } = generation.controller
    const cache = sibling ? siblingCacheFor(ownerId) : loadCache
    const cached = cache.get(key)
    if (cached !== undefined) {
      const savedMeta = materializedMeta.get(key)
      if (savedMeta) mountMetaStylesheets(ownerId, savedMeta.meta, savedMeta.requireFn, key)
      return cached
    }
    const registered = factories.get(key)
    if (!registered) {
      throw new Error(`dsh-bridge: no registered factory for "${key}"`)
    }
    if (materializing.has(key)) {
      throw new Error(`dsh-bridge: require cycle through "${key}"`)
    }
    materializing.add(key)
    const before = untaggedStyles()
    try {
      const requireFn = (spec) => {
        signal.throwIfAborted()
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          if (!CLIENT_CHUNK_RE.test(fileName)) {
            throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(spec)}`)
          }
          const chunkKey = `${moduleId}/${fileName}`
          const chunkHit = cache.get(chunkKey)
          if (chunkHit !== undefined) return chunkHit
          const chunkActive = resolveSeeds(seeds, seedsEpoch)
          if (factories.has(chunkKey)) return materialize(chunkKey, ownerId, chunkActive.seeds, inject, sibling, moduleId, chunkActive.epoch)
          throw new Error(`dsh-bridge: chunk "${chunkKey}" is not registered`)
        }
        const normalized = stripClientSuffix(spec)
        const active = resolveSeeds(seeds, seedsEpoch)
        if (invalidatedSeeds.has(normalized)) {
          throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
        }
        if (active.seeds.has(spec)) return active.seeds.get(spec)
        if (active.seeds.has(normalized)) return active.seeds.get(normalized)
        if (inject?.modules?.has(spec)) return inject.modules.get(spec)
        if (inject?.modules?.has(normalized)) return inject.modules.get(normalized)
        const hit = loadCache.get(normalized)
        if (hit !== undefined) return hit
        const siblingHit = siblingCaches.get(ownerId)?.get(normalized)
        if (siblingHit !== undefined) return siblingHit
        if (factories.has(normalized)) {
          // A sibling chunk/subpackage that registered itself via
          // __ModuleLoader__.load is materialized here, attributed to the main
          // plugin so its styles and assets stay scoped to it. It has no
          // package.json of its own and relies on the main plugin's
          // dsh.client.inject declaration, so it shares the owner's resolved
          // inject map (siblingCaches are per owner).
          rememberSibling(ownerId, normalized)
          return materialize(normalized, ownerId, active.seeds, inject, true, normalized, active.epoch)
        }
        if (inject?.declared?.has(spec) || inject?.declared?.has(normalized)) {
          throw new Error(`dsh-bridge: plugin "${ownerId}" declared inject "${spec}" but DS Bot has no provider for it`)
        }
        throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
      }
      requireFn.asset = (ref) => resolvePluginAssetUrl(descriptors.get(moduleId) ?? descriptors.get(ownerId), ref)
      const ensureChunkWithDeps = async (chunkFile, extraDeps = [], seen = new Set()) => {
        signal.throwIfAborted()
        if (!CLIENT_CHUNK_RE.test(chunkFile)) {
          throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(`./${chunkFile}`)}`)
        }
        const chunkKey = `${moduleId}/${chunkFile}`
        if (seen.has(chunkKey)) return chunkKey
        seen.add(chunkKey)
        const desc = descriptors.get(moduleId) ?? descriptors.get(ownerId)
        if (!factories.has(chunkKey) && !cache.has(chunkKey)) {
          const chunkUrl = resolveChunkUrl(desc, chunkFile)
          await loadScriptOnce(chunkUrl, { ownerId, signal })
          signal.throwIfAborted()
          if (!factories.has(chunkKey)) {
            throw new Error(`dsh-bridge: chunk ${chunkUrl} loaded without registering "${chunkKey}"`)
          }
        }
        const depSpecs = [
          ...(Array.isArray(extraDeps) ? extraDeps : []),
          ...(factories.get(chunkKey)?.deps ?? []),
        ]
        const localDeps = []
        for (const dep of depSpecs) {
          if (typeof dep !== 'string' || !dep.startsWith('./')) continue
          const depFile = dep.slice(2)
          if (!CLIENT_CHUNK_RE.test(depFile)) {
            throw new Error(`dsh-bridge: invalid chunk dependency ${JSON.stringify(dep)}`)
          }
          localDeps.push(depFile)
        }
        if (localDeps.length > 0) {
          await Promise.all(localDeps.map(depFile => ensureChunkWithDeps(depFile, [], seen)))
        }
        return chunkKey
      }
      requireFn.async = async (spec, options) => {
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          const extraDeps = Array.isArray(options)
            ? options
            : (Array.isArray(options?.deps) ? options.deps : [])
          const chunkKey = await ensureChunkWithDeps(fileName, extraDeps)
          signal.throwIfAborted()
          if (cache.has(chunkKey)) return cache.get(chunkKey)
          const active = resolveSeeds(seeds, seedsEpoch)
          return materialize(chunkKey, ownerId, active.seeds, inject, sibling, moduleId, active.epoch)
        }
        try {
          return requireFn(spec)
        } catch (error) {
          // require.async is DSH's dynamic import. Another owner's invalidate may have
          // evicted a shared sibling factory; re-run the bundle that registered it so
          // its __ModuleLoader__.load calls re-register the sibling, then retry once.
          // A stale require closure (this owner itself was invalidated) must not retry.
          const normalized = typeof spec === 'string' ? stripClientSuffix(spec) : ''
          const alive = () => !signal.aborted && generationOf(ownerId) === ownerGeneration
          if (normalized && alive() && !factories.has(normalized)) {
            const registrar = siblingRegistrars.get(normalized)
            if (registrar && registrar.bundleUrl && registrar.ownerId !== ownerId) {
              // The sibling belongs to another owner's bundle: replay that bundle
              // only. Reloading our own bundle first would re-run its top-level
              // side effects for nothing.
              const currentUrl = bundleUrls.get(registrar.ownerId) || inFlightBundleUrlFor(registrar.ownerId, normalized)
              if (currentUrl) await loadScriptOnce(currentUrl, { ownerId: registrar.ownerId })
              else await loadScriptOnce(registrar.bundleUrl, { ownerId: registrar.ownerId, onlyModuleId: normalized })
            } else {
              // No registrar, or the sibling belongs to this owner: replay our bundle.
              const bundleUrl = bundleUrls.get(ownerId)
              if (bundleUrl) await loadScriptOnce(bundleUrl, { ownerId })
            }
            // An invalidation while we awaited must not let the replay continue
            // (nor run the stale require closure).
            if (alive() && factories.has(normalized)) return requireFn(spec)
          }
          throw error
        }
      }
      const exportsObj = registered.factory(requireFn)
      signal.throwIfAborted()
      mountMetaStylesheets(ownerId, registered.meta, requireFn, key)
      claimStyles(ownerId, before)
      cache.set(key, exportsObj)
      if (registered.meta !== undefined) materializedMeta.set(key, { meta: registered.meta, requireFn })
      return exportsObj
    } catch (error) {
      // Drop the styles this factory appended before tagging them: a failed
      // factory (or a failed lazy chunk) must not leave its own partial CSS
      // behind, and must not disturb the entry's already active styles.
      for (const el of addedStyles(before)) el.remove()
      clearFailedStyles(ownerId, generation)
      throw error
    } finally {
      materializing.delete(key)
    }
  }

  const invalidate = (packageName) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized) return
    // Bump this owner's generation so in-flight script loads started before the
    // invalidation cannot write factories back into the shared map afterwards.
    ownerGenerations.set(normalized, generationOf(normalized) + 1)
    bundleUrls.delete(normalized)
    const generation = generations.get(normalized)
    if (generation) {
      generations.delete(normalized)
      // A disposed mount's styles stay reachable: the runtime can re-run the same
      // apply function when a dependency returns, and must restore them then.
      generation.suspendedStyles = removeOwnedPluginStyles(normalized)
      generation.controller.abort()
    }
    for (const context of Array.from(loadContexts)) {
      if (context.ownerId === normalized) pendingScripts.delete(pendingScriptKey(context.url, context.onlyModuleId))
    }
    for (const key of Array.from(factories.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) factories.delete(key)
    }
    for (const key of Array.from(loadCache.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) loadCache.delete(key)
    }
    const siblings = ownerSiblings.get(normalized)
    if (siblings) {
      for (const id of siblings) {
        // Sibling factories registered through __ModuleLoader__.load live in the
        // shared factories map. If another owner also referenced this sibling, keep
        // the factory (and its client.* chunks) alive until that owner is invalidated.
        if (siblingReferencedByAnotherOwner(normalized, id)) continue
        factories.delete(id)
        for (const key of Array.from(factories.keys())) {
          if (key.startsWith(`${id}/client.`)) factories.delete(key)
        }
        for (const key of Array.from(materializedMeta.keys())) {
          if (key === id || key.startsWith(`${id}/client.`)) materializedMeta.delete(key)
        }
      }
      ownerSiblings.delete(normalized)
    }
    siblingCaches.delete(normalized)
    for (const key of Array.from(materializedMeta.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) materializedMeta.delete(key)
    }
    if (DEFAULT_SEED_DESCRIPTORS.has(normalized)) {
      seedEpoch += 1
      seedsPromise = null
      invalidatedSeeds.add(normalized)
      activeSeedEpochs.delete(normalized)
      if (latestSeeds) {
        latestSeeds.delete(normalized)
        latestSeedsEpoch = seedEpoch
      }
      if (normalized === '@deepseek-ai/dsh-client-ui-slots') {
        invalidate('@deepseek-ai/dsh-client-ui-primitives')
      }
    }
    clearPluginStyles(normalized)
    sharedThemeBridge.releaseOwner(normalized)
  }

  // invalidate() must keep siblingRegistrars so a hot reload can replay the bundle
  // that registered a sibling. A manifest removal ends the owner for good: drop
  // its sibling attribution so require.async never re-requests the removed bundle.
  const forgetOwner = (packageName) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized) return
    for (const [moduleId, registrar] of Array.from(siblingRegistrars.entries())) {
      if (registrar.ownerId === normalized) siblingRegistrars.delete(moduleId)
    }
    ownerSiblings.delete(normalized)
    siblingCaches.delete(normalized)
  }

  const createDshContext = (ctx, runtime, ownerId) => {
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
    // Per-plugin facade over the shared ThemeRuntime; entries it registers or
    // overrides are tagged with ownerId and cleared on unload.
    const themeScope = sharedThemeBridge.scope(ownerId)
    ctx.effect(() => () => sharedThemeBridge.releaseOwner(ownerId))

    const botCall = createDshBotCall(fetchImpl)

    // Map the DSH agent/subagent services onto DS Bot's host `api/bot`
    // "session-subagents" endpoint. DS Bot has no full DSH AgentService, so
    // unknown methods fail loudly instead of degrading silently.
    const callSessionSubagents = async (payload) => {
      // Pass the host error through unchanged: bot/refused carries the real
      // reason in its message plus phase/details/cause, and re-wrapping it would
      // drop delivery facts and force a Classic-only explanation onto other causes.
      return botCall.call('session-subagents', payload || {})
    }
    const capabilityProxy = (label, impl) => new Proxy(impl, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') return target[prop]
        if (prop in target) return target[prop]
        return (..._args) => Promise.reject(new Error(`dsh-bridge: "${label}.${String(prop)}" is not provided by DS Bot's bridge; DS Bot maps ${label} onto the host "session-subagents" RPC (list() returns { sessionId, descendants })`))
      },
    })
    const subagentsService = capabilityProxy('subagents', {
      available: true,
      source: 'session-subagents',
      list: (payload) => callSessionSubagents(payload),
    })
    const agentsService = capabilityProxy('agents', {
      available: true,
      source: 'session-subagents',
      list: (payload) => callSessionSubagents(payload),
      get: async (id, payload) => {
        const value = await callSessionSubagents(payload)
        const rows = Array.isArray(value?.descendants) ? value.descendants : []
        return rows.find((row) => row && row.id === id)
      },
    })

    const locale = getAppLocale()
    const uiResponsive = {
      isMobile: () => (
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? Boolean(window.matchMedia('(pointer: coarse) and (max-width: 767px)').matches)
          : false
      ),
      matchMedia: (query) => (
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia(query)
          : {
              matches: false,
              media: String(query ?? ''),
              onchange: null,
              addEventListener: () => {},
              removeEventListener: () => {},
              addListener: () => {},
              removeListener: () => {},
              dispatchEvent: () => false,
            }
      ),
    }
    const resources = { resolve: () => undefined, read: () => undefined }
    const eventBus = new Map()
    const localServices = new Map([
      ['slots', ctx.slots],
      ['locale', locale],
      ['connection', connection],
      ['remote', remote],
      ['theme', themeScope],
      ['agents', agentsService],
      ['subagents', subagentsService],
      ['uiResponsive', uiResponsive],
      ['resources', resources],
    ])

    const fallbackLayout = {
      activePanel: createStaticObservable(null),
      selectPanel: () => {},
      closePanel: () => {},
      toggleSidebar: () => {},
    }

    const resolveLayout = () => runtime?.get?.('layout') ?? ctx.get?.('layout') ?? fallbackLayout

    const resolveService = (name) => {
      if (name === 'layout') return resolveLayout()
      if (localServices.has(name)) return localServices.get(name)
      if (typeof name === 'string' && (name.startsWith('remote.') || name.startsWith('remote:'))) {
        const ns = name.slice('remote.'.length)
        if (ns === '' || ns === '__proto__' || Object.hasOwn(Object.prototype, ns)) return undefined
        return remote[ns]
      }
      if (typeof name === 'string' && (name.startsWith('uiSession.') || name.startsWith('uiSession:'))) {
        const prop = name.slice('uiSession.'.length)
        if (prop === '' || prop === '__proto__' || Object.hasOwn(Object.prototype, prop)) return undefined
        const altName = name.includes(':') ? `uiSession.${prop}` : `uiSession:${prop}`
        const direct = ctx.get?.(name) ?? runtime?.get?.(name) ?? ctx.get?.(altName) ?? runtime?.get?.(altName)
        if (direct !== undefined) return direct
        const sessionService = resolveService('uiSession')
        if (sessionService && typeof sessionService === 'object' && Object.hasOwn(sessionService, prop)) {
          return sessionService[prop]
        }
        return undefined
      }
      return ctx.get?.(name) ?? runtime?.get?.(name)
    }

    const logger = {
      info: (...args) => console.info(`[dsh-plugin:${ownerId}]`, ...args),
      warn: (...args) => console.warn(`[dsh-plugin:${ownerId}]`, ...args),
      error: (...args) => console.error(`[dsh-plugin:${ownerId}]`, ...args),
      debug: (...args) => console.debug(`[dsh-plugin:${ownerId}]`, ...args),
    }

    const runIsolated = (label, fn, ...args) => {
      try {
        return fn(...args)
      } catch (error) {
        console.error(`ds-bot: third-party plugin "${ownerId}" (${label}) failed`, error)
        noteClientError?.(`dsh-plugin:${ownerId}:${label}`, error)
        return undefined
      }
    }

    const dshCtx = {
      id: ctx.id,
      slots: ctx.slots,
      locale,
      connection,
      remote,
      theme: themeScope,
      agents: agentsService,
      subagents: subagentsService,
      uiResponsive,
      resources,
      get layout() { return resolveLayout() },
      get uiSession() { return resolveService('uiSession') },
      get 'uiSession.adapter'() { return resolveService('uiSession.adapter') },
      get 'uiSession:adapter'() { return resolveService('uiSession:adapter') },
      get 'uiSession.sessionStatus'() { return resolveService('uiSession.sessionStatus') },
      get 'uiSession:sessionStatus'() { return resolveService('uiSession:sessionStatus') },
      get 'uiSession.pendingInteractions'() { return resolveService('uiSession.pendingInteractions') },
      get 'uiSession:pendingInteractions'() { return resolveService('uiSession:pendingInteractions') },
      get sessions() { return resolveService('sessions') },
      get workspaces() { return resolveService('workspaces') },
      logger,
      get: resolveService,
      has: (name) => resolveService(name) !== undefined,
      provide: (name, value) => {
        localServices.set(name, value)
        const disposeRuntime = ctx.provide?.(name, value)
        return ctx.effect(() => () => {
          if (localServices.get(name) === value) localServices.delete(name)
          disposeRuntime?.()
        })
      },
      reflect: {
        provide: (name, value) => dshCtx.provide(name, value),
      },
      effect: (fn, _label) => {
        if (typeof fn !== 'function') return () => {}
        return ctx.effect(() => {
          const cleanup = fn()
          return typeof cleanup === 'function' ? cleanup : undefined
        })
      },
      inject: (deps, callback) => {
        const fn = typeof deps === 'function' ? deps : callback
        if (typeof fn !== 'function' || requiresConfigForms(deps)) return { dispose: () => {} }
        let disposed = false
        let cleanup = null
        const result = runIsolated('inject', fn, dshCtx)
        if (typeof result === 'function') cleanup = result
        else if (result && typeof result.dispose === 'function') cleanup = () => result.dispose()
        const dispose = () => {
          if (disposed) return
          disposed = true
          try { cleanup?.() } catch { /* ignore */ }
        }
        ctx.effect(() => dispose)
        return { dispose }
      },
      plugin: (subPlugin, subConfig) => {
        const plugin = resolveClientPlugin(subPlugin)
        if (!plugin || plugin.needsForms) return { dispose: () => {} }
        const result = runIsolated('plugin', plugin.apply, dshCtx, subConfig)
        const dispose = typeof result === 'function' ? result : (typeof result?.dispose === 'function' ? () => result.dispose() : () => {})
        ctx.effect(() => dispose)
        return { dispose }
      },
      on: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let set = eventBus.get(event)
        if (!set) {
          set = new Set()
          eventBus.set(event, set)
        }
        set.add(listener)
        return ctx.effect(() => () => { set.delete(listener) })
      },
      once: (event, listener) => {
        if (typeof listener !== 'function') return () => {}
        let off = () => {}
        off = dshCtx.on(event, (...args) => {
          off()
          return listener(...args)
        })
        return off
      },
      emit: (event, ...args) => {
        const set = eventBus.get(event)
        if (!set) return
        for (const listener of Array.from(set)) {
          runIsolated(`event:${String(event)}`, listener, ...args)
        }
      },
    }

    ctx.effect(() => sharedThemeBridge.service.subscribe((snapshot) => dshCtx.emit('theme/change', snapshot)))

    return dshCtx
  }

  const loadDshClientPlugin = async (descriptor, { url, runtime } = {}) => {
    ensureDshTokenStyles()
    installGlobalLoader()
    const ownerId = stripClientSuffix(descriptor?.packageName || descriptor?.id || '')
    if (!ownerId) throw new Error('dsh-bridge: plugin descriptor is missing packageName')
    descriptors.set(ownerId, descriptor)
    const bundleUrl = url || descriptor?.url || ''
    if (bundleUrl) bundleUrls.set(ownerId, bundleUrl)
    const generation = generationFor(ownerId)
    const { signal } = generation.controller
    const loadGeneration = generationOf(ownerId)
    const assertCurrentGeneration = () => {
      if (generationOf(ownerId) !== loadGeneration) {
        throw new Error(`dsh-bridge: plugin "${ownerId}" was invalidated while loading`)
      }
    }

    const ensureFreshSeeds = async (current) => {
      let state = current
      while (!state || state.epoch !== seedEpoch) {
        state = await getSeeds()
        if (signal.aborted) return null
      }
      return state
    }

    let seedState = await ensureFreshSeeds(null)
    if (!seedState) throw new Error(`dsh-bridge: plugin "${ownerId}" was invalidated while loading`)
    if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
      const targetUrl = url || descriptor.url
      if (!targetUrl) throw new Error(`dsh-bridge: plugin "${ownerId}" has no bundle URL`)
      await loadScriptOnce(targetUrl, { ownerId, onlyModuleId: undefined, signal })
      // An aborted load still rejects: its caller must not install a plugin from
      // a generation that has been retired.
      assertCurrentGeneration()
      if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
        throw new Error(`dsh-bridge: bundle ${targetUrl} loaded without registering "${ownerId}" via __ModuleLoader__.load`)
      }
    }
    seedState = await ensureFreshSeeds(seedState)
    if (!seedState) throw new Error(`dsh-bridge: plugin "${ownerId}" was invalidated while loading`)
    assertCurrentGeneration()
    const inject = resolveInjectModules(descriptor?.dshInject, ownerId, seedState.seeds)

    let plugin
    try {
      const mod = materialize(ownerId, ownerId, seedState.seeds, inject, false, ownerId, seedState.epoch)
      plugin = resolveClientPlugin(mod)
      if (!plugin || plugin.needsForms) {
        // The factory may have installed styles, but other clients can still require its exports.
        clearFailedStyles(ownerId, generation)
        if (!plugin) throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
        throw new Error(`DSH client plugin "${ownerId}" requires configForms, which is unavailable in DS Bot Desktop`)
      }
    } catch (error) {
      // No context exists yet to run the ctx.effect cleanup: drop any theme state
      // the factory registered before it failed.
      sharedThemeBridge.releaseOwner(ownerId)
      throw error
    }

    const applyFn = plugin.apply
    return (ctx) => {
      if (signal.aborted) return
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => {
        const mount = Symbol(ownerId)
        generation.mount = mount
        // The runtime reuses this apply function when a dependency comes back.
        // Restore the actual factory and chunk styles without rerunning plugin code.
        for (const el of generation.suspendedStyles) document.head.append(el)
        generation.suspendedStyles = []
        return () => {
          if (signal.aborted || generation.mount !== mount) return
          generation.mount = null
          generation.suspendedStyles = removeOwnedPluginStyles(ownerId)
        }
      })
      return applyFn(dshCtx, {})
    }
  }

  // An updated manifest URL for an owner that stays mounted (a hot reload): record
  // it before the async reload starts so a sibling require.async replay uses the
  // new bundle instead of the retired URL its registrars still point at. The
  // registrars are refreshed too: a later invalidate() drops bundleUrls but keeps
  // them, and that fallback must still name the new URL, never the retired one.
  const setBundleUrl = (packageName, url) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized || !url) return
    bundleUrls.set(normalized, url)
    for (const registrar of siblingRegistrars.values()) {
      if (registrar.ownerId === normalized) registrar.bundleUrl = url
    }
  }
  return {
    loadDshClientPlugin,
    invalidate,
    forgetOwner,
    setBundleUrl,
    // Same names as the module namespace's owner-scoped functions, so callers
    // (ui-plugin-loader) depend on one API whether they hold this instance or
    // the imported module.
    invalidateDshClientPlugin: invalidate,
    forgetDshClientPlugin: forgetOwner,
    setDshClientBundleUrl: setBundleUrl,
    installGlobalLoader,
    themeBridge: sharedThemeBridge,
    dispose() {
      if (detachGlobalLoader !== null) {
        detachGlobalLoader()
        detachGlobalLoader = null
      }
      sharedThemeBridge.dispose()
    },
  }
}

// Desktop has no owner-scoped form service. Only Cordis service declarations
// require it; dsh.client.inject lists package dependencies, even for optional users.
function requiresConfigForms(deps) {
  if (deps == null || typeof deps !== 'object') return false
  // Cordis also accepts `{ required, optional }` declarations: only a required
  // configForms blocks the plugin; an optional one is simply absent in Desktop.
  // This is a lenient reading of the Auto-Review contract: pinned @deepseek-ai/cordis
  // 4.3.0 Inject.resolve does not normalize optional, so `{ configForms: false }` and
  // `{ configForms: { required: false } }` would still be required keys there.
  if (Array.isArray(deps.required) || Array.isArray(deps.optional)) {
    return Array.isArray(deps.required) && deps.required.includes('configForms')
  }
  const resolved = Cordis.Inject.resolve(deps)
  if (!Object.hasOwn(resolved, 'configForms')) return false
  // `{ configForms: false }` and `{ configForms: { required: false } }` declare the
  // service optional as well (the map value is the intercept config or null).
  return resolved.configForms !== false && resolved.configForms?.required !== false
}

function resolveClientPlugin(mod) {
  const plugin = typeof mod === 'function' || typeof mod?.apply === 'function' ? mod : mod?.default
  const apply = typeof plugin === 'function' ? plugin : plugin?.apply
  if (typeof apply !== 'function') return null
  return {
    apply,
    needsForms: requiresConfigForms(mod.inject) || (plugin !== mod && requiresConfigForms(plugin.inject)),
  }
}

let defaultBridge = null
export function getDefaultDshClientBridge() {
  defaultBridge ??= createDshClientLoader()
  return defaultBridge
}

export function loadDshClientPlugin(descriptor, options) {
  return getDefaultDshClientBridge().loadDshClientPlugin(descriptor, options)
}

export function invalidateDshClientPlugin(packageName) {
  defaultBridge?.invalidate(packageName)
}

export function forgetDshClientPlugin(packageName) {
  defaultBridge?.forgetOwner(packageName)
}

export function setDshClientBundleUrl(packageName, url) {
  defaultBridge?.setBundleUrl(packageName, url)
}
