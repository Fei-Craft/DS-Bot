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
import { createDshConnectionRpc, createDshRemote } from './dsh-client-remote.js'
import { createDshConversationService, createDshConfigFormsService, createDshWorkspaceService } from './dsh-compat-services.js'

export { createDshConnectionRpc, createDshRemote }

const CLIENT_CHUNK_RE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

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

function createThemeBridge(doc = typeof document !== 'undefined' ? document : null) {
  const readMode = () => (doc?.body?.hasAttribute?.('data-ds-dark-theme') ? 'dark' : 'light')
  const mode = createStaticObservable(readMode())
  let observer = null
  if (doc?.body && typeof globalThis.MutationObserver === 'function') {
    observer = new globalThis.MutationObserver(() => { mode.set(readMode()) })
    observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  }
  return {
    service: {
      mode,
      getSnapshot: mode.getSnapshot,
      subscribe: mode.subscribe,
    },
    dispose() {
      observer?.disconnect()
      observer = null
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

  // Native DSH registries and config forms are owned by the calling plugin's
  // Cordis fiber. Bind disposers to that fiber per plugin so unloading a
  // third-party plugin releases its registrations and cannot poison reloads.
  // Inside an inject callback, bind them to that activation instead so a
  // dependency change tears down everything installed by the previous run.
  let activeInjectionScope = null
  const trackDisposer = (ctx, dispose) => {
    if (typeof dispose !== 'function') return () => {}
    if (activeInjectionScope?.active) return activeInjectionScope.register(dispose)
    ctx.effect(() => dispose)
    return dispose
  }

  const withOverrides = (target, overrides) => new Proxy(Object.create(Object.getPrototypeOf(target)), {
    get(_shell, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property]
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    has(_shell, property) {
      return Object.hasOwn(overrides, property) || Reflect.has(target, property)
    },
    ownKeys() {
      return [...new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(overrides)])]
    },
    getOwnPropertyDescriptor(_shell, property) {
      if (Object.hasOwn(overrides, property)) {
        return { value: overrides[property], writable: true, enumerable: true, configurable: true }
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(target, property)
      if (!descriptor) return undefined
      return {
        ...descriptor,
        configurable: true,
        ...('writable' in descriptor ? { writable: true } : {}),
      }
    },
  })

  const inertConfigSnapshot = Object.freeze({
    status: 'unavailable',
    value: undefined,
    base: undefined,
    user: undefined,
    revision: undefined,
    writable: false,
    error: 'Plugin context is disposed',
  })
  const inertConfigForm = Object.freeze({
    getSnapshot: () => inertConfigSnapshot,
    subscribe: () => () => {},
    retry: () => Promise.resolve(),
    mutate: () => Promise.resolve(false),
    set: () => Promise.resolve(false),
    unset: () => Promise.resolve(false),
    dispose: () => Promise.resolve(),
  })

  const bindConversationService = (ctx, service, isActive) => {
    const overrides = Object.create(null)
    for (const key of ['views', 'events', 'groups', 'interactions', 'userText']) {
      const registry = service[key]
      const registryOverrides = Object.create(null)
      for (const method of ['register', 'registerFallback', 'subscribe']) {
        if (typeof registry?.[method] !== 'function') continue
        registryOverrides[method] = (...args) => {
          if (!isActive()) return () => {}
          return trackDisposer(ctx, registry[method](...args))
        }
      }
      overrides[key] = withOverrides(registry, registryOverrides)
    }
    return withOverrides(service, overrides)
  }

  const bindWorkspaceService = (ctx, service, isActive) => {
    const overrides = Object.create(null)
    overrides.openSession = (...args) => {
      if (!isActive()) return
      return service.openSession(...args)
    }
    overrides.whenAccess = (...args) => {
      if (!isActive()) return () => {}
      return trackDisposer(ctx, service.whenAccess(...args))
    }
    return withOverrides(service, overrides)
  }

  const bindConfigFormsService = (ctx, service, isActive) => {
    const forms = new Map()
    const overrides = Object.create(null)
    overrides.describe = () => {
      const face = service.describe()
      return withOverrides(face, {
        subscribe: (listener) => isActive()
          ? trackDisposer(ctx, face.subscribe(listener))
          : () => {},
      })
    }
    const getBoundForm = (id) => {
      if (!isActive()) return inertConfigForm
      let form = forms.get(id)
      if (!form) {
        const raw = service.get(id)
        let disposing
        const wrapped = withOverrides(raw, {
          dispose: (...args) => {
            if (forms.get(id) === wrapped) forms.delete(id)
            if (disposing) return disposing
            disposing = raw.dispose(...args)
            return disposing
          },
        })
        forms.set(id, wrapped)
        if (typeof raw.dispose === 'function') ctx.effect(() => () => { void wrapped.dispose() })
        form = wrapped
      }
      return form
    }
    overrides.get = getBoundForm
    overrides.whileServed = (namespaces, register) => {
      if (!isActive()) return () => {}
      return trackDisposer(ctx, service.whileServed(namespaces, register))
    }
    const rawDeveloperTools = service.developerTools
    if (rawDeveloperTools?.enabled) {
      // The raw helper owns an untracked singleton form. Back the enabled flag
      // with this plugin's bound ui-settings form instead so unloading releases
      // its mirror subscription and lets periodic refresh stop.
      let developerForm
      const developerFormOf = () => {
        developerForm ??= getBoundForm('ui-settings')
        return developerForm
      }
      const developerOverrides = Object.create(null)
      const enabledOverrides = Object.create(null)
      enabledOverrides.getSnapshot = () => {
        if (!isActive()) return undefined
        const snapshot = developerFormOf().getSnapshot()
        return snapshot.status === 'ready' && typeof snapshot.value?.enabled === 'boolean'
          ? snapshot.value.enabled
          : undefined
      }
      enabledOverrides.subscribe = (listener) => {
        if (!isActive() || typeof listener !== 'function') return () => {}
        const form = developerFormOf()
        let previous = enabledOverrides.getSnapshot()
        return trackDisposer(ctx, form.subscribe(() => {
          const next = enabledOverrides.getSnapshot()
          if (next === previous) return
          previous = next
          listener()
        }))
      }
      developerOverrides.enabled = withOverrides(rawDeveloperTools.enabled, enabledOverrides)
      developerOverrides.setEnabled = async (enabled) => {
        if (!isActive()) throw Object.assign(new Error('Plugin context is disposed'), { code: 'DSBOT_DISPOSED' })
        if (!await developerFormOf().set('enabled', Boolean(enabled))) {
          throw new Error('Developer tools preference was not saved')
        }
      }
      overrides.developerTools = withOverrides(rawDeveloperTools, developerOverrides)
    }
    return withOverrides(service, overrides)
  }

  const createDshContext = (ctx, runtime, ownerId) => {
    let fiberActive = true
    ctx.effect(() => () => { fiberActive = false })
    const isActive = () => fiberActive
    const rpc = createDshConnectionRpc(fetchImpl)
    const connectionState = createStaticObservable('connected')
    const connection = {
      rpc,
      state: connectionState,
      on: () => () => {},
    }
    const remote = createDshRemote(rpc)
    const themeBridge = createThemeBridge()
    ctx.effect(() => () => themeBridge.dispose())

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
    // DSH native client services plugins commonly inject. Host-provided runtime
    // services (real desktop session navigation/settings) win; these local
    // fallback factories are only instantiated when a plugin actually resolves
    // a service the host has not supplied.
    const compatFactories = new Map([
      ['uiConversation', () => createDshConversationService()],
      ['uiWorkspace', () => createDshWorkspaceService({})],
      ['configForms', () => createDshConfigFormsService()],
    ])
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

    const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor', 'caller', 'callee', 'arguments'])
    const isUnsafeKey = key => typeof key !== 'string'
      || key === ''
      || unsafeKeys.has(key)
      || Object.hasOwn(Object.prototype, key)
    const safeGet = (source, name) => {
      try {
        return source?.get?.(name)
      } catch {
        return undefined
      }
    }
    const resolveLayout = () => safeGet(runtime, 'layout') ?? safeGet(ctx, 'layout') ?? fallbackLayout
    const scopedCompat = new Map()

    const resolveService = (name) => {
      if (name === 'layout') return resolveLayout()
      if (localServices.has(name)) return localServices.get(name)
      if (typeof name === 'string' && compatFactories.has(name)) {
        if (scopedCompat.has(name)) return scopedCompat.get(name)
        const raw = safeGet(ctx, name) ?? safeGet(runtime, name) ?? compatFactories.get(name)()
        if (!raw || typeof raw !== 'object') return raw
        const bound = name === 'uiConversation'
          ? bindConversationService(ctx, raw, isActive)
          : (name === 'uiWorkspace' ? bindWorkspaceService(ctx, raw, isActive) : bindConfigFormsService(ctx, raw, isActive))
        scopedCompat.set(name, bound)
        return bound
      }
      if (typeof name === 'string' && name.startsWith('remote.')) {
        const ns = name.slice('remote.'.length)
        if (isUnsafeKey(ns)) return undefined
        return remote[ns]
      }
      if (typeof name === 'string' && name.startsWith('uiSession.')) {
        const prop = name.slice('uiSession.'.length)
        if (isUnsafeKey(prop)) return undefined
        const direct = safeGet(ctx, name) ?? safeGet(runtime, name)
        if (direct !== undefined) return direct
        const sessionService = resolveService('uiSession')
        if (sessionService && typeof sessionService === 'object' && Object.hasOwn(sessionService, prop)) {
          try { return sessionService[prop] } catch { return undefined }
        }
        return undefined
      }
      if (typeof name === 'string' && name.includes('.')) {
        const direct = safeGet(ctx, name) ?? safeGet(runtime, name)
        if (direct !== undefined) return direct
        const [base, ...rest] = name.split('.')
        let value = resolveService(base)
        for (const key of rest) {
          if (value == null || isUnsafeKey(key)) return undefined
          try { value = value[key] } catch { return undefined }
        }
        return value
      }
      return safeGet(ctx, name) ?? safeGet(runtime, name)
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

    const reportInjectionCleanupError = (error) => {
      console.error(`ds-bot: third-party plugin "${ownerId}" (inject cleanup) failed`, error)
      noteClientError?.(`dsh-plugin:${ownerId}:inject-cleanup`, error)
    }
    const reportInjectionRunError = (error) => {
      console.error(`ds-bot: third-party plugin "${ownerId}" (inject) failed`, error)
      noteClientError?.(`dsh-plugin:${ownerId}:inject`, error)
    }

    const createInjectionScope = () => {
      let active = true
      const cleanups = []
      const invokeCleanup = (cleanup) => {
        try {
          const result = cleanup()
          if (result && typeof result.then === 'function') {
            Promise.resolve(result).catch(reportInjectionCleanupError)
          }
        } catch (error) {
          reportInjectionCleanupError(error)
        }
      }
      const register = (dispose) => {
        if (typeof dispose !== 'function') return () => {}
        if (!active) {
          // A callback may provide a service that synchronously replaces one of
          // its own dependencies. Never leak cleanup from that stale activation.
          invokeCleanup(dispose)
          return () => {}
        }
        let ran = false
        const once = () => {
          if (ran) return
          ran = true
          const index = cleanups.indexOf(once)
          if (index >= 0) cleanups.splice(index, 1)
          invokeCleanup(dispose)
        }
        cleanups.push(once)
        return once
      }
      return {
        get active() { return active },
        register,
        effect: (fn) => {
          if (!active || typeof fn !== 'function') return () => {}
          return register(fn())
        },
        dispose: () => {
          if (!active) return
          active = false
          for (const cleanup of cleanups.slice().reverse()) cleanup()
          cleanups.length = 0
        },
      }
    }

    function createInjectionFacade(scope) {
      const lifecycle = withOverrides(dshCtx, {
        effect: (fn, label) => scope.effect(fn, label),
        provide: (name, value) => scope.active ? scope.register(dshCtx.provide(name, value)) : () => {},
        inject: (deps, callback) => scope.active
          ? createInjectionHandle(deps, callback, scope)
          : { dispose: () => {} },
        on: (event, listener) => scope.active ? scope.register(dshCtx.on(event, listener)) : () => {},
        once: (event, listener) => scope.active ? scope.register(dshCtx.once(event, listener)) : () => {},
      })
      // Cordis exposes every injected service as a context property, including
      // namespaced names such as ctx["acme.service"]. Keep the fixed getters
      // above, but resolve unknown property reads through the same bridge.
      return new Proxy(lifecycle, {
        get(target, property, receiver) {
          if (typeof property === 'string' && !Reflect.has(target, property)) return resolveService(property)
          return Reflect.get(target, property, receiver)
        },
        has(target, property) {
          return Reflect.has(target, property) || (typeof property === 'string' && resolveService(property) !== undefined)
        },
      })
    }

    const injectionWatchers = new Set()
    const notifyInjectionWatchers = (name) => {
      if (!fiberActive) return
      for (const watcher of Array.from(injectionWatchers)) watcher.notify(name)
    }
    let observesRuntimeServices = false
    if (typeof runtime?.subscribeServices === 'function') {
      let unsubscribe = null
      unsubscribe = runtime.subscribeServices((name) => { notifyInjectionWatchers(name) })
      if (typeof unsubscribe === 'function') {
        observesRuntimeServices = true
        ctx.effect(() => () => { unsubscribe?.(); unsubscribe = null })
      }
    }

    function createInjectionHandle(deps, callback, parentScope = null) {
      const fn = typeof deps === 'function' ? deps : callback
      if (typeof fn !== 'function') return { dispose: () => {} }
      const names = typeof deps === 'string'
        ? (deps === '' ? [] : [deps])
        : (Array.isArray(deps)
            ? [...new Set(deps.filter(name => typeof name === 'string' && name !== ''))]
            : (deps && typeof deps === 'object' ? Object.keys(deps).filter(name => name !== '') : []))
      const serviceAvailable = name => localServices.has(name) || resolveService(name) !== undefined
      const isAffected = (name) => typeof name !== 'string' || name === ''
        || names.some(dep => dep === name || dep.startsWith(`${name}.`))
      let activeRun = null
      let disposed = false

      const stopActiveRun = () => {
        if (!activeRun) return
        const run = activeRun
        activeRun = null
        run.scope.dispose()
      }
      const startRun = (values) => {
        const scope = createInjectionScope()
        const run = { values, scope }
        activeRun = run
        const facade = createInjectionFacade(scope)
        const previousScope = activeInjectionScope
        activeInjectionScope = scope
        let result
        try {
          result = runIsolated('inject', fn, facade)
        } finally {
          activeInjectionScope = previousScope
        }
        const installCleanup = (resolved) => {
          if (typeof resolved === 'function') scope.register(resolved)
          else if (resolved && typeof resolved.dispose === 'function') scope.register(() => resolved.dispose())
        }
        if (result && typeof result.then === 'function') {
          Promise.resolve(result).then(installCleanup, reportInjectionRunError)
        } else {
          installCleanup(result)
        }
      }
      const watcher = {
        notify(name) {
          if (disposed || !fiberActive || !isAffected(name)) return
          if (!names.every(serviceAvailable)) {
            stopActiveRun()
            return
          }
          // A new provision token may carry the same value as the previous one.
          // Tear down and rerun just like a Cordis fiber whose dependency uid changed.
          stopActiveRun()
          startRun(names.map(resolveService))
        },
      }
      const dispose = () => {
        if (disposed) return
        disposed = true
        injectionWatchers.delete(watcher)
        stopActiveRun()
      }
      injectionWatchers.add(watcher)
      if (parentScope) parentScope.register(dispose)
      else ctx.effect(() => dispose)
      if (!disposed && fiberActive && names.every(serviceAvailable)) {
        startRun(names.map(resolveService))
      }
      return { dispose }
    }

    let dshCtx
    dshCtx = {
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
      get 'uiSession.sessionStatus'() { return resolveService('uiSession.sessionStatus') },
      get 'uiSession.pendingInteractions'() { return resolveService('uiSession.pendingInteractions') },
      get sessions() { return resolveService('sessions') },
      get workspaces() { return resolveService('workspaces') },
      get uiConversation() { return resolveService('uiConversation') },
      get uiWorkspace() { return resolveService('uiWorkspace') },
      get configForms() { return resolveService('configForms') },
      get roster() { return resolveService('roster') },
      get botAvatar() { return resolveService('botAvatar') },
      logger,
      get: resolveService,
      has: (name) => resolveService(name) !== undefined,
      provide: (name, value) => {
        localServices.set(name, value)
        const disposeRuntime = ctx.provide?.(name, value)
        if (!observesRuntimeServices) notifyInjectionWatchers(name)
        return ctx.effect(() => () => {
          if (localServices.get(name) === value) localServices.delete(name)
          disposeRuntime?.()
          if (!observesRuntimeServices) notifyInjectionWatchers(name)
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
        return createInjectionHandle(deps, callback)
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
