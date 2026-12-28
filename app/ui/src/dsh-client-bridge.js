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
import { effectiveBackground, onSafeAppearance, safeAppearance } from '../../../ds-bot/src/client/appearance.js'
import { accentIn, allThemes, registry as themeRegistry, surfaceVars, themesOf, themeVars } from '../../../ds-bot/src/client/themes.js'
import { fontStack, readAppearance, SURFACE } from '../../../ds-bot/src/shared/appearance.js'
import { getAppLocale } from './locale.js'
import * as OwnPrimitives from './primitives.js'

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/
const CHANNEL_RE = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_RE = /^[A-Za-z0-9_$.-]+$/

const DSH_TOKEN_BRIDGE_CSS = `
html body {
  --dsw-font-family: var(--bt-font, system-ui, -apple-system, sans-serif);
  --dsw-font-markdown-code-font-family: var(--bt-mono, ui-monospace, SFMono-Regular, monospace);
  --dsw-font-xs-13: calc(13px * var(--bt-fs, 1));
  --dsw-font-markdown-base: var(--bt-content-fs, 14px);
  --dsw-font-markdown-base-strong: 600;
  --dsw-font-markdown-code: calc(13px * var(--bt-fs, 1));
  --dsw-font-markdown-code-block: calc(13px * var(--bt-fs, 1));
  --dsw-font-markdown-h1: calc(20px * var(--bt-fs, 1));
  --dsw-font-markdown-h2: calc(17px * var(--bt-fs, 1));
  --dsw-font-markdown-h3: calc(15px * var(--bt-fs, 1));
  --dsw-font-markdown-h4: var(--bt-content-fs, 14px);
  --dsw-font-markdown-table: calc(13px * var(--bt-fs, 1));
  --dsw-font-markdown-table-head: calc(13px * var(--bt-fs, 1));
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
  let closed = false
  return {
    getSnapshot: () => value,
    subscribe: (listener) => {
      if (closed || typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (closed || Object.is(value, next)) return
      value = next
      for (const listener of Array.from(listeners)) {
        if (closed || !listeners.has(listener)) continue
        try { listener() } catch { /* ignore */ }
      }
    },
    dispose(finalValue) {
      if (closed) return
      if (arguments.length > 0) value = finalValue
      closed = true
      listeners.clear()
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

const EMPTY_TOKENS = Object.freeze({})
const BUILTIN_THEME_DEFS = Object.freeze([
  Object.freeze({ id: 'light', colorScheme: 'light', tokens: EMPTY_TOKENS }),
  Object.freeze({ id: 'dark', colorScheme: 'dark', tokens: EMPTY_TOKENS }),
])
const DEFAULT_FONT_SIZES = Object.freeze({ text: 14, code: 11, terminal: 13 })
const DEFAULT_FONT_FAMILIES = Object.freeze({ text: '', code: '', terminal: '' })
const THEME_HEX = /^#[0-9a-f]{6}$/i
const DANGER_LIGHT = '#e02135'
const DANGER_DARK = '#ff6b72'
const SUCCESS_COLOR = '#16a34a'
const SKIN_MAIN_RE = /--bt-skin-main:([^;]+)/
const SKIN_SIDEBAR_RE = /--bt-skin-sidebar:([^;]+)/
const SKIN_CARD_RE = /--bt-skin-card:([^;]+)/

const readDomMode = doc => (doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light')

const readDomPreference = (doc, currentMode) => {
  const raw = doc?.documentElement?.dataset?.dsThemeSource
    ?? doc?.documentElement?.getAttribute?.('data-ds-theme-source')
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : currentMode
}

const observeThemeDocument = (doc, callback) => {
  if (typeof globalThis.MutationObserver !== 'function' || (!doc?.body && !doc?.documentElement)) return null
  const observer = new globalThis.MutationObserver(callback)
  if (doc?.body && doc.body === doc.documentElement) {
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'data-ds-theme-source'] })
  } else {
    if (doc?.body) observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    if (doc?.documentElement) observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  }
  return observer
}

const clampThemeInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

// DSH FONT_SIZE_SPECS validates integer px (`z.number().step(1)`) across text 10..22,
// code 10..16, and terminal 10..20.
function deriveFontSizes(appearance) {
  const text = clampThemeInt(appearance.fontSize, 10, 22, 14)
  if (text === 14) return DEFAULT_FONT_SIZES
  return Object.freeze({
    text,
    code: clampThemeInt((11 * text) / 14, 10, 16, 11),
    terminal: clampThemeInt((13 * text) / 14, 10, 20, 13),
  })
}

function deriveFontFamilies(appearance) {
  const text = appearance.uiFont ? fontStack(appearance.uiFont) : ''
  const code = appearance.codeFont ? fontStack(appearance.codeFont) : ''
  if (!text && !code) return DEFAULT_FONT_FAMILIES
  return Object.freeze({ text, code, terminal: code })
}

function resolveSurfaceColors(modeColors, paintedBg) {
  if (!paintedBg) return { main: modeColors.bg, sidebar: modeColors.sidebar, card: modeColors.card }
  const css = surfaceVars(modeColors, (paintedBg.surface ?? SURFACE.initial) / 100)
  return {
    main: SKIN_MAIN_RE.exec(css)?.[1] ?? modeColors.bg,
    sidebar: SKIN_SIDEBAR_RE.exec(css)?.[1] ?? modeColors.sidebar,
    card: SKIN_CARD_RE.exec(css)?.[1] ?? modeColors.card,
  }
}

function deriveDshTokens(modeColors, dark, accent, paintedBg) {
  const v = themeVars(modeColors, dark, accent)
  const surfaces = resolveSurfaceColors(modeColors, paintedBg)
  return Object.freeze({
    '--dsw-alias-bg-base': surfaces.main,
    '--dsw-alias-bg-layer-1': surfaces.sidebar,
    '--dsw-alias-bg-layer-2': surfaces.card,
    '--dsw-alias-bg-layer-3': v['--bt-hover'],
    '--dsw-alias-bg-layer-4': v['--bt-active'],
    '--dsw-alias-bg-overlay': surfaces.card,
    '--dsw-alias-border-l1': v['--bt-line'],
    '--dsw-alias-border-l2': v['--bt-line-2'],
    '--dsw-alias-brand-primary': v['--bt-accent'],
    '--dsw-alias-link': v['--bt-accent'],
    '--dsw-alias-label-primary': v['--bt-ink'],
    '--dsw-alias-label-secondary': v['--bt-ink-2'],
    '--dsw-alias-label-tertiary': v['--bt-ink-3'],
    '--dsw-alias-state-business-primary': v['--bt-accent'],
    '--dsw-alias-state-error-primary': dark ? DANGER_DARK : DANGER_LIGHT,
    '--dsw-alias-state-idle-primary': v['--bt-ink-3'],
    '--dsw-alias-state-success-primary': SUCCESS_COLOR,
    '--dsw-alias-state-warn-primary': v['--bt-warn'],
    '--dsw-specific-sidebar-fill': surfaces.sidebar,
    '--dsw-specific-input-major': surfaces.card,
  })
}

const isValidThemeColors = mode => Boolean(
  mode && typeof mode === 'object' && THEME_HEX.test(mode.bg) && THEME_HEX.test(mode.sidebar)
  && THEME_HEX.test(mode.bubble) && THEME_HEX.test(mode.card) && THEME_HEX.test(mode.text)
  && THEME_HEX.test(mode.user) && THEME_HEX.test(mode.userText) && THEME_HEX.test(mode.accent),
)

const shallowEqual = (a, b) => {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.hasOwn(b, k) || !Object.is(a[k], b[k])) return false
  }
  return true
}

const themeDefEqual = (a, b) => (
  a === b || (Boolean(a && b) && a.id === b.id && a.colorScheme === b.colorScheme && shallowEqual(a.tokens, b.tokens))
)

const themesEqual = (a, b) => {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!themeDefEqual(a[i], b[i])) return false
  }
  return true
}

const themeSnapshotEqual = (a, b) => Boolean(a && b)
  && a.preference === b.preference
  && shallowEqual(a.fontSizes, b.fontSizes)
  && shallowEqual(a.fontFamilies, b.fontFamilies)
  && themeDefEqual(a.active, b.active)
  && themesEqual(a.themes, b.themes)

function buildFullThemeSnapshotState(currentMode, preference, prefs, safe) {
  if (!prefs || typeof prefs !== 'object') {
    return {
      preference,
      fontSizes: DEFAULT_FONT_SIZES,
      fontFamilies: DEFAULT_FONT_FAMILIES,
      active: BUILTIN_THEME_DEFS[currentMode === 'dark' ? 1 : 0],
      themes: BUILTIN_THEME_DEFS,
    }
  }
  const dark = currentMode === 'dark'
  const appearance = readAppearance(prefs.appearance)
  const shownBg = effectiveBackground(appearance, undefined, safe)
  const paintedBg = shownBg && (shownBg.kind === 'color' || shownBg.kind === 'gradient') ? shownBg : null
  // Preserve case so `darkAccent()` matches uppercase preset hexes in `INKS`.
  const accent = typeof prefs.accent === 'string' && THEME_HEX.test(prefs.accent)
    ? prefs.accent
    : undefined
  const themes = themesOf(prefs)
  const wantedId = typeof prefs.theme === 'string' && Object.hasOwn(themes, prefs.theme) ? prefs.theme : 'deepseek'
  const list = []
  let active = null
  for (const [id, def] of Object.entries(themes)) {
    if (id === 'system' || !isValidThemeColors(def?.[currentMode])) continue
    const entry = Object.freeze({
      id,
      colorScheme: currentMode,
      tokens: deriveDshTokens(def[currentMode], dark, accentIn(def, currentMode, accent), paintedBg),
    })
    list.push(entry)
    if (id === wantedId) active = entry
  }
  if (!active) {
    const fallbackTheme = allThemes().deepseek
    if (isValidThemeColors(fallbackTheme?.[currentMode])) {
      active = Object.freeze({
        id: 'deepseek',
        colorScheme: currentMode,
        tokens: deriveDshTokens(fallbackTheme[currentMode], dark, accentIn(fallbackTheme, currentMode, accent), paintedBg),
      })
      if (!list.some(item => item.id === 'deepseek')) list.push(active)
    }
  }
  if (!active) active = list[0] ?? BUILTIN_THEME_DEFS[dark ? 1 : 0]
  return {
    preference,
    fontSizes: deriveFontSizes(appearance),
    fontFamilies: deriveFontFamilies(appearance),
    active,
    themes: list.length > 0 ? Object.freeze(list) : BUILTIN_THEME_DEFS,
  }
}

function createThemeBridge(doc = undefined, onChange = null, hostPrefsSource = null) {
  const globalDoc = typeof document !== 'undefined' ? document : null
  const targetDoc = doc === undefined ? globalDoc : doc
  const prefsSource = hostPrefsSource && typeof hostPrefsSource.getSnapshot === 'function'
    ? hostPrefsSource
    : null

  const readState = () => {
    const nextMode = readDomMode(targetDoc)
    const nextPref = readDomPreference(targetDoc, nextMode)
    const nextPrefs = prefsSource ? (prefsSource.getSnapshot() ?? null) : null
    const nextReg = prefsSource ? themeRegistry.getSnapshot() : 0
    const nextSafe = prefsSource ? safeAppearance() : false
    return { nextMode, nextPref, nextPrefs, nextReg, nextSafe }
  }

  const initial = readState()
  let currentMode = initial.nextMode
  let currentPreference = initial.nextPref
  let lastMode = initial.nextMode
  let lastPref = initial.nextPref
  let lastPrefs = initial.nextPrefs
  let lastReg = initial.nextReg
  let lastSafe = initial.nextSafe
  let revision = 0
  let disposed = false
  let dispatching = false
  let pendingSync = false
  const buildSnapshot = state => Object.freeze({ ...state, revision })

  // Keep a referentially stable snapshot between theme/appearance changes so React
  // `useSyncExternalStore` consumers (e.g. `() => ctx.theme.getTheme()`) do not loop.
  let snapshot = buildSnapshot(buildFullThemeSnapshotState(currentMode, currentPreference, lastPrefs, lastSafe))
  let notifiedRevision = revision
  const mode = createStaticObservable(currentMode)

  const refresh = () => {
    const { nextMode, nextPref, nextPrefs, nextReg, nextSafe } = readState()
    if (
      nextMode === lastMode
      && nextPref === lastPref
      && Object.is(nextPrefs, lastPrefs)
      && nextReg === lastReg
      && nextSafe === lastSafe
    ) {
      return false
    }
    lastMode = nextMode
    lastPref = nextPref
    lastPrefs = nextPrefs
    lastReg = nextReg
    lastSafe = nextSafe
    const nextState = buildFullThemeSnapshotState(nextMode, nextPref, nextPrefs, nextSafe)
    if (themeSnapshotEqual(snapshot, nextState)) return false
    currentMode = nextMode
    currentPreference = nextPref
    revision += 1
    snapshot = buildSnapshot(nextState)
    return true
  }

  const sync = () => {
    if (disposed) return
    if (dispatching) {
      pendingSync = true
      return
    }
    dispatching = true
    try {
      do {
        pendingSync = false
        refresh()
        // Capture the batch state before notifying listeners so a re-entrant DOM
        // mutation, hostPrefs update, or eager getTheme() read cannot consume this
        // batch's revision, reorder deliveries, or skip the follow-up update.
        const batchMode = currentMode
        const batchSnapshot = snapshot
        mode.set(batchMode)
        if (!disposed && notifiedRevision < batchSnapshot.revision) {
          notifiedRevision = batchSnapshot.revision
          onChange?.(batchSnapshot)
        }
      } while (pendingSync && !disposed)
    } finally {
      dispatching = false
    }
  }

  const getTheme = () => {
    if (!disposed) refresh()
    return snapshot
  }

  let observer = observeThemeDocument(targetDoc, sync)
  let unsubscribePrefs = prefsSource?.subscribe ? prefsSource.subscribe(sync) : null
  let unsubscribeRegistry = prefsSource ? themeRegistry.subscribe(sync) : null
  let unsubscribeSafe = prefsSource ? onSafeAppearance(sync) : null

  const hasObserver = observer !== null
  // Without MutationObserver DOM mutations have no sync() push path, so keep polling
  // getters consistent lazily without invoking subscriber callbacks during a getter read.
  // Reactive DOM subscribe / theme/change notifications still require MutationObserver;
  // hostPrefs, registry, and safe-appearance updates continue to push through sync().
  const modeService = hasObserver
    ? mode
    : {
        getSnapshot: () => {
          if (!disposed) refresh()
          return currentMode
        },
        subscribe: mode.subscribe,
      }

  return {
    service: {
      mode: modeService,
      getSnapshot: modeService.getSnapshot,
      subscribe: modeService.subscribe,
      getTheme,
    },
    dispose() {
      disposed = true
      unsubscribePrefs?.()
      unsubscribePrefs = null
      unsubscribeRegistry?.()
      unsubscribeRegistry = null
      unsubscribeSafe?.()
      unsubscribeSafe = null
      observer?.disconnect()
      observer = null
      // Silently align mode's stored value with currentMode so eager getTheme() reads
      // followed by dispose() before MutationObserver fires keep all getters consistent.
      mode.dispose(currentMode)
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

  const createDshContext = (ctx, runtime, ownerId) => {
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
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
    const runIsolated = (label, fn, ...args) => {
      try {
        return fn(...args)
      } catch (error) {
        console.error(`ds-bot: third-party plugin "${ownerId}" (${label}) failed`, error)
        noteClientError?.(`dsh-plugin:${ownerId}:${label}`, error)
        return undefined
      }
    }
    const emit = (event, ...args) => {
      const set = eventBus.get(event)
      if (!set) return
      for (const listener of Array.from(set)) {
        if (!set.has(listener)) continue
        runIsolated(`event:${String(event)}`, listener, ...args)
      }
    }
    const hostPrefsSource = runtime?.get?.('hostPrefs') ?? ctx.get?.('hostPrefs') ?? null
    const themeBridge = createThemeBridge(undefined, (snapshot) => {
      emit('theme/change', snapshot)
    }, hostPrefsSource)
    ctx.effect(() => () => themeBridge.dispose())

    const localServices = new Map([
      ['slots', ctx.slots],
      ['locale', locale],
      ['connection', connection],
      ['remote', remote],
      ['theme', themeBridge.service],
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

    const dshCtx = {
      id: ctx.id,
      slots: ctx.slots,
      locale,
      connection,
      remote,
      theme: themeBridge.service,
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
        return ctx.effect(() => {
          let set = eventBus.get(event)
          if (!set) {
            set = new Set()
            eventBus.set(event, set)
          }
          set.add(listener)
          return () => {
            set.delete(listener)
            if (set.size === 0 && eventBus.get(event) === set) eventBus.delete(event)
          }
        })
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
      emit,
    }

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
