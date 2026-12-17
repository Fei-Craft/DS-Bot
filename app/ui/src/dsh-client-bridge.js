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

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/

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

function claimStyles(ownerId, before, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return
  for (const el of untaggedStyles(doc)) {
    if (!before.has(el) && !el.hasAttribute('data-dsb-dsh-tokens')) {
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

// The official theme runtime's font ranges, so a plugin writing a size lands in the same
// band the Appearance settings accept.
// Each role writes the aliases the DSH stylesheets actually read. Never a --dsh-* name:
// a desktop-loaded file may not carry DSH-private selectors (check-desktop-selectors).
const THEME_FONT_SPECS = Object.freeze({
  text: { min: 10, max: 22, default: 14, sizeVars: ['--dsw-font-markdown-base'], familyVar: '--dsw-font-family' },
  code: { min: 10, max: 16, default: 11, sizeVars: ['--dsw-font-markdown-code', '--dsw-font-markdown-code-block'], familyVar: '--dsw-font-markdown-code-font-family' },
  terminal: { min: 10, max: 20, default: 13, sizeVars: ['--dsw-font-terminal-size'], familyVar: '--dsw-font-terminal-family' },
})
const THEME_TOKEN_NAME = /^--[A-Za-z0-9_-]+$/
const THEME_COLOR_SCHEMES = ['light', 'dark']
const EMPTY_TOKENS = Object.freeze({})

// The alias tokens the bridge stylesheet defines: the default catalogue a fresh bridge
// can report before any plugin registers or overrides anything.
const BRIDGE_TOKEN_NAMES = Object.freeze([...new Set([...DSH_TOKEN_BRIDGE_CSS.matchAll(/(--dsw-[A-Za-z0-9_-]+)\s*:/g)].map(match => match[1]))].sort())

// A plugin may pick a scheme the host is not in; the host's own --bt-* base would then be
// the wrong palette. These alias values give that surface a readable opposite-scheme base,
// which the theme's own tokens and the override layers then paint over.
const SCHEME_BASE_TOKENS = Object.freeze({
  light: Object.freeze({
    '--dsw-alias-bg-base': '#ffffff',
    '--dsw-alias-bg-layer-1': '#f7f8fa',
    '--dsw-alias-bg-layer-2': '#f1f3f5',
    '--dsw-alias-bg-layer-3': '#e9ecef',
    '--dsw-alias-label-primary': '#1b1b1f',
    '--dsw-alias-label-secondary': '#4a4a52',
    '--dsw-alias-label-tertiary': '#6b6b75',
    '--dsw-alias-label-caption': '#7c7c86',
    '--dsw-alias-border-l1': '#e3e5e8',
    '--dsw-alias-border-l2': '#d5d8dc',
    '--dsw-alias-interactive-bg-hover': 'rgba(0, 0, 0, 0.06)',
    '--dsw-alias-interactive-bg-active': 'rgba(0, 0, 0, 0.1)',
    '--dsw-alias-hovercard-bg': '#ffffff',
    '--dsw-alias-hovercard-label-primary': '#1b1b1f',
    '--dsw-alias-tooltip-bg': '#2b2b31',
    '--dsw-alias-tooltip-label': '#ffffff',
    '--dsw-alias-toast-bg': '#ffffff',
    '--dsw-alias-menu-surface-fill': '#ffffff',
    '--dsw-alias-menu-group-header-fill': '#f7f8fa',
    '--dsw-alias-markdown-code-block': '#f1f3f5',
    '--dsw-alias-markdown-inline-code': '#eceef1',
    '--dsw-specific-code-block-bg': '#f6f7f9',
  }),
  dark: Object.freeze({
    '--dsw-alias-bg-base': '#16171a',
    '--dsw-alias-bg-layer-1': '#1c1d21',
    '--dsw-alias-bg-layer-2': '#232428',
    '--dsw-alias-bg-layer-3': '#2a2b30',
    '--dsw-alias-label-primary': '#f2f3f5',
    '--dsw-alias-label-secondary': '#c3c6cc',
    '--dsw-alias-label-tertiary': '#9ba0a8',
    '--dsw-alias-label-caption': '#868b93',
    '--dsw-alias-border-l1': '#2f3137',
    '--dsw-alias-border-l2': '#3a3d44',
    '--dsw-alias-interactive-bg-hover': 'rgba(255, 255, 255, 0.08)',
    '--dsw-alias-interactive-bg-active': 'rgba(255, 255, 255, 0.12)',
    '--dsw-alias-hovercard-bg': '#232428',
    '--dsw-alias-hovercard-label-primary': '#f2f3f5',
    '--dsw-alias-tooltip-bg': '#f2f3f5',
    '--dsw-alias-tooltip-label': '#16171a',
    '--dsw-alias-toast-bg': '#232428',
    '--dsw-alias-menu-surface-fill': '#1c1d21',
    '--dsw-alias-menu-group-header-fill': '#232428',
    '--dsw-alias-markdown-code-block': '#1c1d21',
    '--dsw-alias-markdown-inline-code': '#26282d',
    '--dsw-specific-code-block-bg': '#1a1b1f',
  }),
})
// The host's own inline variables: a plugin must never write, and then remove, these.
const HOST_TOKEN_PREFIX = '--bt-'

// Validate an override layer the way the official runtime does: a bare string goes
// illegible in the other palette, so every token needs both values.
function validateThemeOverrides(source, tokens) {
  if (tokens === null || typeof tokens !== 'object' || Array.isArray(tokens)) {
    throw new TypeError(`theme.overrideTokens("${source}", tokens) needs an object of { light, dark } values`)
  }
  const validated = {}
  for (const [name, value] of Object.entries(tokens)) {
    if (!THEME_TOKEN_NAME.test(name)) {
      throw new TypeError(`theme.overrideTokens("${source}"): ${JSON.stringify(name)} is not a CSS custom property name`)
    }
    if (name.startsWith(HOST_TOKEN_PREFIX)) {
      throw new TypeError(`theme override "${name}" from "${source}" is a host inline token (${HOST_TOKEN_PREFIX}*): override the --dsw-* alias it resolves to instead`)
    }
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

/**
 * The `ctx.theme` a third-party DSH Web plugin expects: the `ThemeRuntime` contract of
 * `@deepseek-ai/dsh-client-ui-theme` over DS Bot's `body[data-ds-dark-theme]` palette
 * switch. One bridge serves every plugin of a loader, so their themes and override
 * layers stack; each plugin's registrations, layers and listeners are released when its
 * context goes away, and the bridge itself is released with the loader.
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
  /** @type {{definition: object, ownerId: string}[]} */
  const registered = []
  /** @type {Map<string, {seq: number, tokens: object, ownerId: string}>} */
  const overrides = new Map()
  /** @type {Map<string, Set<Function>>} */
  const ownerWatchers = new Map()
  const facades = new Map()
  const domTokens = new Set()
  const fontDomVariables = new Set()
  // Which plugin last set each font field, so its unload can put the value back.
  const fontWriters = new Map()
  let preferenceOwnerId = undefined
  let overrideSeq = 0
  let revision = 0
  let snapshot = null
  let disposed = false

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
  // Only the variables this bridge wrote are removed again: DS Bot's own inline styles
  // stay exactly as it set them.
  const applyDomTokens = (tokens) => {
    const style = doc?.body?.style
    if (style === undefined || style === null || typeof style.setProperty !== 'function') return
    for (const name of [...domTokens]) {
      if (Object.hasOwn(tokens, name)) continue
      style.removeProperty?.(name)
      domTokens.delete(name)
    }
    for (const [name, value] of Object.entries(tokens)) {
      // Writing the same value again would wake every observer of body[style] for nothing.
      if (typeof style.getPropertyValue === 'function' && style.getPropertyValue(name) === String(value)) continue
      style.setProperty(name, value)
      domTokens.add(name)
    }
  }
  // The font roles a plugin changed, written to the aliases the stylesheets read: a
  // default value simply drops the variable so the host stack applies again.
  const applyFontDom = () => {
    const style = doc?.body?.style
    if (style === undefined || style === null || typeof style.setProperty !== 'function') return
    const next = new Map()
    for (const [role, spec] of Object.entries(THEME_FONT_SPECS)) {
      const size = fonts.sizes[role]
      if (size !== spec.default) for (const name of spec.sizeVars) next.set(name, `${size}px`)
      const family = fonts.families[role]
      if (family !== '') next.set(spec.familyVar, family)
    }
    for (const name of [...fontDomVariables]) {
      if (next.has(name)) continue
      style.removeProperty?.(name)
      fontDomVariables.delete(name)
    }
    for (const [name, value] of next) {
      if (typeof style.getPropertyValue === 'function' && style.getPropertyValue(name) === value) continue
      style.setProperty(name, value)
      fontDomVariables.add(name)
    }
  }
  const buildSnapshot = () => {
    const scheme = activeScheme()
    const definition = activeDefinition()
    return Object.freeze({
      preference,
      fontSizes: Object.freeze({ ...fonts.sizes }),
      fontFamilies: Object.freeze({ ...fonts.families }),
      active: Object.freeze({ id: definition.id, colorScheme: scheme, tokens: foldedTokens(definition, scheme) }),
      themes: Object.freeze([...builtIns, ...registered.map(entry => entry.definition)]),
      revision,
    })
  }
  const publish = () => {
    if (disposed) return
    revision += 1
    snapshot = buildSnapshot()
    mode.set(snapshot.active.colorScheme)
    applyDomTokens(snapshot.active.tokens)
    applyFontDom()
    for (const listeners of [...ownerWatchers.values()]) {
      for (const listener of [...listeners]) {
        try { listener(snapshot) } catch { /* a plugin listener cannot break the others */ }
      }
    }
  }

  const ensureAlive = () => {
    if (disposed) throw new Error('dsh-bridge: the theme bridge was disposed')
  }
  const removeThemeEntry = (entry) => {
    const at = registered.indexOf(entry)
    if (at < 0) return false
    registered.splice(at, 1)
    if (preference === entry.definition.id) preference = 'system'
    return true
  }
  const register = (definition, ownerId) => {
    ensureAlive()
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
      if (!THEME_TOKEN_NAME.test(name)) throw new TypeError(`theme.register("${id}"): ${JSON.stringify(name)} is not a CSS custom property name`)
      if (name.startsWith(HOST_TOKEN_PREFIX)) throw new TypeError(`theme.register("${id}"): "${name}" is a host inline token (${HOST_TOKEN_PREFIX}*), override the --dsw-* alias instead`)
      if (typeof value !== 'string') throw new TypeError(`theme.register("${id}"): token "${name}" must be a string value`)
      tokens[name] = value
    }
    const entry = { definition: Object.freeze({ ...definition, id, tokens: Object.freeze(tokens), ...(definition.icons === undefined ? {} : { icons: Object.freeze({ ...definition.icons }) }) }), ownerId }
    registered.push(entry)
    publish()
    let live = true
    return () => {
      if (!live) return
      live = false
      if (removeThemeEntry(entry)) publish()
    }
  }
  const setTheme = (id, ownerId) => {
    ensureAlive()
    if (typeof id !== 'string' || id === '') throw new TypeError('theme.setTheme(id) needs a theme id')
    if (id !== 'system' && !THEME_COLOR_SCHEMES.includes(id) && themeById(id) === undefined) {
      throw new Error(`theme.setTheme: "${id}" is not a registered theme`)
    }
    if (preference === id) {
      if (ownerId !== undefined) preferenceOwnerId = ownerId
      return
    }
    preference = id
    // A plugin's choice is theirs to put back when it unloads; the host's own is not.
    preferenceOwnerId = ownerId
    publish()
  }
  const overrideTokens = (source, tokens, ownerId) => {
    ensureAlive()
    const name = typeof source === 'string' ? source.trim() : ''
    if (name === '') throw new TypeError('theme.overrideTokens(source, tokens) needs a source name')
    const entry = { seq: ++overrideSeq, tokens: validateThemeOverrides(name, tokens), ownerId }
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
  const setFontSize = (role, px, ownerId) => {
    ensureAlive()
    if (!hasFontRole(role)) throw new TypeError(`theme.setFontSize: role must be one of ${Object.keys(THEME_FONT_SPECS).join(', ')}`)
    const spec = THEME_FONT_SPECS[role]
    if (!Number.isInteger(px) || px < spec.min || px > spec.max) {
      throw new RangeError(`theme.setFontSize("${role}"): ${px} px is outside ${spec.min}..${spec.max}`)
    }
    if (ownerId !== undefined) fontWriters.set(`size:${role}`, ownerId)
    if (fonts.sizes[role] === px) return
    fonts.sizes[role] = px
    publish()
  }
  const setFontFamily = (role, value, ownerId) => {
    ensureAlive()
    if (!hasFontRole(role)) throw new TypeError(`theme.setFontFamily: role must be one of ${Object.keys(THEME_FONT_SPECS).join(', ')}`)
    if (typeof value !== 'string') throw new TypeError('theme.setFontFamily(role, value) needs a comma-separated string')
    if (ownerId !== undefined) fontWriters.set(`family:${role}`, ownerId)
    const next = value.trim()
    if (fonts.families[role] === next) return
    fonts.families[role] = next
    publish()
  }
  const exportInspectTokens = () => {
    const tokens = new Map()
    const describe = name => ({
      name,
      description: `alias token ${name} overridable with { light, dark } values`,
      valueType: 'color',
      requiresLightAndDark: true,
      cssVariable: name,
    })
    for (const name of BRIDGE_TOKEN_NAMES) tokens.set(name, describe(name))
    for (const definition of [...builtIns, ...registered.map(entry => entry.definition)]) {
      for (const name of Object.keys(definition.tokens ?? {})) tokens.set(name, describe(name))
    }
    for (const layer of overrides.values()) for (const name of Object.keys(layer.tokens)) tokens.set(name, describe(name))
    return [...tokens.values()].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  }
  const watch = (ownerId, listener) => {
    let listeners = ownerWatchers.get(ownerId)
    if (listeners === undefined) {
      listeners = new Set()
      ownerWatchers.set(ownerId, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) ownerWatchers.delete(ownerId)
    }
  }
  // Everything one plugin created goes away with its context, and nothing else does.
  const releaseOwner = (ownerId) => {
    if (disposed) return
    const watchers = ownerWatchers.get(ownerId)
    ownerWatchers.delete(ownerId)
    watchers?.clear()
    facades.delete(ownerId)
    let changed = false
    // The plugin's own theme choice goes back to the host's declared one, so unloading it
    // never leaves the desktop in a palette nobody asked for.
    if (preferenceOwnerId === ownerId) {
      preference = declaredPreference()
      preferenceOwnerId = undefined
      changed = true
    }
    for (const [key, writer] of [...fontWriters]) {
      if (writer !== ownerId) continue
      fontWriters.delete(key)
      const [kind, role] = key.split(':')
      if (kind === 'size' && Object.hasOwn(THEME_FONT_SPECS, role)) fonts.sizes[role] = THEME_FONT_SPECS[role].default
      if (kind === 'family' && Object.hasOwn(THEME_FONT_SPECS, role)) fonts.families[role] = ''
      changed = true
    }
    for (const entry of [...registered]) {
      if (entry.ownerId !== ownerId) continue
      if (removeThemeEntry(entry)) changed = true
    }
    for (const [source, layer] of [...overrides]) {
      if (layer.ownerId !== ownerId) continue
      overrides.delete(source)
      changed = true
    }
    if (changed) publish()
  }
  const forOwner = (ownerId) => {
    const cached = facades.get(ownerId)
    if (cached !== undefined) return cached
    const service = {
      mode,
      getSnapshot: mode.getSnapshot,
      subscribe: mode.subscribe,
      getTheme: () => snapshot,
      register: definition => register(definition, ownerId),
      setTheme: id => setTheme(id, ownerId),
      overrideTokens: (source, tokens) => overrideTokens(source, tokens, ownerId),
      setFontSize: (role, px) => setFontSize(role, px, ownerId),
      setFontFamily: (role, value) => setFontFamily(role, value, ownerId),
      exportInspectTokens,
    }
    facades.set(ownerId, service)
    return service
  }

  snapshot = buildSnapshot()

  let observer = null
  if ((doc?.body || doc?.documentElement) && typeof globalThis.MutationObserver === 'function') {
    observer = new globalThis.MutationObserver(() => {
      if (disposed) return
      const declared = declaredPreference()
      // The host chose a scheme (or went back to `system`): follow it unless a plugin is
      // currently holding a preference of its own.
      if (preferenceOwnerId === undefined && declaredPreference() !== preference
        && (declared !== preference || declared === 'system')) {
        preference = declared
        publish()
        return
      }
      const scheme = domScheme()
      if (preference === 'system') {
        if (snapshot?.active.colorScheme !== scheme) publish()
        return
      }
      if (preference === scheme) {
        // Already the palette the desktop switched to: only the override layer repaints.
        publish()
        return
      }
      // An external light/dark switch wins over a stale fixed preference; a registered
      // theme keeps its own scheme and only repaints.
      if (preference === 'light' || preference === 'dark') {
        preference = scheme
        publish()
        return
      }
      publish()
    })
    if (doc?.body) observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    if (doc?.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  }

  return {
    forOwner,
    watch,
    releaseOwner,
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = null
      const style = doc?.body?.style
      if (style !== undefined && style !== null && typeof style.removeProperty === 'function') {
        // Everything this bridge wrote goes back, the font aliases included: after a
        // dispose nothing here can remember to remove them.
        for (const name of new Set([...domTokens, ...fontDomVariables])) style.removeProperty(name)
      }
      domTokens.clear()
      fontDomVariables.clear()
      fontWriters.clear()
      ownerWatchers.clear()
      registered.length = 0
      overrides.clear()
      facades.clear()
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

  const clearMountedMetaSheets = (ownerId) => {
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
      removeOwnedPluginStyles(ownerId)
      clearMountedMetaSheets(ownerId)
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
    removeOwnedPluginStyles(normalized)
    clearMountedMetaSheets(normalized)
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
    ctx.effect(() => () => themeBridge.releaseOwner(ownerId))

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
      ['theme', themeBridge.forOwner(ownerId)],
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
      if (typeof name === 'string' && name.startsWith('remote.')) {
        const ns = name.slice('remote.'.length)
        if (ns === '' || ns === '__proto__' || Object.hasOwn(Object.prototype, ns)) return undefined
        return remote[ns]
      }
      if (typeof name === 'string' && name.startsWith('uiSession.')) {
        const prop = name.slice('uiSession.'.length)
        if (prop === '' || prop === '__proto__' || Object.hasOwn(Object.prototype, prop)) return undefined
        const direct = ctx.get?.(name) ?? runtime?.get?.(name)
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
      get 'uiSession.sessionStatus'() { return resolveService('uiSession.sessionStatus') },
      get 'uiSession.pendingInteractions'() { return resolveService('uiSession.pendingInteractions') },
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
        if (typeof fn !== 'function') return { dispose: () => {} }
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
        const applyFn = resolvePluginApply(subPlugin)
        if (!applyFn) return { dispose: () => {} }
        const result = runIsolated('plugin', applyFn, dshCtx, subConfig)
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
    const unwatchTheme = themeBridge.watch(ownerId, next => dshCtx.emit('theme/change', next))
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
    const applyFn = resolvePluginApply(mod)
    if (!applyFn) {
      throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
    }

    return (ctx) => {
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => () => {
        removeOwnedPluginStyles(ownerId)
        clearMountedMetaSheets(ownerId)
      })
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

function resolvePluginApply(mod) {
  if (typeof mod === 'function') return mod
  if (mod && typeof mod === 'object') {
    if (typeof mod.apply === 'function') return mod.apply
    if (typeof mod.default === 'function') return mod.default
    if (mod.default && typeof mod.default === 'object' && typeof mod.default.apply === 'function') {
      return mod.default.apply
    }
  }
  return null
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
