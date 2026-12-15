// Lazy compatibility runtime for standard third-party DSH Web client plugins (`dsh.client`).
// This module is dynamically imported by `ui-plugin-loader.js` ONLY when `/api/ui-plugins/manifest`
// contains a `kind: 'dsh-client'` plugin, keeping zero eager bytes in the desktop first-load bundle.
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as DshClientStore from './dsh-client-store-compat.js'
import * as DshClientUiSlots from '@deepseek-ai/dsh-client-ui-slots'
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

function validateOverrideTokens(sourceId, tokens) {
  if (!tokens || typeof tokens !== 'object') throw new TypeError('overrideTokens: tokens must be an object')
  const validated = {}
  for (const [name, value] of Object.entries(tokens)) {
    if (typeof value === 'string') {
      throw new TypeError(`theme override "${name}" from "${sourceId}" is a bare string — pass { light: ${JSON.stringify(value)}, dark: ${JSON.stringify(value)} } (repeat the value when it is the same in both palettes); a single value goes illegible when the user switches color scheme`)
    }
    if (!value || typeof value !== 'object' || typeof value.light !== 'string' || typeof value.dark !== 'string') {
      throw new TypeError(`theme override "${name}" from "${sourceId}" must map to a { light, dark } pair of strings — one value per color scheme`)
    }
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

// DSH's ThemeRuntime service, over the appearance state DS Bot already paints on
// <html data-ds-theme-source> / <body data-ds-dark-theme>. Snapshots keep one
// identity until the next change so useSyncExternalStore subscribers converge.
// `scope(owner)` hands a plugin a facade whose register/overrideTokens entries are
// tagged with that owner, so unloading one plugin clears only its own entries.
export function createThemeBridge(doc = typeof document !== 'undefined' ? document : null, { iconSymbols = null } = {}) {
  const readScheme = () => (doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light')
  const readSource = () => {
    const source = doc?.documentElement?.dataset?.dsThemeSource
    return source === 'light' || source === 'dark' || source === 'system' ? source : undefined
  }

  let source = readSource()
  let preference = source ?? DSH_DEFAULT_PREFERENCE
  let scheme = readScheme()
  let revision = 0
  let fontSizes = DSH_DEFAULT_FONT_SIZES
  let fontFamilies = Object.freeze({ text: '', code: '', terminal: '' })
  let registeredThemes = []
  let themesRef = Object.freeze([...DSH_BUILTIN_THEMES])
  let overrideSeq = 0
  const overrides = new Map()
  const listeners = new Set()
  const mode = createStaticObservable(scheme)

  const allThemes = () => themesRef
  const hasTheme = (id) => DSH_BUILTIN_THEMES.some((theme) => theme.id === id) || registeredThemes.some((entry) => entry.theme.id === id)

  const rebuildThemesRef = () => {
    themesRef = Object.freeze([...DSH_BUILTIN_THEMES, ...registeredThemes.map((entry) => entry.theme)])
  }

  const resolveActive = () => {
    const resolvedId = preference === 'system' ? scheme : preference
    return allThemes().find((theme) => theme.id === resolvedId) ?? DSH_BUILTIN_THEMES[scheme === 'dark' ? 1 : 0]
  }

  const composeActive = (active) => {
    if (overrides.size === 0) return active
    const tokens = { ...active.tokens }
    for (const layer of [...overrides.values()].sort((a, b) => a.seq - b.seq)) {
      for (const [name, modes] of Object.entries(layer.tokens)) tokens[name] = modes[active.colorScheme]
    }
    return Object.freeze({ ...active, tokens: Object.freeze(tokens) })
  }

  const buildSnapshot = () => Object.freeze({
    preference,
    fontSizes,
    fontFamilies,
    active: composeActive(resolveActive()),
    themes: themesRef,
    revision,
  })

  let snapshot = buildSnapshot()

  // Tokens we last wrote onto <body>; the next applyToDom removes any of these the
  // active theme no longer defines, so a switch to a tokenless theme (or an unload)
  // does not leave stale --dsw-* inline values behind.
  let writtenTokens = new Set()

  // A plugin may switch the real DS Bot appearance (setTheme/setFontSize/setFontFamily).
  // Remember the appearance that was live before the first such change so unloading
  // the plugin restores the user's own setting instead of leaving the plugin's look
  // behind. Single last-writer record: whichever plugin changed it last owns restore.
  let appearance = null
  const ensureAppearance = (owner) => {
    if (appearance === null) {
      appearance = { owner, baseline: { preference, scheme, source, fontSizes, fontFamilies } }
    } else {
      appearance.owner = owner
    }
  }

  // Apply a chosen theme to the real document the way DS Bot's paintMode does,
  // then write the active token set onto <body>. Guarded for the fake documents
  // tests (and headless hosts) hand us. Our own writes match the source/scheme we
  // already stored, so a following observer tick is a no-op.
  const applyToDom = (current) => {
    if (!doc) return
    const body = doc.body
    const root = doc.documentElement
    const chosen = current.preference
    const wantDark = chosen === 'dark' || (chosen !== 'light' && current.active?.colorScheme === 'dark')
    try { body?.toggleAttribute?.('data-ds-dark-theme', wantDark) } catch { /* fake doc */ }
    try {
      const desired = chosen === 'light' || chosen === 'dark' ? chosen : 'system'
      if (root?.dataset) root.dataset.dsThemeSource = desired
      else if (typeof root?.setAttribute === 'function') root.setAttribute('data-ds-theme-source', desired)
    } catch { /* dataset can be read-only on a test doc */ }
    const style = body?.style
    const nextTokens = current.active?.tokens || {}
    const nextNames = new Set(Object.keys(nextTokens))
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

  const publish = () => {
    revision += 1
    snapshot = buildSnapshot()
    mode.set(scheme)
    applyToDom(snapshot)
    for (const listener of Array.from(listeners)) {
      try { listener(snapshot) } catch { /* one subscriber must not break the rest */ }
    }
  }

  // DS Bot's paintMode writes both attributes; a change in either is a new theme state.
  const sync = () => {
    const nextSource = readSource()
    const nextScheme = readScheme()
    const sourceChanged = nextSource !== source
    const schemeChanged = nextScheme !== scheme
    if (!sourceChanged && !schemeChanged) return
    // DS Bot's own paintMode wrote these (a real user change): it wins over any
    // plugin override, so drop the pending restore baseline and follow the DOM.
    if (appearance !== null) appearance = null
    let changed = false
    if (sourceChanged) {
      source = nextSource
      if (nextSource !== undefined) { preference = nextSource; changed = true }
      else if (preference !== 'light' && preference !== 'dark' && preference !== 'system') { preference = DSH_DEFAULT_PREFERENCE; changed = true }
    }
    if (schemeChanged) { scheme = nextScheme; changed = true }
    if (changed) publish()
  }

  let observer = null
  if (typeof globalThis.MutationObserver === 'function' && (doc?.body || doc?.documentElement)) {
    observer = new globalThis.MutationObserver(sync)
    if (doc?.body) observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    if (doc?.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  }

  const setFontSizeWithOwner = (owner, role, px) => {
    const spec = DSH_FONT_SIZE_SPECS[role]
    if (!spec) throw new Error(`unknown font role "${role}"`)
    if (!Number.isInteger(px) || px < spec.min || px > spec.max) throw new Error(`${role} font size ${px} is outside ${spec.min}..${spec.max}`)
    if (fontSizes[role] === px) return
    ensureAppearance(owner)
    fontSizes = Object.freeze({ ...fontSizes, [role]: px })
    publish()
  }

  const setFontFamilyWithOwner = (owner, role, value) => {
    if (!Object.prototype.hasOwnProperty.call(DSH_FONT_FAMILY_FIELDS, role)) throw new Error(`unknown font role "${role}"`)
    const next = normalizeFontFamily(value)
    if (fontFamilies[role] === next) return
    ensureAppearance(owner)
    fontFamilies = Object.freeze({ ...fontFamilies, [role]: next })
    publish()
  }

  const registerWithOwner = (definition, owner) => {
    if (!definition || typeof definition !== 'object') throw new TypeError('theme definition must be an object')
    if (definition.id === 'system') throw new Error('"system" is a preference, not a registrable theme id')
    if (typeof definition.id !== 'string' || !definition.id) throw new Error('theme definition needs a string id')
    if (hasTheme(definition.id)) throw new Error(`theme "${definition.id}" is already registered`)
    const icons = validateThemeIcons(definition.id, definition.icons, iconSymbols)
    const theme = Object.freeze({
      ...definition,
      colorScheme: definition.colorScheme === 'dark' ? 'dark' : 'light',
      tokens: Object.freeze({ ...(definition.tokens || {}) }),
      ...(icons ? { icons } : {}),
    })
    const entry = { theme, owner }
    registeredThemes = [...registeredThemes, entry]
    rebuildThemesRef()
    publish()
    return () => {
      if (!registeredThemes.includes(entry)) return
      registeredThemes = registeredThemes.filter((item) => item !== entry)
      rebuildThemesRef()
      if (preference === definition.id) { preference = DSH_DEFAULT_PREFERENCE; scheme = readScheme() }
      publish()
    }
  }

  const overrideTokensWithOwner = (sourceId, tokens, owner) => {
    if (typeof sourceId !== 'string' || !sourceId) throw new TypeError('overrideTokens: source must be a non-empty string')
    const validated = validateOverrideTokens(sourceId, tokens)
    overrides.delete(sourceId)
    const layer = { seq: overrideSeq++, tokens: validated, owner }
    overrides.set(sourceId, layer)
    publish()
    return () => {
      if (overrides.get(sourceId) !== layer) return
      overrides.delete(sourceId)
      publish()
    }
  }

  const setThemeWithOwner = (owner, id) => {
    if (id !== 'system' && !hasTheme(id)) throw new Error(`theme "${id}" is not registered`)
    const resolvedId = id === 'system' ? scheme : id
    const target = allThemes().find((theme) => theme.id === resolvedId)
    const nextScheme = target?.colorScheme === 'dark' ? 'dark' : (target ? 'light' : scheme)
    if (preference === id && scheme === nextScheme) return
    ensureAppearance(owner)
    preference = id
    scheme = nextScheme
    source = id === 'light' || id === 'dark' ? id : DSH_DEFAULT_PREFERENCE
    publish()
  }

  const service = {
    getTheme: () => snapshot,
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
      if (appearance && appearance.owner === owner) {
        const { baseline } = appearance
        appearance = null
        preference = baseline.preference
        scheme = baseline.scheme
        source = baseline.source
        fontSizes = baseline.fontSizes
        fontFamilies = baseline.fontFamilies
        changed = true
      }
      const removed = registeredThemes.filter((entry) => entry.owner === owner)
      if (removed.length > 0) {
        registeredThemes = registeredThemes.filter((entry) => entry.owner !== owner)
        rebuildThemesRef()
        if (removed.some((entry) => entry.theme.id === preference)) {
          preference = DSH_DEFAULT_PREFERENCE
          scheme = readScheme()
        }
        changed = true
      }
      for (const [sourceId, layer] of Array.from(overrides.entries())) {
        if (layer.owner === owner) { overrides.delete(sourceId); changed = true }
      }
      if (changed) publish()
      return changed
    },
    dispose() {
      observer?.disconnect()
      observer = null
      listeners.clear()
      appearance = null
      writtenTokens = new Set()
    },
  }
}

let cachedPrimitivesPromise = null
async function loadDshPrimitives() {
  if (!cachedPrimitivesPromise) {
    cachedPrimitivesPromise = import('./dsh-client-primitives-entry.js').catch(() => OwnPrimitives)
  }
  return cachedPrimitivesPromise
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
} = {}) {
  const factories = new Map()
  const loadCache = new Map()
  const descriptors = new Map()
  const pendingScripts = new Map()
  const materializing = new Set()

  // One ThemeRuntime for the whole client composition: every plugin's ctx.theme
  // is a facade over this shared instance, so a theme set by one plugin is seen
  // by all of them (and reaches the real document through applyToDom).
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
      const useTheme = () => React.useSyncExternalStore(themeService.subscribe, themeService.getTheme)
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

  const installGlobalLoader = () => {
    const register = (registration) => {
      if (!registration || typeof registration.id !== 'string' || typeof registration.factory !== 'function') {
        throw new TypeError('dsh-bridge: __ModuleLoader__.load requires { id, factory }')
      }
      const ownerId = stripClientSuffix(registration.id)
      if (registration.chunk !== undefined && !CLIENT_CHUNK_RE.test(registration.chunk)) {
        throw new Error(`dsh-bridge: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
      }
      const key = registration.chunk === undefined ? ownerId : `${ownerId}/${registration.chunk}`
      factories.set(key, { factory: registration.factory })
    }
    const existing = targetGlobal.__ModuleLoader__
    if (existing && Array.isArray(existing.pendingQueue)) {
      const queued = existing.pendingQueue.splice(0)
      for (const item of queued) {
        try { register(item) } catch { /* ignore stale queued item */ }
      }
    }
    targetGlobal.__ModuleLoader__ = {
      mode: 'live',
      load: register,
    }
  }

  let seedsPromise = null
  const getSeeds = () => {
    seedsPromise ??= (async () => {
      const primitives = seedOverrides?.['@deepseek-ai/dsh-client-ui-primitives'] ?? await loadDshPrimitives()
      const baseSeeds = new Map([
        ['react', React],
        ['react/jsx-runtime', ReactJsxRuntime],
        ['react-dom', ReactDom],
        ['react-dom/client', ReactDomClient],
        ['@deepseek-ai/cordis', Cordis],
        ['@deepseek-ai/dsh-client-store', DshClientStore],
        ['@deepseek-ai/dsh-client-ui-slots', DshClientUiSlots],
        ['@deepseek-ai/dsh-client-ui-primitives', primitives],
      ])
      if (seedOverrides && typeof seedOverrides === 'object') {
        for (const [key, value] of Object.entries(seedOverrides)) {
          baseSeeds.set(key, value)
        }
      }
      return baseSeeds
    })()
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

  const materialize = (key, ownerId, seeds, inject = null) => {
    const cached = loadCache.get(key)
    if (cached !== undefined) return cached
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
        if (seeds.has(spec)) return seeds.get(spec)
        const normalized = stripClientSuffix(spec)
        if (seeds.has(normalized)) return seeds.get(normalized)
        if (inject?.modules?.has(spec)) return inject.modules.get(spec)
        if (inject?.modules?.has(normalized)) return inject.modules.get(normalized)
        const hit = loadCache.get(normalized)
        if (hit !== undefined) return hit
        if (factories.has(normalized)) {
          // A sibling chunk/subpackage that registered itself via
          // __ModuleLoader__.load is materialized here, attributed to the main
          // plugin so its styles and assets stay scoped to it.
          return materialize(normalized, ownerId, seeds, inject)
        }
        if (inject?.declared?.has(spec) || inject?.declared?.has(normalized)) {
          throw new Error(`dsh-bridge: plugin "${ownerId}" declared inject "${spec}" but DS Bot has no provider for it`)
        }
        throw new Error(`dsh-bridge: require("${spec}") is not available in DS Bot desktop`)
      }
      requireFn.asset = (ref) => resolvePluginAssetUrl(descriptors.get(ownerId), ref)
      requireFn.async = async (spec) => {
        if (typeof spec === 'string' && spec.startsWith('./')) {
          const fileName = spec.slice(2)
          if (!CLIENT_CHUNK_RE.test(fileName)) {
            throw new Error(`dsh-bridge: invalid chunk request ${JSON.stringify(spec)}`)
          }
          const chunkKey = `${ownerId}/${fileName}`
          if (loadCache.has(chunkKey)) return loadCache.get(chunkKey)
          if (!factories.has(chunkKey)) {
            const desc = descriptors.get(ownerId)
            const chunkUrl = resolveChunkUrl(desc, fileName)
            await loadScriptOnce(chunkUrl)
            if (!factories.has(chunkKey)) {
              throw new Error(`dsh-bridge: chunk ${chunkUrl} loaded without registering "${chunkKey}"`)
            }
          }
          return materialize(chunkKey, ownerId, seeds, inject)
        }
        return requireFn(spec)
      }
      const exportsObj = registered.factory(requireFn)
      claimStyles(ownerId, before)
      loadCache.set(key, exportsObj)
      return exportsObj
    } catch (error) {
      claimStyles(ownerId, before)
      removeOwnedPluginStyles(ownerId)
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
    removeOwnedPluginStyles(normalized)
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

    // Map the DSH agent/subagent services onto DS Bot's host "session-subagents"
    // RPC. DS Bot has no full DSH AgentService, so unknown methods fail loudly
    // instead of degrading silently.
    const callSessionSubagents = (payload) => rpc.call('/api', 'session-subagents', payload || {}).then((result) => {
      if (result && result.ok) return result.value
      const message = result?.error?.message || result?.error?.code || 'session-subagents request failed'
      throw new Error(message)
    })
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
    const eventBus = new Map()
    const localServices = new Map([
      ['slots', ctx.slots],
      ['locale', locale],
      ['connection', connection],
      ['remote', remote],
      ['theme', themeScope],
      ['agents', agentsService],
      ['subagents', subagentsService],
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
        return remote[name.slice('remote.'.length)]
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
      get layout() { return resolveLayout() },
      get uiSession() { return resolveService('uiSession') },
      get sessions() { return resolveService('sessions') },
      get workspaces() { return resolveService('workspaces') },
      logger,
      get: resolveService,
      has: (name) => name === 'layout' || localServices.has(name) || Boolean(ctx.has?.(name)),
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

    ctx.effect(() => sharedThemeBridge.service.subscribe((snapshot) => dshCtx.emit('theme/change', snapshot)))

    return dshCtx
  }

  const loadDshClientPlugin = async (descriptor, { url, runtime } = {}) => {
    ensureDshTokenStyles()
    installGlobalLoader()
    const ownerId = stripClientSuffix(descriptor?.packageName || descriptor?.id || '')
    if (!ownerId) throw new Error('dsh-bridge: plugin descriptor is missing packageName')
    descriptors.set(ownerId, descriptor)

    const seeds = await getSeeds()
    const inject = resolveInjectModules(descriptor?.dshInject, ownerId, seeds)
    if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
      const targetUrl = url || descriptor.url
      if (!targetUrl) throw new Error(`dsh-bridge: plugin "${ownerId}" has no bundle URL`)
      await loadScriptOnce(targetUrl)
      if (!factories.has(ownerId) && !loadCache.has(ownerId)) {
        throw new Error(`dsh-bridge: bundle ${targetUrl} loaded without registering "${ownerId}" via __ModuleLoader__.load`)
      }
    }

    const mod = materialize(ownerId, ownerId, seeds, inject)
    const applyFn = resolvePluginApply(mod)
    if (!applyFn) {
      throw new TypeError(`DSH client plugin "${ownerId}" did not export an apply function`)
    }

    return (ctx) => {
      const dshCtx = createDshContext(ctx, runtime, ownerId)
      ctx.effect(() => () => {
        removeOwnedPluginStyles(ownerId)
      })
      return applyFn(dshCtx, {})
    }
  }

  return {
    loadDshClientPlugin,
    invalidate,
    installGlobalLoader,
    themeBridge: sharedThemeBridge,
    dispose() { sharedThemeBridge.dispose() },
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
