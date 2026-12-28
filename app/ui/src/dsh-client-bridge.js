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
import { getAppLocale } from './locale.js'
import * as OwnPrimitives from './primitives.js'
import { INKS } from '../../../ds-bot/src/shared/inks.js'
import { BUILT_IN_THEMES, DANGER_DARK, derivePaletteTokens, rgba } from '../../../ds-bot/src/client/themes.js'

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/

// Official theme font ranges and defaults from @deepseek-ai/dsh-client-ui-theme theme-settings.ts.
// Declared before DSH_TOKEN_BRIDGE_CSS so the stylesheet defaults and runtime snapshot share one source.
const THEME_FONT_SPECS = Object.freeze({
  text: Object.freeze({ min: 10, max: 22, default: 14, sizeVars: Object.freeze(['--dsw-font-markdown-base']), familyVar: '--dsw-font-family' }),
  code: Object.freeze({ min: 10, max: 16, default: 11, sizeVars: Object.freeze(['--dsw-font-markdown-code', '--dsw-font-markdown-code-block']), familyVar: '--dsw-font-markdown-code-font-family' }),
  terminal: Object.freeze({ min: 10, max: 20, default: 13, sizeVars: Object.freeze(['--dsw-font-terminal-size']), familyVar: '--dsw-font-terminal-family' }),
})

const DSH_TOKEN_BRIDGE_CSS = `
html body {
  --dsw-font-family: var(--bt-font, system-ui, -apple-system, sans-serif);
  --dsw-font-markdown-code-font-family: var(--bt-mono, ui-monospace, SFMono-Regular, monospace);
  --dsw-font-xs-13: 13px;
  --dsw-font-markdown-base: ${THEME_FONT_SPECS.text.default}px;
  --dsw-font-markdown-base-strong: 600;
  --dsw-font-markdown-code: ${THEME_FONT_SPECS.code.default}px;
  --dsw-font-markdown-code-block: ${THEME_FONT_SPECS.code.default}px;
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
html body .dsb-dsh-plugin-surface {
  --dsw-font-terminal-size: ${THEME_FONT_SPECS.terminal.default}px;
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

function claimStyles(ownerId, before, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return
  for (const el of untaggedStyles(doc)) {
    if (!before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens') && !el.hasAttribute('data-dsb-dsh-theme-overrides')) {
      el.setAttribute('data-plugin', ownerId)
    }
  }
}

export function removeOwnedPluginStyles(ownerId, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !ownerId) return
  for (const el of doc.querySelectorAll('style[data-plugin]')) {
    if (el.getAttribute('data-plugin') === ownerId) el.remove()
  }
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

// Strictly restrict writable theme tokens to the public --dsw-* namespace so plugins
// can never overwrite or remove host inline variables (--bt-*, --dsb-*, etc.).
const DSW_TOKEN_NAME = /^--dsw-[A-Za-z0-9_-]+$/
const THEME_COLOR_SCHEMES = ['light', 'dark']
const EMPTY_TOKENS = Object.freeze({})

// Official built-in inspectable color tokens from @deepseek-ai/dsh-client-ui-theme.
const BUILTIN_INSPECT_TOKENS = Object.freeze([
  Object.freeze({ name: '--dsw-alias-bg-base', description: 'Application base background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-base' }),
  Object.freeze({ name: '--dsw-alias-bg-layer-1', description: 'Primary raised surface background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-layer-1' }),
  Object.freeze({ name: '--dsw-alias-bg-layer-2', description: 'Secondary nested surface background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-layer-2' }),
  Object.freeze({ name: '--dsw-alias-bg-overlay', description: 'Overlay and popover background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-bg-overlay' }),
  Object.freeze({ name: '--dsw-alias-border-l1', description: 'Primary subtle border.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-border-l1' }),
  Object.freeze({ name: '--dsw-alias-border-l2', description: 'Secondary stronger border.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-border-l2' }),
  Object.freeze({ name: '--dsw-alias-brand-primary', description: 'Primary brand accent.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-brand-primary' }),
  Object.freeze({ name: '--dsw-alias-label-primary', description: 'Primary text color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-label-primary' }),
  Object.freeze({ name: '--dsw-alias-label-secondary', description: 'Secondary text color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-label-secondary' }),
  Object.freeze({ name: '--dsw-alias-state-error-primary', description: 'Primary error state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-error-primary' }),
  Object.freeze({ name: '--dsw-alias-state-idle-primary', description: 'Primary inactive state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-idle-primary' }),
  Object.freeze({ name: '--dsw-alias-state-success-primary', description: 'Primary success state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-success-primary' }),
  Object.freeze({ name: '--dsw-alias-state-warn-primary', description: 'Primary warning state color.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-alias-state-warn-primary' }),
  Object.freeze({ name: '--dsw-specific-sidebar-fill', description: 'Sidebar column and title-row background.', valueType: 'CSS color', requiresLightAndDark: true, cssVariable: '--dsw-specific-sidebar-fill' }),
])
const EXTRA_INSPECT_TOKENS = Object.freeze([
  '--dsw-alias-button-floating-fill',
  '--dsw-alias-button-floating-hover',
  '--dsw-elevation-stroke',
])

// The alias tokens the bridge stylesheet defines: the default catalogue a fresh bridge
// can report before any plugin registers or overrides anything.
const BRIDGE_TOKEN_NAMES = Object.freeze([...new Set([
  ...[...DSH_TOKEN_BRIDGE_CSS.matchAll(/(--dsw-[A-Za-z0-9_-]+)\s*:/g)].map(match => match[1]),
  ...EXTRA_INSPECT_TOKENS,
])].sort())

function inferBridgeTokenValueType(name) {
  if (/^--dsw-radius-/.test(name) || name === '--dsw-focus-ring-width') return 'CSS length'
  if (name === '--dsw-font-family' || /^--dsw-font-.*-family$/.test(name)) return 'CSS font-family'
  if (/^--dsw-font-.*-strong$/.test(name)) return 'CSS font-weight'
  if (/^--dsw-font-/.test(name)) return 'CSS length'
  if (/(?:blur|backdrop-filter)$/.test(name)) return 'CSS filter'
  if (/^--dsw-shadow-/.test(name) || /^--dsw-elevation-(?!stroke-color$)/.test(name)) return 'CSS shadow'
  return 'CSS color'
}

function dynamicInspectToken(name) {
  return {
    name,
    description: 'Theme token registered by the current Client composition.',
    valueType: 'CSS value',
    requiresLightAndDark: true,
    cssVariable: name,
  }
}

function validateTokenName(name, label) {
  if (typeof name !== 'string' || !name.startsWith('--')) {
    throw new TypeError(`${label}: ${JSON.stringify(name)} is not a CSS custom property name`)
  }
  if (!DSW_TOKEN_NAME.test(name)) {
    throw new TypeError(`${label}: "${name}" is a host inline token or outside the --dsw-* namespace; override a --dsw-* alias instead`)
  }
}

// Complete opposite-scheme alias bases derived from DS Bot's DeepSeek palette so switching
// a plugin to the opposite scheme never mixes light and dark text/border/surface/status tokens.
function buildSchemeBaseTokens(scheme) {
  const dark = scheme === 'dark'
  const tokens = derivePaletteTokens(BUILT_IN_THEMES.deepseek[scheme], dark)
  const danger = dark ? DANGER_DARK : INKS.red[1]
  const dangerSoft = rgba(danger, dark ? 0.16 : 0.12)
  const ok = dark ? '#22c55e' : '#16a34a'
  const dialogShadow = dark ? '0 12px 32px rgba(0, 0, 0, .48)' : '0 12px 32px rgba(0, 0, 0, .14)'
  const softShadow = dark ? '0 2px 10px rgba(0, 0, 0, .32)' : `0 2px 8px ${rgba(tokens.ink, 0.08)}`
  const panelShadow = dark ? '0 8px 24px rgba(0, 0, 0, .42)' : '0 8px 24px rgba(0, 0, 0, .14)'
  const strokeShadow = `0 0 0 0.5px ${tokens.line2}`
  const codeBlockBg = dark ? '#1a1b1f' : '#f4f4f6'
  const codeBlockBanner = dark ? '#222328' : '#ebebef'
  return Object.freeze({
    '--dsw-focus-ring-color': tokens.accent,
    '--dsw-alias-bg-base': tokens.main,
    '--dsw-alias-bg-layer-1': tokens.sidebar,
    '--dsw-alias-bg-layer-2': tokens.card,
    '--dsw-alias-bg-layer-3': tokens.hover,
    '--dsw-alias-bg-layer-4': tokens.active,
    '--dsw-alias-bg-mask-1': dark ? 'rgba(0, 0, 0, .56)' : rgba(tokens.ink, 0.32),
    '--dsw-alias-bg-module-platform': tokens.card,
    '--dsw-alias-bg-overlay': tokens.card,
    '--dsw-alias-bg-skeleton': tokens.hover,
    '--dsw-alias-border-l1': tokens.line,
    '--dsw-alias-border-l2': tokens.line2,
    '--dsw-alias-border-l2-darkmode-thin': tokens.line,
    '--dsw-alias-border-l3': tokens.line2,
    '--dsw-alias-border-l4': tokens.line2,
    '--dsw-alias-brand-primary': tokens.accent,
    '--dsw-alias-link': tokens.accent,
    '--dsw-alias-label-primary': tokens.ink,
    '--dsw-alias-label-primary-foreground': tokens.accentInk,
    '--dsw-alias-label-primary-inverted': tokens.main,
    '--dsw-alias-label-secondary': tokens.ink2,
    '--dsw-alias-label-tertiary': tokens.ink3,
    '--dsw-alias-label-caption': tokens.ink3,
    '--dsw-alias-label-dimmed': tokens.ink3,
    '--dsw-alias-label-error': danger,
    '--dsw-alias-label-shimmer': tokens.ink2,
    '--dsw-alias-button-primary-fill': tokens.accent,
    '--dsw-alias-button-primary-hover': `color-mix(in srgb, ${tokens.accent} 88%, ${tokens.ink})`,
    '--dsw-alias-button-ghost-active-fill': tokens.active,
    '--dsw-alias-button-ghost-active-border': tokens.line2,
    '--dsw-alias-button-tool-bar-fill': tokens.hover,
    '--dsw-alias-button-tool-bar-hover': tokens.active,
    '--dsw-alias-button-floating-fill': tokens.card,
    '--dsw-alias-button-floating-hover': tokens.hover,
    '--dsw-alias-interactive-bg-hover': tokens.hover,
    '--dsw-alias-interactive-bg-active': tokens.active,
    '--dsw-alias-interactive-bg-hover-danger': dangerSoft,
    '--dsw-alias-state-business-primary': tokens.accent,
    '--dsw-alias-state-error-primary': danger,
    '--dsw-alias-state-idle-primary': tokens.ink3,
    '--dsw-alias-state-success-primary': ok,
    '--dsw-alias-state-success-tertiary': rgba(ok, 0.14),
    '--dsw-alias-state-warn-primary': tokens.warn,
    '--dsw-alias-state-warn-label': tokens.warn,
    '--dsw-alias-state-warn-tertiary': dark ? 'rgba(240,184,74,0.14)' : 'rgba(138,90,0,0.14)',
    '--dsw-alias-hovercard-bg': tokens.card,
    '--dsw-alias-hovercard-label-primary': tokens.ink,
    '--dsw-alias-tooltip-bg': tokens.ink,
    '--dsw-alias-tooltip-label': tokens.main,
    '--dsw-alias-tooltip-key-bg': rgba(tokens.main, 0.18),
    '--dsw-alias-toast-bg': tokens.card,
    '--dsw-alias-toast-label': tokens.ink,
    '--dsw-alias-toast-action': tokens.accent,
    '--dsw-alias-switch-thumb': '#fff',
    '--dsw-alias-menu-group-header-fill': tokens.sidebar,
    '--dsw-alias-menu-icon': tokens.ink2,
    '--dsw-alias-menu-surface-fill': tokens.card,
    '--dsw-alias-markdown-code-block': codeBlockBg,
    '--dsw-alias-markdown-code-block-banner': codeBlockBanner,
    '--dsw-alias-markdown-inline-code': tokens.hover,
    '--dsw-alias-code-diff-added': rgba(ok, 0.16),
    '--dsw-alias-code-diff-deleted': rgba(danger, 0.16),
    '--dsw-alias-file-diff-added-bg': rgba(ok, 0.14),
    '--dsw-alias-file-diff-added-marker': ok,
    '--dsw-alias-file-diff-deleted-bg': rgba(danger, 0.14),
    '--dsw-alias-file-diff-deleted-marker': danger,
    '--dsw-alias-json-tree-hover': tokens.hover,
    '--dsw-alias-json-tree-icon': tokens.ink3,
    '--dsw-alias-json-tree-keyword': tokens.accent,
    '--dsw-alias-json-tree-number': tokens.warn,
    '--dsw-alias-json-tree-property': tokens.ink,
    '--dsw-alias-json-tree-punctuation': tokens.ink3,
    '--dsw-alias-json-tree-string': ok,
    '--dsw-alias-scrollbar-bg-l2': tokens.line2,
    '--dsw-alias-scrollbar-hover-l2': tokens.ink3,
    '--dsw-specific-bubble': tokens.card,
    '--dsw-specific-code-block-bg': codeBlockBg,
    '--dsw-specific-input-major': tokens.card,
    '--dsw-specific-menu': tokens.card,
    '--dsw-specific-sidebar-fill': tokens.sidebar,
    '--dsw-menu-surface-fill': tokens.card,
    '--dsw-elevation-stroke-color': tokens.line,
    '--dsw-elevation-stroke': strokeShadow,
    '--dsw-elevation-soft': softShadow,
    '--dsw-elevation-panel': panelShadow,
    '--dsw-elevation-prominent': dialogShadow,
    '--dsw-shadow-lv3': dialogShadow,
  })
}

const SCHEME_BASE_TOKENS = Object.freeze({
  light: buildSchemeBaseTokens('light'),
  dark: buildSchemeBaseTokens('dark'),
})

// Validate an override layer the way the official runtime does: a bare string goes
// illegible in the other palette, so every token needs both values.
function validateThemeOverrides(source, tokens) {
  if (tokens === null || typeof tokens !== 'object' || Array.isArray(tokens)) {
    throw new TypeError(`theme.overrideTokens("${source}", tokens) needs an object of { light, dark } values`)
  }
  const validated = {}
  for (const [name, value] of Object.entries(tokens)) {
    validateTokenName(name, `theme.overrideTokens("${source}")`)
    if (typeof value === 'string') {
      throw new TypeError(`theme override "${name}" from "${source}" is a bare string — pass { light: ${JSON.stringify(value)}, dark: ${JSON.stringify(value)} } so it stays legible in both palettes`)
    }
    if (value === null || typeof value !== 'object' || typeof value.light !== 'string' || typeof value.dark !== 'string') {
      throw new TypeError(`theme override "${name}" from "${source}" must map to a { light, dark } pair of strings`)
    }
    validated[name] = Object.freeze({ light: value.light, dark: value.dark })
  }
  return Object.freeze(validated)
}

function sameFlatObject(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false
  }
  return true
}

function sameArrayItems(left, right) {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/**
 * The `ctx.theme` a third-party DSH Web plugin expects: the `ThemeRuntime` contract of
 * `@deepseek-ai/dsh-client-ui-theme` over DS Bot's `body[data-ds-dark-theme]` palette
 * switch. One bridge serves every plugin of a loader, so their themes and override
 * layers stack; each plugin instance owns a revocable facade handle whose registrations,
 * stacked preference/font/override layers, and subscriptions release with its context.
 */
function createThemeBridge(doc = typeof document !== 'undefined' ? document : null) {
  const readDark = () => Boolean(doc?.body?.hasAttribute?.('data-ds-dark-theme'))
  const domScheme = () => (readDark() ? 'dark' : 'light')
  const mode = createStaticObservable(domScheme())
  const builtIns = Object.freeze([
    Object.freeze({ id: 'light', colorScheme: 'light', tokens: EMPTY_TOKENS }),
    Object.freeze({ id: 'dark', colorScheme: 'dark', tokens: EMPTY_TOKENS }),
  ])
  const fonts = {
    sizes: { text: THEME_FONT_SPECS.text.default, code: THEME_FONT_SPECS.code.default, terminal: THEME_FONT_SPECS.terminal.default },
    families: { text: '', code: '', terminal: '' },
  }
  /** @type {{definition: object, owner: object}[]} */
  const registered = []
  /** @type {Map<string, {seq: number, tokens: object, owner: object}>} */
  const overrides = new Map()
  /** @type {Set<object>} */
  const owners = new Set()
  /** @type {Map<string, object>} */
  const latestOwnerById = new Map()
  /** @type {{owner: object, id: string}[]} */
  const preferenceLayers = []
  /** @type {Map<string, {owner: object, value: number}[]>} */
  const fontSizeLayers = new Map(Object.keys(THEME_FONT_SPECS).map(role => [role, []]))
  /** @type {Map<string, {owner: object, value: string}[]>} */
  const fontFamilyLayers = new Map(Object.keys(THEME_FONT_SPECS).map(role => [role, []]))
  const managedDomVars = new Set()
  const managedSurfaceVars = new Set()
  let overrideStyleEl = null
  let lastSurfaceCss = ''
  let overrideSeq = 0
  let revision = 0
  let snapshot = null
  let disposed = false
  let lastDomScheme = domScheme()

  const themeById = id => registered.find(entry => entry.definition.id === id)?.definition
  const declaredPreference = () => {
    const raw = doc?.documentElement?.dataset?.dsThemeSource
    if (typeof raw !== 'string' || raw === '' || raw === 'system') return 'system'
    if (THEME_COLOR_SCHEMES.includes(raw)) return raw
    return themeById(raw) === undefined ? 'system' : raw
  }
  let preference = declaredPreference()

  const activeDefinition = () => {
    const theme = themeById(preference)
    if (theme !== undefined) return theme
    const scheme = preference === 'light' || preference === 'dark' ? preference : domScheme()
    return builtIns.find(entry => entry.id === scheme) ?? builtIns[0]
  }
  const activeScheme = () => (preference === 'system' ? domScheme() : activeDefinition().colorScheme)
  const foldedTokens = (definition, scheme) => {
    // The host's --bt-* base only matches the host's own scheme: when a plugin chose the
    // other one, the surface needs that palette's aliases underneath its own tokens.
    const tokens = scheme === domScheme() ? {} : { ...(SCHEME_BASE_TOKENS[scheme] ?? {}) }
    Object.assign(tokens, definition?.tokens ?? {})
    for (const layer of [...overrides.values()].sort((left, right) => left.seq - right.seq)) {
      for (const [name, value] of Object.entries(layer.tokens)) tokens[name] = value[scheme]
    }
    return Object.freeze(tokens)
  }
  // Scope theme tokens and non-terminal fonts to `.dsb-dsh-plugin-surface` via a managed
  // stylesheet so opposite-scheme palettes and text font families never leak into Deep View
  // cards or desktop `--bt-font`. Only non-default terminal font overrides write to `body.style`
  // so `readXtermTheme()` can consume them without locking appearance font sizes to 13px.
  const clearSurfaceOverrides = () => {
    const el = overrideStyleEl ?? doc?.head?.querySelector?.('style[data-dsb-dsh-theme-overrides]') ?? null
    el?.remove?.()
    overrideStyleEl = null
    managedSurfaceVars.clear()
    lastSurfaceCss = ''
  }
  const applySurfaceOverrides = (desiredSurface) => {
    if (!doc?.head) return
    if (desiredSurface.size === 0) {
      clearSurfaceOverrides()
      return
    }
    const declarations = []
    for (const [name, value] of desiredSurface) {
      if (!DSW_TOKEN_NAME.test(name) || /[;{}\r\n]/.test(value)) continue
      declarations.push(`  ${name}: ${value};`)
    }
    if (declarations.length === 0) {
      clearSurfaceOverrides()
      return
    }
    if (desiredSurface.has('--dsw-alias-label-primary')) {
      declarations.push('  color: var(--dsw-alias-label-primary, var(--bt-ink));')
    }
    const scheme = activeScheme()
    if (scheme !== domScheme()) {
      declarations.push('  background-color: var(--dsw-alias-bg-base);', `  color-scheme: ${scheme};`)
    }
    if (desiredSurface.has('--dsw-font-family')) {
      declarations.push('  font-family: var(--dsw-font-family);')
    }
    const css = `html body .dsb-dsh-plugin-surface {\n${declarations.join('\n')}\n}\n`
    if (css === lastSurfaceCss && overrideStyleEl) return
    let el = overrideStyleEl ?? doc.head.querySelector?.('style[data-dsb-dsh-theme-overrides]') ?? null
    if (!el) {
      el = doc.createElement('style')
      el.setAttribute('data-dsb-dsh-theme-overrides', '1')
      doc.head.append(el)
    }
    el.textContent = css
    overrideStyleEl = el
    lastSurfaceCss = css
    managedSurfaceVars.clear()
    for (const name of desiredSurface.keys()) managedSurfaceVars.add(name)
  }
  const applyDomVars = (tokens) => {
    const desiredSurface = new Map()
    const desiredBody = new Map()
    for (const [name, value] of Object.entries(tokens)) {
      desiredSurface.set(name, String(value))
    }
    for (const [role, spec] of Object.entries(THEME_FONT_SPECS)) {
      const size = fonts.sizes[role]
      if (size !== spec.default) {
        const px = `${size}px`
        for (const name of spec.sizeVars) {
          desiredSurface.set(name, px)
          if (role === 'terminal') desiredBody.set(name, px)
        }
      }
      const family = fonts.families[role]
      if (family !== '') {
        desiredSurface.set(spec.familyVar, family)
        if (role === 'terminal') desiredBody.set(spec.familyVar, family)
      }
    }
    applySurfaceOverrides(desiredSurface)
    const style = doc?.body?.style
    if (style === undefined || style === null || typeof style.setProperty !== 'function') return
    for (const name of [...managedDomVars]) {
      if (desiredBody.has(name)) continue
      style.removeProperty?.(name)
      managedDomVars.delete(name)
    }
    for (const [name, value] of desiredBody) {
      // Writing the same value again would wake every observer of body[style] for nothing.
      if (typeof style.getPropertyValue === 'function' && style.getPropertyValue(name) === value) continue
      style.setProperty(name, value)
      managedDomVars.add(name)
    }
  }
  const composeActive = (definition, scheme) => {
    const tokens = foldedTokens(definition, scheme)
    if (overrides.size === 0 && scheme === domScheme() && definition.colorScheme === scheme) {
      return definition
    }
    return Object.freeze({ ...definition, colorScheme: scheme, tokens })
  }
  const buildSnapshot = (nextRevision) => {
    const scheme = activeScheme()
    const definition = activeDefinition()
    return Object.freeze({
      preference,
      fontSizes: Object.freeze({ ...fonts.sizes }),
      fontFamilies: Object.freeze({ ...fonts.families }),
      active: composeActive(definition, scheme),
      themes: Object.freeze([...builtIns, ...registered.map(entry => entry.definition)]),
      revision: nextRevision,
    })
  }
  const snapshotsEquivalent = (prev, next) => Boolean(
    prev
    && prev.preference === next.preference
    && prev.active.id === next.active.id
    && prev.active.colorScheme === next.active.colorScheme
    && prev.active.icons === next.active.icons
    && sameFlatObject(prev.active.tokens, next.active.tokens)
    && sameFlatObject(prev.fontSizes, next.fontSizes)
    && sameFlatObject(prev.fontFamilies, next.fontFamilies)
    && sameArrayItems(prev.themes, next.themes),
  )
  const publish = (force = false) => {
    if (disposed) return
    const next = buildSnapshot(revision + 1)
    if (!force && snapshotsEquivalent(snapshot, next)) {
      applyDomVars(next.active.tokens)
      return
    }
    revision = next.revision
    snapshot = next
    mode.set(snapshot.active.colorScheme)
    applyDomVars(snapshot.active.tokens)
    for (const owner of [...owners]) {
      for (const listener of [...owner.watchers]) {
        try { listener(snapshot) } catch { /* a plugin listener cannot break the others */ }
      }
    }
  }

  const ensureAlive = (owner) => {
    if (disposed) throw new Error('dsh-bridge: the theme bridge was disposed')
    if (owner !== undefined && !owner.active) {
      throw new Error(`dsh-bridge: theme context for "${owner.ownerId}" was released`)
    }
  }
  const syncPreferenceFromLayers = () => {
    preference = preferenceLayers.length > 0 ? preferenceLayers.at(-1).id : declaredPreference()
  }
  const removeThemeEntry = (entry) => {
    const at = registered.indexOf(entry)
    if (at < 0) return false
    registered.splice(at, 1)
    for (let i = preferenceLayers.length - 1; i >= 0; i -= 1) {
      if (preferenceLayers[i].id === entry.definition.id) preferenceLayers.splice(i, 1)
    }
    if (preference === entry.definition.id) syncPreferenceFromLayers()
    return true
  }
  const register = (definition, owner) => {
    ensureAlive(owner)
    if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new TypeError('theme.register(definition) needs an object with an id and a colorScheme')
    }
    const id = typeof definition.id === 'string' ? definition.id.trim() : ''
    if (id === '') throw new TypeError('theme.register(definition.id) must be a non-empty string')
    if (id === 'system') throw new Error('theme.register: "system" is a preference, not a theme id')
    if (builtIns.some(theme => theme.id === id) || themeById(id) !== undefined) {
      throw new Error(`theme.register: "${id}" is already registered`)
    }
    if (!THEME_COLOR_SCHEMES.includes(definition.colorScheme)) {
      throw new TypeError(`theme.register("${id}"): colorScheme must be light or dark`)
    }
    const tokens = {}
    for (const [name, value] of Object.entries(definition.tokens ?? {})) {
      validateTokenName(name, `theme.register("${id}")`)
      if (typeof value !== 'string') throw new TypeError(`theme.register("${id}"): token "${name}" must be a string value`)
      tokens[name] = value
    }
    const entry = {
      definition: Object.freeze({
        ...definition,
        id,
        tokens: Object.freeze(tokens),
        ...(definition.icons === undefined ? {} : { icons: Object.freeze({ ...definition.icons }) }),
      }),
      owner,
    }
    registered.push(entry)
    publish()
    let live = true
    return () => {
      if (!live) return
      live = false
      if (removeThemeEntry(entry)) publish()
    }
  }
  const setTheme = (id, owner) => {
    ensureAlive(owner)
    if (typeof id !== 'string' || id === '') throw new TypeError('theme.setTheme(id) needs a theme id')
    if (id !== 'system' && !THEME_COLOR_SCHEMES.includes(id) && themeById(id) === undefined) {
      throw new Error(`theme.setTheme: "${id}" is not a registered theme`)
    }
    // Record the caller's layer even when the value already matches so unloading the prior
    // owner preserves this still-active plugin's setting without emitting a duplicate publish.
    if (owner !== undefined) {
      const idx = preferenceLayers.findIndex(layer => layer.owner === owner)
      if (idx >= 0) preferenceLayers.splice(idx, 1)
      preferenceLayers.push({ owner, id })
    }
    if (preference === id) return
    preference = id
    publish()
  }
  const overrideTokens = (source, tokens, owner) => {
    ensureAlive(owner)
    const name = typeof source === 'string' ? source.trim() : ''
    if (name === '') throw new TypeError('theme.overrideTokens(source, tokens) needs a source name')
    const entry = { seq: ++overrideSeq, tokens: validateThemeOverrides(name, tokens), owner }
    // A later call for the same source replaces the layer and moves it to the top.
    overrides.set(name, entry)
    publish()
    let live = true
    return () => {
      if (!live) return
      live = false
      // A replaced layer's disposer is a no-op: the newer layer owns the source now.
      if (overrides.get(name) !== entry) return
      overrides.delete(name)
      publish()
    }
  }
  // `Object.hasOwn`, not a truthiness test: `'toString'` is a member of Object.prototype
  // and would otherwise pass the role check.
  const hasFontRole = role => typeof role === 'string' && Object.hasOwn(THEME_FONT_SPECS, role)
  const setFontLayer = (layersByRole, role, value, owner, target) => {
    if (owner !== undefined) {
      const stack = layersByRole.get(role)
      const idx = stack.findIndex(layer => layer.owner === owner)
      if (idx >= 0) stack.splice(idx, 1)
      stack.push({ owner, value })
    }
    if (target[role] === value) return false
    target[role] = value
    return true
  }
  const setFontSize = (role, px, owner) => {
    ensureAlive(owner)
    if (!hasFontRole(role)) throw new TypeError(`theme.setFontSize: role must be one of ${Object.keys(THEME_FONT_SPECS).join(', ')}`)
    const spec = THEME_FONT_SPECS[role]
    if (!Number.isInteger(px) || px < spec.min || px > spec.max) {
      throw new RangeError(`theme.setFontSize("${role}"): ${px} px is outside ${spec.min}..${spec.max}`)
    }
    if (setFontLayer(fontSizeLayers, role, px, owner, fonts.sizes)) publish()
  }
  const setFontFamily = (role, value, owner) => {
    ensureAlive(owner)
    if (!hasFontRole(role)) throw new TypeError(`theme.setFontFamily: role must be one of ${Object.keys(THEME_FONT_SPECS).join(', ')}`)
    if (typeof value !== 'string') throw new TypeError('theme.setFontFamily(role, value) needs a comma-separated string')
    if (setFontLayer(fontFamilyLayers, role, value.trim(), owner, fonts.families)) publish()
  }
  const exportInspectTokens = () => {
    const tokens = new Map(BUILTIN_INSPECT_TOKENS.map(token => [token.name, { ...token }]))
    for (const name of BRIDGE_TOKEN_NAMES) {
      if (tokens.has(name)) continue
      const valueType = inferBridgeTokenValueType(name)
      tokens.set(name, {
        name,
        description: `DSH bridge token ${name} overridable with { light, dark } values.`,
        valueType,
        requiresLightAndDark: true,
        cssVariable: name,
      })
    }
    for (const definition of [...builtIns, ...registered.map(entry => entry.definition)]) {
      for (const name of Object.keys(definition.tokens ?? {})) {
        if (!tokens.has(name)) tokens.set(name, dynamicInspectToken(name))
      }
    }
    for (const layer of overrides.values()) {
      for (const name of Object.keys(layer.tokens)) {
        if (!tokens.has(name)) tokens.set(name, dynamicInspectToken(name))
      }
    }
    return [...tokens.values()].sort((left, right) => left.name.localeCompare(right.name))
  }
  const cleanupOwnerSubs = (owner) => {
    owner.watchers.clear()
    for (const unsub of [...owner.unsubs]) {
      try { unsub() } catch { /* ignore */ }
    }
    owner.unsubs.clear()
  }
  const watchOwner = (owner, listener) => {
    if (disposed || !owner.active || typeof listener !== 'function') return () => {}
    owner.watchers.add(listener)
    return () => { owner.watchers.delete(listener) }
  }
  // Everything one plugin instance created goes away with its context, and nothing else does.
  const releaseOwnerHandle = (owner) => {
    if (!owner || !owner.active) return
    owner.active = false
    owners.delete(owner)
    if (latestOwnerById.get(owner.ownerId) === owner) latestOwnerById.delete(owner.ownerId)
    cleanupOwnerSubs(owner)
    if (disposed) return
    let changed = false
    for (let i = preferenceLayers.length - 1; i >= 0; i -= 1) {
      if (preferenceLayers[i].owner === owner) preferenceLayers.splice(i, 1)
    }
    const nextPreference = preferenceLayers.length > 0 ? preferenceLayers.at(-1).id : declaredPreference()
    if (nextPreference !== preference) {
      preference = nextPreference
      changed = true
    }
    for (const [role, stack] of fontSizeLayers) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].owner === owner) stack.splice(i, 1)
      }
      const nextSize = stack.length > 0 ? stack.at(-1).value : THEME_FONT_SPECS[role].default
      if (nextSize !== fonts.sizes[role]) {
        fonts.sizes[role] = nextSize
        changed = true
      }
    }
    for (const [role, stack] of fontFamilyLayers) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].owner === owner) stack.splice(i, 1)
      }
      const nextFamily = stack.length > 0 ? stack.at(-1).value : ''
      if (nextFamily !== fonts.families[role]) {
        fonts.families[role] = nextFamily
        changed = true
      }
    }
    for (const entry of [...registered]) {
      if (entry.owner !== owner) continue
      if (removeThemeEntry(entry)) changed = true
    }
    for (const [source, layer] of [...overrides]) {
      if (layer.owner !== owner) continue
      overrides.delete(source)
      changed = true
    }
    if (changed) publish()
  }
  const createOwner = (ownerId) => {
    const owner = {
      ownerId,
      active: !disposed,
      watchers: new Set(),
      unsubs: new Set(),
    }
    const wrappedSubscribe = (listener) => {
      if (disposed || !owner.active || typeof listener !== 'function') return () => {}
      const unsub = mode.subscribe(listener)
      let live = true
      const dispose = () => {
        if (!live) return
        live = false
        owner.unsubs.delete(dispose)
        unsub()
      }
      owner.unsubs.add(dispose)
      return dispose
    }
    const ownerMode = Object.freeze({
      getSnapshot: mode.getSnapshot,
      subscribe: wrappedSubscribe,
    })
    const service = {
      mode: ownerMode,
      getSnapshot: mode.getSnapshot,
      subscribe: wrappedSubscribe,
      getTheme: () => snapshot,
      register: definition => register(definition, owner),
      setTheme: id => setTheme(id, owner),
      overrideTokens: (source, tokens) => overrideTokens(source, tokens, owner),
      setFontSize: (role, px) => setFontSize(role, px, owner),
      setFontFamily: (role, value) => setFontFamily(role, value, owner),
      exportInspectTokens,
    }
    owner.service = service
    if (!disposed) {
      owners.add(owner)
      latestOwnerById.set(ownerId, owner)
    }
    return {
      service,
      watch: listener => watchOwner(owner, listener),
      release: () => releaseOwnerHandle(owner),
    }
  }
  const forOwner = (ownerId) => {
    const existing = latestOwnerById.get(ownerId)
    if (existing?.active) return existing.service
    return createOwner(ownerId).service
  }
  const watch = (ownerId, listener) => {
    const owner = latestOwnerById.get(ownerId)
    return owner ? watchOwner(owner, listener) : () => {}
  }
  const releaseOwner = (ownerId) => {
    releaseOwnerHandle(latestOwnerById.get(ownerId))
  }

  snapshot = buildSnapshot(revision)

  let observer = null
  if ((doc?.body || doc?.documentElement) && typeof globalThis.MutationObserver === 'function') {
    observer = new globalThis.MutationObserver(() => {
      if (disposed) return
      const nextDeclared = declaredPreference()
      const nextDomScheme = domScheme()
      const domSchemeChanged = nextDomScheme !== lastDomScheme
      lastDomScheme = nextDomScheme
      if (preferenceLayers.length === 0) {
        if (nextDeclared !== preference) {
          preference = nextDeclared
          publish()
          return
        }
        if (preference === 'system' && snapshot?.active.colorScheme !== nextDomScheme) {
          publish()
          return
        }
        if (domSchemeChanged) publish()
        return
      }
      // An active plugin holds a preference: host DOM attribute mutations must never
      // overwrite an explicit light/dark/custom choice.
      if (preference === 'system') {
        if (snapshot?.active.colorScheme !== nextDomScheme) publish()
        return
      }
      if (domSchemeChanged) publish()
    })
    if (doc?.body) observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    if (doc?.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  }

  return {
    createOwner,
    forOwner,
    watch,
    releaseOwner,
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = null
      for (const owner of [...owners]) {
        owner.active = false
        cleanupOwnerSubs(owner)
      }
      owners.clear()
      latestOwnerById.clear()
      const style = doc?.body?.style
      if (style !== undefined && style !== null && typeof style.removeProperty === 'function') {
        // Everything this bridge wrote goes back, the font aliases included: after a
        // dispose nothing here can remember to remove them.
        for (const name of [...managedDomVars]) style.removeProperty(name)
      }
      managedDomVars.clear()
      clearSurfaceOverrides()
      preferenceLayers.length = 0
      for (const stack of fontSizeLayers.values()) stack.length = 0
      for (const stack of fontFamilyLayers.values()) stack.length = 0
      registered.length = 0
      overrides.clear()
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

function ensureSharedModuleLoader(targetGlobal) {
  const existing = targetGlobal.__ModuleLoader__
  if (existing && existing[SHARED_LOADER_SYM]) return existing[SHARED_LOADER_SYM]
  const listeners = new Set()
  const upstreamLoad = existing && typeof existing.load === 'function' ? existing.load.bind(existing) : null
  const queued = existing && Array.isArray(existing.pendingQueue) ? existing.pendingQueue.splice(0) : []
  const buffered = [...queued]
  const dispatch = (registration) => {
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

function defaultLoadScript(url) {
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new Error(`dsh-bridge: cannot load script ${url} without a DOM document`))
  }
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.async = true
    el.src = url
    el.addEventListener('load', () => { el.remove(); resolve() }, { once: true })
    el.addEventListener('error', () => {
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
  const materializing = new Set()
  const mountedMetaSheets = new Set()
  let detachGlobalLoader = null

  const clearPluginStyles = (ownerId) => {
    removeOwnedPluginStyles(ownerId)
    const prefix = `${ownerId}:`
    for (const key of Array.from(mountedMetaSheets)) {
      if (key.startsWith(prefix)) mountedMetaSheets.delete(key)
    }
  }

  const mountMetaStylesheets = (ownerId, meta, requireFn, doc = typeof document !== 'undefined' ? document : null) => {
    if (!doc?.head || !meta) return
    let resolvedMeta = meta
    if (typeof meta === 'function') {
      try { resolvedMeta = meta() } catch { return }
    }
    const sheets = resolvedMeta?.stylesheets
    if (!sheets || typeof sheets !== 'object') return
    const context = { asset: requireFn.asset }
    for (const [sheetId, sheet] of Object.entries(sheets)) {
      const sheetKey = `${ownerId}:${sheetId}`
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

  const register = (registration) => {
    if (!registration || typeof registration.id !== 'string' || typeof registration.factory !== 'function') {
      throw new TypeError('dsh-bridge: __ModuleLoader__.load requires { id, factory }')
    }
    const ownerId = stripClientSuffix(registration.id)
    if (registration.chunk !== undefined && !CLIENT_CHUNK_RE.test(registration.chunk)) {
      throw new Error(`dsh-bridge: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
    }
    const key = registration.chunk === undefined ? ownerId : `${ownerId}/${registration.chunk}`
    const deps = Array.isArray(registration.deps)
      ? registration.deps.filter(item => typeof item === 'string' && item !== '')
      : []
    factories.set(key, { factory: registration.factory, meta: registration.meta, deps })
  }

  const installGlobalLoader = () => {
    if (detachGlobalLoader !== null) return
    const shared = ensureSharedModuleLoader(targetGlobal)
    detachGlobalLoader = shared.add(register)
  }

  const resolveBundledSeed = async (pkgId, customLoader, defaultImport, seeds, fallback) => {
    const materializeIfRegistered = () => {
      if (!loadCache.has(pkgId) && !factories.has(pkgId)) return null
      try {
        const ns = extractModuleNamespace(materialize(pkgId, pkgId, seeds))
        if (!ns) loadCache.delete(pkgId)
        return ns
      } catch {
        return null
      }
    }

    const preRegistered = materializeIfRegistered()
    if (preRegistered) return preRegistered

    let mod = null
    try {
      if (typeof customLoader === 'function') {
        mod = await customLoader({ targetGlobal, register })
      } else {
        const loaded = await loadDefaultBundledModule(pkgId, defaultImport, targetGlobal)
        mod = loaded.mod
        for (const reg of loaded.registrations) {
          const ownerId = stripClientSuffix(reg.id)
          const key = reg.chunk === undefined ? ownerId : `${ownerId}/${reg.chunk}`
          if (!factories.has(key)) register(reg)
        }
      }
    } catch {
      // Fall through: __ModuleLoader__.load may still have registered before throwing,
      // otherwise we fall back cleanly (e.g. OwnPrimitives in Node/SSR).
    }

    // DSH 0.2.2-rc.5: direct ESM named exports.
    const direct = extractModuleNamespace(mod)
    if (direct) return direct

    // DSH 0.3.0-rc.2: `/client` side-effect script registering via `__ModuleLoader__.load`.
    const materialized = materializeIfRegistered()
    if (materialized) return materialized

    return fallback
  }

  let seedsPromise = null
  const getSeeds = () => {
    seedsPromise ??= (async () => {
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
          null,
        )
        if (slots) {
          baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', slots)
        } else {
          slotsFromFallback = true
          baseSeeds.set('@deepseek-ai/dsh-client-ui-slots', {})
        }
      }
      if (!baseSeeds.has('@deepseek-ai/dsh-client-ui-primitives')) {
        const primitives = await resolveBundledSeed(
          '@deepseek-ai/dsh-client-ui-primitives',
          seedLoaders?.['@deepseek-ai/dsh-client-ui-primitives'],
          () => import('./dsh-client-primitives-entry.js'),
          baseSeeds,
          OwnPrimitives,
        )
        baseSeeds.set('@deepseek-ai/dsh-client-ui-primitives', primitives)
      }
      if (slotsFromFallback) {
        // Do not pin an empty slots fallback across subsequent loads after global setup changes.
        seedsPromise = null
      }
      return baseSeeds
    })().catch((error) => {
      seedsPromise = null
      throw error
    })
    return seedsPromise
  }

  const loadScriptOnce = (url) => {
    let pending = pendingScripts.get(url)
    if (!pending) {
      pending = Promise.resolve().then(() => scriptLoader(url)).finally(() => {
        pendingScripts.delete(url)
      })
      pendingScripts.set(url, pending)
    }
    return pending
  }

  const materialize = (key, ownerId, seeds) => {
    const cached = loadCache.get(key)
    if (cached !== undefined) {
      const savedMeta = materializedMeta.get(key)
      if (savedMeta) mountMetaStylesheets(ownerId, savedMeta.meta, savedMeta.requireFn)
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
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          if (!CLIENT_CHUNK_RE.test(fileName)) {
            throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(spec)}`)
          }
          const chunkKey = `${ownerId}/${fileName}`
          const chunkHit = loadCache.get(chunkKey)
          if (chunkHit !== undefined) return chunkHit
          if (factories.has(chunkKey)) return materialize(chunkKey, ownerId, seeds)
          throw new Error(`dsh-bridge: chunk "${chunkKey}" is not registered`)
        }
        if (seeds.has(spec)) return seeds.get(spec)
        const normalized = stripClientSuffix(spec)
        if (seeds.has(normalized)) return seeds.get(normalized)
        const hit = loadCache.get(normalized)
        if (hit !== undefined) return hit
        if (factories.has(normalized)) return materialize(normalized, normalized, seeds)
        throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
      }
      requireFn.asset = (ref) => resolvePluginAssetUrl(descriptors.get(ownerId), ref)
      const ensureChunkWithDeps = async (chunkFile, extraDeps = [], seen = new Set()) => {
        if (!CLIENT_CHUNK_RE.test(chunkFile)) {
          throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(`./${chunkFile}`)}`)
        }
        const chunkKey = `${ownerId}/${chunkFile}`
        if (seen.has(chunkKey)) return chunkKey
        seen.add(chunkKey)
        const desc = descriptors.get(ownerId)
        if (!factories.has(chunkKey) && !loadCache.has(chunkKey)) {
          const chunkUrl = resolveChunkUrl(desc, chunkFile)
          await loadScriptOnce(chunkUrl)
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
          if (loadCache.has(chunkKey)) return loadCache.get(chunkKey)
          return materialize(chunkKey, ownerId, seeds)
        }
        return requireFn(spec)
      }
      const exportsObj = registered.factory(requireFn)
      mountMetaStylesheets(ownerId, registered.meta, requireFn)
      claimStyles(ownerId, before)
      loadCache.set(key, exportsObj)
      if (registered.meta !== undefined) materializedMeta.set(key, { meta: registered.meta, requireFn })
      return exportsObj
    } catch (error) {
      claimStyles(ownerId, before)
      clearPluginStyles(ownerId)
      throw error
    } finally {
      materializing.delete(key)
    }
  }

  const invalidate = (packageName) => {
    const normalized = stripClientSuffix(packageName)
    if (!normalized) return
    for (const key of Array.from(factories.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) factories.delete(key)
    }
    for (const key of Array.from(loadCache.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) loadCache.delete(key)
    }
    for (const key of Array.from(materializedMeta.keys())) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) materializedMeta.delete(key)
    }
    if (DEFAULT_SEED_DESCRIPTORS.has(normalized)) {
      seedsPromise = null
    }
    clearPluginStyles(normalized)
  }

  // One theme registry per loader: every plugin context shares the same themes and
  // override layers, while each releases only what it registered when its context goes.
  let sharedThemeBridge = null
  const themeBridgeOf = () => (sharedThemeBridge ??= createThemeBridge())

  const createDshContext = (ctx, runtime, ownerId) => {
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
    const themeBridge = themeBridgeOf()
    const themeOwner = themeBridge.createOwner(ownerId)
    ctx.effect(() => () => themeOwner.release())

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
      ['theme', themeOwner.service],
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
      theme: themeBridge.forOwner(ownerId),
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

    // A palette switch reaches this plugin only while its context lives.
    const unwatchTheme = themeOwner.watch(next => dshCtx.emit('theme/change', next))
    ctx.effect(() => () => unwatchTheme())

    return dshCtx
  }

  const loadDshClientPlugin = async (descriptor, { url, runtime } = {}) => {
    ensureDshTokenStyles()
    installGlobalLoader()
    const ownerId = stripClientSuffix(descriptor?.packageName || descriptor?.id || '')
    if (!ownerId) throw new Error('dsh-bridge: plugin descriptor is missing packageName')
    descriptors.set(ownerId, descriptor)

    const seeds = await getSeeds()
    if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
      const targetUrl = url || descriptor.url
      if (!targetUrl) throw new Error(`dsh-bridge: plugin "${ownerId}" has no bundle URL`)
      await loadScriptOnce(targetUrl)
      if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
        throw new Error(`dsh-bridge: bundle ${targetUrl} loaded without registering "${ownerId}" via __ModuleLoader__.load`)
      }
    }

    const mod = materialize(ownerId, ownerId, seeds)
    const plugin = resolveClientPlugin(mod)
    if (!plugin || plugin.needsForms) {
      // The factory may have installed styles, but other clients can still require its exports.
      clearPluginStyles(ownerId)
      if (!plugin) throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
      throw new Error(`DSH client plugin "${ownerId}" requires configForms, which is unavailable in DS Bot Desktop`)
    }

    const applyFn = plugin.apply
    return (ctx) => {
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => () => clearPluginStyles(ownerId))
      return applyFn(dshCtx, {})
    }
  }

  return {
    loadDshClientPlugin,
    invalidate,
    installGlobalLoader,
    dispose() {
      sharedThemeBridge?.dispose()
      sharedThemeBridge = null
    },
  }
}

// Desktop has no owner-scoped form service. Only Cordis service declarations
// require it; dsh.client.inject lists package dependencies, even for optional users.
function requiresConfigForms(deps) {
  return deps != null && typeof deps === 'object' && Object.hasOwn(Cordis.Inject.resolve(deps), 'configForms')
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
