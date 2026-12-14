import {
  Component as ReactComponent,
  Fragment,
  createElement as h,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import { memo } from './memo.js'
import { registerUiFenceLanguagesSource } from './fold.js'
import { hasContextProperty, readServiceMember } from './host-service.js'

// Plugin-mode bridge for DSH's `conversation.chat.markdown.fence` HOC slot (#2665).
// Imported only by `dsh-primitives.js` (replaced by `app/ui/src/primitives.js` in the
// standalone desktop app) and `index.js` (plugin entry), so the desktop app bundles
// zero bytes of this module and keeps its own `MarkdownFenceOutlet` path untouched.
export const MARKDOWN_FENCE_SLOT = 'conversation.chat.markdown.fence'

// Built-in DSH chat code/math fence layers: registering them must not disable
// group-chat FOLD_AT folding for long diff/patch/math blocks.
const NON_UI_FENCE_LANGS = new Set(['diff', 'patch', 'math'])

const EMPTY_ENTRIES = Object.freeze([])
const EMPTY_LANG_SET = new Set()
const INACTIVE_STATE = Object.freeze({ active: false, entries: EMPTY_ENTRIES, host: null })
const DEFAULT_CODE_LABELS = Object.freeze({
  copyLabel: 'Copy',
  copiedLabel: 'Copied',
})
const DEFAULT_SCOPE_KEY = Symbol('default-scope')
const NO_DEFAULT_KEY = Symbol('no-default-key')
const MAX_SCOPED_CACHE = 128

const HAS_COMPONENT = (() => {
  if (typeof ReactComponent !== 'function') return false
  try {
    // Reject non-constructable arrow-function proxies (e.g. build-time CSS extraction stubs).
    class Probe extends ReactComponent {}
    return typeof Probe === 'function'
  } catch {
    return false
  }
})()
const BaseComponent = HAS_COMPONENT ? ReactComponent : class {}

const useExternalStore = typeof useSyncExternalStore === 'function'
  ? useSyncExternalStore
  : (_subscribe, getSnapshot) => getSnapshot()
const useStableCallback = typeof useCallback === 'function'
  ? useCallback
  : fn => fn
const useStableMemo = typeof useMemo === 'function'
  ? useMemo
  : fn => fn()
const useStableRef = typeof useRef === 'function'
  ? useRef
  : initial => ({ current: initial })
const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined
const zeroRevision = () => 0
const useNoopDelegate = () => undefined
const ABSENT_SOURCE = Object.freeze({
  subscribe: noopSubscribe,
  getSnapshot: noopSnapshot,
})

const hostStack = []
let activeHost = null
let activeSlotUnsub = null
let hostEpoch = 0
const hostListeners = new Set()

let stateCache = {
  host: null,
  epoch: -1,
  version: -1,
  rawRef: null,
  entries: EMPTY_ENTRIES,
  state: INACTIVE_STATE,
}

let langCache = {
  entries: EMPTY_ENTRIES,
  langs: EMPTY_LANG_SET,
}

// Per-source WeakMap caches (zero per-render `.bind()` churn; GC'd with source).
const observableAdapterCache = new WeakMap()
const observableHookCache = new WeakMap()
const keyedObservableHookCache = new WeakMap()

// Per-LocaleFace WeakMap caches (matches DSH scoped-slots.tsx).
const localeSubscriptionCache = new WeakMap()
const localeSeatCache = new WeakMap()

// Per-service stable resolver caches for standard props hooks.
const projectionResolverCache = new WeakMap()
const retainInfoResolverCache = new WeakMap()
const remoteAccessResolverCache = new WeakMap()
const resourceResolverCache = new WeakMap()

// Monotonic per-entry identity keys for ErrorBoundary remounting (matches DSH entryKeyOf).
let nextEntryKey = 0
const entryKeys = new WeakMap()

function entryKeyOf(entry) {
  if (!entry || (typeof entry !== 'object' && typeof entry !== 'function')) return -1
  let key = entryKeys.get(entry)
  if (key === undefined) {
    key = nextEntryKey++
    entryKeys.set(entry, key)
  }
  return key
}

function lruMapGet(map, key) {
  if (!map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key)
  map.set(key, value)
  return value
}

function lruMapSet(map, key, value, max = MAX_SCOPED_CACHE) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > max) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

function notifyHostListeners() {
  hostEpoch += 1
  for (const listener of Array.from(hostListeners)) listener()
}

function subscribeHost(listener) {
  hostListeners.add(listener)
  return () => { hostListeners.delete(listener) }
}

function clearHostCaches(host) {
  if (!host) return
  host.factoryHandles = new WeakMap()
  host.storeInstances = new WeakMap()
  host.injectCache = new WeakMap()
  host.accessResolvers = new WeakMap()
}

function topLiveHost() {
  while (hostStack.length > 0 && hostStack[hostStack.length - 1].disposed) {
    hostStack.pop()
  }
  return hostStack.length > 0 ? hostStack[hostStack.length - 1] : null
}

function syncActiveHost() {
  const next = topLiveHost()
  if (next === activeHost) return false
  const prevSlotUnsub = activeSlotUnsub
  activeSlotUnsub = null
  activeHost = next
  stateCache = {
    host: null,
    epoch: -1,
    version: -1,
    rawRef: null,
    entries: EMPTY_ENTRIES,
    state: INACTIVE_STATE,
  }
  langCache = {
    entries: EMPTY_ENTRIES,
    langs: EMPTY_LANG_SET,
  }
  try { prevSlotUnsub?.() } catch { /* ignore slot unsubscribe failures */ }
  if (next && next.slots) {
    const onSlotChange = () => {
      if (activeHost === next && !next.disposed) notifyHostListeners()
    }
    try {
      const unsub = typeof next.slots.subscribe === 'function'
        ? next.slots.subscribe(MARKDOWN_FENCE_SLOT, onSlotChange)
        : typeof next.slots.onChange === 'function'
          ? next.slots.onChange(MARKDOWN_FENCE_SLOT, onSlotChange)
          : null
      if (activeHost === next && !next.disposed) {
        activeSlotUnsub = typeof unsub === 'function' ? unsub : null
      } else {
        try { unsub?.() } catch { /* ignore late unsubscribe failures */ }
      }
    } catch {
      activeSlotUnsub = null
    }
  }
  return true
}

function sameEntryArray(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function readRawSlotEntries(slots) {
  if (!slots) return EMPTY_ENTRIES
  try {
    const list = typeof slots.entriesOfSlot === 'function'
      ? slots.entriesOfSlot(MARKDOWN_FENCE_SLOT)
      : typeof slots.entries === 'function'
        ? slots.entries(MARKDOWN_FENCE_SLOT)
        : typeof slots.list === 'function'
          ? slots.list(MARKDOWN_FENCE_SLOT)
          : EMPTY_ENTRIES
    return Array.isArray(list) ? list : EMPTY_ENTRIES
  } catch {
    return EMPTY_ENTRIES
  }
}

function getFenceStateSnapshot() {
  const host = activeHost
  if (!host || host.disposed || !host.slots) return INACTIVE_STATE
  const hasVersion = typeof host.slots.getVersion === 'function'
  const version = hasVersion ? host.slots.getVersion(MARKDOWN_FENCE_SLOT) : -1
  if (
    stateCache.host === host
    && stateCache.epoch === hostEpoch
    && hasVersion
    && stateCache.version === version
  ) {
    return stateCache.state
  }
  const raw = readRawSlotEntries(host.slots)
  if (
    stateCache.host === host
    && stateCache.epoch === hostEpoch
    && (stateCache.rawRef === raw || sameEntryArray(stateCache.entries, raw))
  ) {
    stateCache.version = version
    stateCache.rawRef = raw
    return stateCache.state
  }
  const entries = raw.length === 0 ? EMPTY_ENTRIES : raw
  const nextState = Object.freeze({ active: true, entries, host })
  stateCache = {
    host,
    epoch: hostEpoch,
    version,
    rawRef: raw,
    entries,
    state: nextState,
  }
  return nextState
}

function useFenceState() {
  return useExternalStore(subscribeHost, getFenceStateSnapshot, getFenceStateSnapshot)
}

function entryOptions(entry) {
  return entry && typeof entry === 'object'
    ? (entry.options && typeof entry.options === 'object' ? entry.options : entry)
    : null
}

function normalizedEntryKey(entry) {
  const opts = entryOptions(entry)
  const raw = opts?.key
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().toLowerCase()
  return trimmed === '' ? undefined : trimmed
}

function isRenderableComponent(component) {
  return typeof component === 'function' || (typeof component === 'object' && component !== null)
}

export function getRegisteredUiFenceLanguages() {
  const { active, entries } = getFenceStateSnapshot()
  if (!active || entries.length === 0) return EMPTY_LANG_SET
  if (langCache.entries === entries) return langCache.langs
  const langs = new Set()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (!entry || entry.abdicated === true || !isRenderableComponent(entry.component)) continue
    const key = normalizedEntryKey(entry)
    if (key !== undefined && !NON_UI_FENCE_LANGS.has(key)) langs.add(key)
  }
  const resolved = langs.size === 0 ? EMPTY_LANG_SET : langs
  langCache = { entries, langs: resolved }
  return resolved
}

export function installPluginFenceHost({ ctx, slots, getLocale, sessionStatus, reportError } = {}) {
  const resolvedSlots = slots ?? ctx?.slots
  if (!resolvedSlots) return () => {}
  const host = {
    ctx: ctx ?? null,
    slots: resolvedSlots,
    getLocale: typeof getLocale === 'function'
      ? getLocale
      : () => safeGetService(ctx, 'locale'),
    sessionStatus: sessionStatus ?? null,
    reportError: typeof reportError === 'function' ? reportError : undefined,
    factoryHandles: new WeakMap(),
    storeInstances: new WeakMap(),
    injectCache: new WeakMap(),
    accessResolvers: new WeakMap(),
    disposed: false,
  }
  hostStack.push(host)
  syncActiveHost()
  const unsubLocaleWatch = typeof ctx?.inject === 'function'
    ? (() => {
      try {
        const fiber = ctx.inject(['locale'], (scope) => {
          if (typeof scope?.effect !== 'function') return
          scope.effect(() => {
            if (activeHost === host && !host.disposed) notifyHostListeners()
            return () => {
              if (activeHost === host && !host.disposed) notifyHostListeners()
            }
          }, 'ds-bot: markdown fence locale')
        })
        return typeof fiber?.dispose === 'function' ? () => { fiber.dispose() } : null
      } catch {
        return null
      }
    })()
    : null
  const unsubFold = registerUiFenceLanguagesSource({
    subscribe: subscribeHost,
    getSnapshot: getRegisteredUiFenceLanguages,
  })
  notifyHostListeners()

  return () => {
    if (host.disposed) return
    host.disposed = true
    clearHostCaches(host)
    try { unsubLocaleWatch?.() } catch { /* ignore locale watch disposal failures */ }
    const idx = hostStack.lastIndexOf(host)
    if (idx !== -1) hostStack.splice(idx, 1)
    const hostChanged = syncActiveHost()
    try { unsubFold?.() } catch { /* ignore fold source disposal failures */ }
    if (hostChanged) notifyHostListeners()
  }
}

// Resolve `conversation.chat.markdown.fence` HOC layers following DSH's exact rules:
// 1. Per `(key, id)` cell shadowing (when `id` is defined): lowest numeric `priority` wins,
//    preserving registration order on ties.
// 2. For dispatch `normalizedLang`, exact-key (`key === normalizedLang`) layers replace
//    wildcard (`key === undefined`) layers sharing the same `id`.
// 3. Stable ascending sort by `order` (lowest outermost, highest innermost wrapping fallback).
export function resolveFenceLayers(entries, lang) {
  const normalizedLang = typeof lang === 'string' ? lang.trim().toLowerCase() : ''
  if (!normalizedLang || !Array.isArray(entries) || entries.length === 0) return EMPTY_ENTRIES

  const winners = []
  const byCell = new Map()
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (!entry || entry.abdicated === true || !isRenderableComponent(entry.component)) continue
    const opts = entryOptions(entry)
    const key = normalizedEntryKey(entry)
    const id = opts?.id
    const rawPriority = opts?.priority
    const priority = typeof rawPriority === 'number' && Number.isFinite(rawPriority) ? rawPriority : 0
    if (id === undefined) {
      winners.push({ entry, key, id, opts })
      continue
    }
    const cell = `${key ?? '*'}\0${String(id)}`
    const existing = byCell.get(cell)
    if (!existing) {
      const slot = { entry, key, id, opts, priority, idx: winners.length }
      byCell.set(cell, slot)
      winners.push(slot)
    } else if (priority < existing.priority) {
      existing.entry = entry
      existing.opts = opts
      existing.priority = priority
      winners[existing.idx] = existing
    }
  }

  if (winners.length === 0) return EMPTY_ENTRIES
  const exactIds = new Set()
  for (let i = 0; i < winners.length; i += 1) {
    const w = winners[i]
    if (w.key === normalizedLang && w.id !== undefined) exactIds.add(w.id)
  }

  const matched = []
  for (let i = 0; i < winners.length; i += 1) {
    const w = winners[i]
    if (w.key === normalizedLang || (w.key === undefined && (w.id === undefined || !exactIds.has(w.id)))) {
      matched.push(w)
    }
  }
  if (matched.length === 0) return EMPTY_ENTRIES
  matched.sort((a, b) => {
    const oa = typeof a.opts?.order === 'number' && Number.isFinite(a.opts.order) ? a.opts.order : 0
    const ob = typeof b.opts?.order === 'number' && Number.isFinite(b.opts.order) ? b.opts.order : 0
    return oa - ob
  })
  return matched.map(item => item.entry)
}

function standardHookPropName(name) {
  if (typeof name !== 'string' || name === '') return ''
  return `use${name.charAt(0).toUpperCase()}${name.slice(1)}`
}

function isObservableSource(value) {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof value.subscribe === 'function'
    && typeof value.getSnapshot === 'function'
}

// Per-source cached `{ subscribe, getSnapshot }` closures so `useSyncExternalStore`
// never sees a freshly bound function reference and method-based sources keep `this`.
function getObservableAdapter(source) {
  if (!isObservableSource(source)) return ABSENT_SOURCE
  let adapter = observableAdapterCache.get(source)
  if (!adapter) {
    adapter = {
      subscribe: listener => source.subscribe(listener),
      getSnapshot: () => source.getSnapshot(),
    }
    observableAdapterCache.set(source, adapter)
  }
  return adapter
}

function useObservableSelection(source, selector, equal) {
  const adapter = getObservableAdapter(source)
  const sourceRef = useStableRef(source)
  sourceRef.current = source
  const adapterRef = useStableRef(adapter)
  adapterRef.current = adapter
  const selectorRef = useStableRef(selector)
  selectorRef.current = selector
  const equalRef = useStableRef(equal)
  equalRef.current = equal
  const lastRef = useStableRef({
    has: false,
    source: undefined,
    snap: undefined,
    selector: undefined,
    value: undefined,
  })

  const getSelected = useStableCallback(() => {
    const currentSource = sourceRef.current
    const snap = adapterRef.current.getSnapshot()
    const sel = selectorRef.current
    const prev = lastRef.current
    if (
      prev.has
      && Object.is(prev.source, currentSource)
      && Object.is(prev.snap, snap)
      && Object.is(prev.selector, sel)
    ) {
      return prev.value
    }
    const next = typeof sel === 'function' ? sel(snap) : snap
    const eq = equalRef.current
    if (prev.has && (typeof eq === 'function' ? eq(prev.value, next) : Object.is(prev.value, next))) {
      lastRef.current = { has: true, source: currentSource, snap, selector: sel, value: prev.value }
      return prev.value
    }
    lastRef.current = { has: true, source: currentSource, snap, selector: sel, value: next }
    return next
  }, [])

  return useExternalStore(adapter.subscribe, getSelected, getSelected)
}

function useAbsentObservable(selector, equal) {
  return useObservableSelection(ABSENT_SOURCE, selector, equal)
}

function bindObservableHook(source) {
  if (typeof source === 'function' && !isObservableSource(source)) return source
  if (!isObservableSource(source)) return useAbsentObservable
  let hook = observableHookCache.get(source)
  if (!hook) {
    hook = function useBoundObservable(selector, equal) {
      return useObservableSelection(source, selector, equal)
    }
    observableHookCache.set(source, hook)
  }
  return hook
}

// Matches DSH `bindings.tsx:keyedHookCall`: distinguishes `(key, member)` (string 2nd arg),
// `(key, selector?, equal?)`, and `(selector, equal?)` (with optional `defaultKey`).
function parseKeyedHookCall(defaultKey, keyOrSelector, second, equal) {
  if (typeof keyOrSelector !== 'string') {
    return {
      key: defaultKey,
      member: undefined,
      selector: keyOrSelector,
      equal: second,
    }
  }
  if (typeof second === 'string') {
    return {
      key: keyOrSelector,
      member: second,
      selector: undefined,
      equal: undefined,
    }
  }
  return {
    key: keyOrSelector,
    member: undefined,
    selector: second,
    equal,
  }
}

function useAbsentKeyedObservable(keyOrSelector, second, equal) {
  const call = parseKeyedHookCall(undefined, keyOrSelector, second, equal)
  return useObservableSelection(ABSENT_SOURCE, call.selector, call.equal)
}

function bindKeyedObservableHook(resolver, defaultKey) {
  if (typeof resolver !== 'function') return useAbsentKeyedObservable
  let byDefault = keyedObservableHookCache.get(resolver)
  if (!byDefault) {
    byDefault = new Map()
    keyedObservableHookCache.set(resolver, byDefault)
  }
  const cacheKey = defaultKey ?? NO_DEFAULT_KEY
  let hook = lruMapGet(byDefault, cacheKey)
  if (!hook) {
    hook = function useKeyedBoundObservable(keyOrSelector, second, equal) {
      const call = parseKeyedHookCall(defaultKey, keyOrSelector, second, equal)
      const source = call.key === undefined
        ? undefined
        : call.member === undefined
          ? resolver(call.key)
          : resolver(call.key, call.member)
      return useObservableSelection(source, call.selector, call.equal)
    }
    lruMapSet(byDefault, cacheKey, hook)
  }
  return hook
}

function bindInjectFace(face) {
  if (!face || typeof face !== 'object') return {}
  const { hooks, keyedHooks, ...rest } = face
  if (hooks === undefined && keyedHooks === undefined) return rest
  const bound = { ...rest }
  if (hooks && typeof hooks === 'object') {
    for (const [name, source] of Object.entries(hooks)) {
      const propName = standardHookPropName(name)
      if (!propName) continue
      bound[propName] = bindObservableHook(source)
    }
  }
  if (keyedHooks && typeof keyedHooks === 'object') {
    for (const [name, resolver] of Object.entries(keyedHooks)) {
      const propName = standardHookPropName(name)
      if (!propName) continue
      bound[propName] = bindKeyedObservableHook(resolver)
    }
  }
  return bound
}

// DSH store contract:
// 1. Exclusive `StoreFactory` (`typeof rawStore === 'function'`) mints ONE `StoreHandle` per entry.
// 2. Shared or minted `StoreHandle` instantiates per `(handle, scopeKey)` via `handle.create(sessionId)`
//    (or `handle.create()` when keyless), shared across entries sharing the same handle and isolated
//    across sessions. All caches live on `host` and are cleared when the host disposes.
function resolveStoreHandle(host, entry) {
  const rawStore = entry?.store ?? entryOptions(entry)?.store
  if (!rawStore) return null
  if (typeof rawStore === 'function') {
    let handle = host.factoryHandles.get(entry)
    if (handle === undefined) {
      handle = rawStore()
      host.factoryHandles.set(entry, handle ?? null)
    }
    return handle || null
  }
  return rawStore
}

function resolveStoreProps(host, entry, sessionId) {
  const handle = resolveStoreHandle(host, entry)
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) return null
  let perScope = host.storeInstances.get(handle)
  if (!perScope) {
    perScope = new Map()
    host.storeInstances.set(handle, perScope)
  }
  const hasSession = typeof sessionId === 'string' && sessionId !== ''
  const scopeKey = hasSession ? sessionId : DEFAULT_SCOPE_KEY
  const cached = lruMapGet(perScope, scopeKey)
  if (cached !== undefined) return cached
  const instance = typeof handle.create === 'function'
    ? (hasSession ? handle.create(sessionId) : handle.create())
    : handle
  const props = {}
  if (isObservableSource(instance)) {
    props.useStore = bindObservableHook(instance)
  }
  if (instance && typeof instance.actions === 'object' && instance.actions !== null) {
    props.actions = instance.actions
  }
  lruMapSet(perScope, scopeKey, props)
  return props
}

function resolveInjectProps(host, entry, sessionId, actions) {
  const inject = entry?.inject ?? entryOptions(entry)?.inject
  if (!inject) return null
  let perSession = host.injectCache.get(entry)
  if (!perSession) {
    perSession = new Map()
    host.injectCache.set(entry, perSession)
  }
  const hasSession = typeof sessionId === 'string' && sessionId !== ''
  const cacheKey = hasSession ? sessionId : DEFAULT_SCOPE_KEY
  const cached = lruMapGet(perSession, cacheKey)
  if (cached !== undefined) return cached
  const face = typeof inject === 'function'
    ? (actions !== undefined ? inject(sessionId, actions) : inject(sessionId))
    : inject
  const bound = bindInjectFace(face)
  lruMapSet(perSession, cacheKey, bound)
  return bound
}

function readHostLocale(host) {
  if (!host || typeof host.getLocale !== 'function') return undefined
  try {
    return host.getLocale()
  } catch {
    return undefined
  }
}

function getLocaleSubscription(service) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) return undefined
  let cached = localeSubscriptionCache.get(service)
  if (!cached) {
    cached = {
      subscribe: typeof service.subscribe === 'function'
        ? fn => service.subscribe(fn)
        : noopSubscribe,
      getRevision: typeof service.getSnapshot === 'function'
        ? () => {
          const snap = service.getSnapshot()
          if (typeof snap?.revision === 'number') return snap.revision
          if (typeof snap?.active === 'string') return snap.active
          return 0
        }
        : zeroRevision,
    }
    localeSubscriptionCache.set(service, cached)
  }
  return cached
}

function useLocaleRevision(service) {
  const sub = getLocaleSubscription(service)
  return useExternalStore(
    sub?.subscribe ?? noopSubscribe,
    sub?.getRevision ?? zeroRevision,
    sub?.getRevision ?? zeroRevision,
  )
}

function fallbackTranslate(key, params) {
  const text = String(key ?? '')
  if (!params || typeof params !== 'object') return text
  return text.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
}

function resolveLocaleProp(entry, service, revision) {
  const ns = entry?.locale ?? entryOptions(entry)?.locale
  if (typeof ns !== 'string' || ns === '') return null
  if (service && typeof service.bind === 'function') {
    let perNs = localeSeatCache.get(service)
    if (!perNs) {
      perNs = new Map()
      localeSeatCache.set(service, perNs)
    }
    const cached = perNs.get(ns)
    if (cached && cached.revision === revision) return cached.props
    const bound = service.bind(ns)
    // Fresh wrapper per revision: DSH LocaleRuntime.bind(ns) keeps a stable reference,
    // while React.memo / useMemo(..., [t]) components rely on `t` identity changing on revision bump.
    const t = (key, params) => bound(key, params)
    const props = { t }
    perNs.set(ns, { revision, props })
    return props
  }
  return { t: fallbackTranslate }
}

function safeGetService(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const direct = ctx.get(name)
      if (direct !== undefined) return direct
    }
  } catch { /* ignore Cordis inject guards */ }
  if (hasContextProperty(ctx, name)) return undefined
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

function safeReadMember(ctx, serviceName, propName) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const member = readServiceMember(ctx, serviceName, propName)
      if (member !== undefined) return member
    }
  } catch { /* ignore Cordis inject guards */ }
  if (hasContextProperty(ctx, `${serviceName}.${propName}`)) return undefined
  if (hasContextProperty(ctx, serviceName)) {
    try {
      return ctx.get?.(serviceName)?.[propName]
    } catch {
      return undefined
    }
  }
  try {
    return ctx[serviceName]?.[propName]
  } catch {
    return undefined
  }
}

function getProjectionResolver(projections) {
  let fn = projectionResolverCache.get(projections)
  if (!fn) {
    fn = key => projections.faceOf(key)
    projectionResolverCache.set(projections, fn)
  }
  return fn
}

function getRetainInfoResolver(sessions) {
  let fn = retainInfoResolverCache.get(sessions)
  if (!fn) {
    fn = key => sessions.retainInfo(key)
    retainInfoResolverCache.set(sessions, fn)
  }
  return fn
}

function getRemoteAccessResolvers(remoteAccess) {
  let entry = remoteAccessResolverCache.get(remoteAccess)
  if (!entry) {
    entry = {
      sessionAccess: (sid, action) => (action === undefined ? undefined : remoteAccess.source('session', sid, action)),
      workspaceAccess: (wid, action) => (action === undefined ? undefined : remoteAccess.source('workspace', wid, action)),
    }
    remoteAccessResolverCache.set(remoteAccess, entry)
  }
  return entry
}

function getSessionAccessResolver(host, remoteAccess, sessionId) {
  let perSession = host.accessResolvers.get(remoteAccess)
  if (!perSession) {
    perSession = new Map()
    host.accessResolvers.set(remoteAccess, perSession)
  }
  let fn = lruMapGet(perSession, sessionId)
  if (!fn) {
    fn = action => remoteAccess.source('session', sessionId, action)
    lruMapSet(perSession, sessionId, fn)
  }
  return fn
}

function getResourceResolver(resources) {
  let fn = resourceResolverCache.get(resources)
  if (!fn) {
    fn = address => resources.source(address)
    resourceResolverCache.set(resources, fn)
  }
  return fn
}

function resolveChatSource(ctx, binding, sessionId, uiConversation) {
  if (typeof uiConversation?.binding === 'function') {
    try {
      const convBinding = uiConversation.binding(binding ?? sessionId)
      const chatTarget = typeof convBinding?.target === 'function' ? convBinding.target('chat') : undefined
      if (isObservableSource(chatTarget)) return { chat: chatTarget, conversation: convBinding?.snapshot }
      if (isObservableSource(convBinding?.snapshot)) return { chat: undefined, conversation: convBinding.snapshot }
    } catch { /* session may not have an active conversation binding */ }
  }
  const chatService = safeGetService(ctx, 'chat')
  if (isObservableSource(chatService)) return { chat: chatService, conversation: undefined }
  if (chatService && typeof chatService === 'object') {
    for (const method of ['binding', 'forSession', 'source', 'get']) {
      if (typeof chatService[method] !== 'function') continue
      try {
        const candidate = chatService[method](sessionId)
        if (isObservableSource(candidate)) return { chat: candidate, conversation: undefined }
      } catch { /* try next method */ }
    }
  }
  return { chat: undefined, conversation: undefined }
}

// Synthesize DSH's `scope: 'session'` + global standard props kit safely from host `ctx`
// services when present (`sessionId`, `useSession`, `useChat`, `useConversation`,
// `useProjection`, `useSessions`, `useSessionStatus`, `useSessionRetainInfo`,
// `useWorkspaces`, `usePanelInfo`, `useAccess`, `useSessionAccess`, `useWorkspaceAccess`,
// `useResource`), plus any live contributions materialized by `ctx.uiSession.bindingSource`.
function resolveStandardProps(host, sessionId) {
  const props = {}
  const hasSession = typeof sessionId === 'string' && sessionId !== ''
  if (hasSession) props.sessionId = sessionId
  const ctx = host?.ctx
  if (!ctx) return hasSession ? props : null

  // 1) Global standard props
  const sessions = safeGetService(ctx, 'sessions')
  const sessionsList = safeReadMember(ctx, 'sessions', 'list')
  if (isObservableSource(sessionsList)) {
    props.useSessions = bindObservableHook(sessionsList)
  }

  const sessionStatus = isObservableSource(host.sessionStatus)
    ? host.sessionStatus
    : safeReadMember(ctx, 'uiSession', 'sessionStatus')
  if (isObservableSource(sessionStatus)) {
    props.useSessionStatus = bindObservableHook(sessionStatus)
  }

  const retainInfoFn = safeReadMember(ctx, 'sessions', 'retainInfo')
  if (typeof retainInfoFn === 'function' && sessions) {
    props.useSessionRetainInfo = bindKeyedObservableHook(getRetainInfoResolver(sessions), hasSession ? sessionId : undefined)
  }

  const workspacesService = safeGetService(ctx, 'workspaces')
  const workspacesList = safeReadMember(ctx, 'workspaces', 'list')
    ?? (isObservableSource(workspacesService) ? workspacesService : undefined)
  if (isObservableSource(workspacesList)) {
    props.useWorkspaces = bindObservableHook(workspacesList)
  }

  const panelInfo = safeReadMember(ctx, 'layout', 'panelInfo')
  if (isObservableSource(panelInfo)) {
    props.usePanelInfo = bindObservableHook(panelInfo)
  }

  const remoteAccess = safeGetService(ctx, 'remoteAccess')
  if (typeof remoteAccess?.source === 'function') {
    const accessResolvers = getRemoteAccessResolvers(remoteAccess)
    props.useSessionAccess = bindKeyedObservableHook(accessResolvers.sessionAccess, hasSession ? sessionId : undefined)
    props.useWorkspaceAccess = bindKeyedObservableHook(accessResolvers.workspaceAccess)
  }

  const resources = safeGetService(ctx, 'resources')
  if (typeof resources?.source === 'function') {
    props.useResource = bindKeyedObservableHook(getResourceResolver(resources))
  }

  if (!hasSession) return Object.keys(props).length > 0 ? props : null

  // 2) Session-scoped standard props
  let binding
  if (typeof sessions?.binding === 'function') {
    try { binding = sessions.binding(sessionId) } catch { binding = undefined }
  }

  // Prefer DSH's live UiSession bindingSource when active so all `uiSession.provide(...)`
  // contributions (e.g. useChat, useConversation, useInput, useTrajectory, useAccess) flow through.
  if (binding) {
    try {
      const bindingSourceFn = safeReadMember(ctx, 'uiSession', 'bindingSource')
      if (typeof bindingSourceFn === 'function') {
        const uiSession = safeGetService(ctx, 'uiSession')
        const source = bindingSourceFn.call(uiSession, { sessionId, binding })
        const scopeBinding = source?.getSnapshot?.()
        if (scopeBinding && typeof scopeBinding === 'object') {
          if (scopeBinding.props && typeof scopeBinding.props === 'object') {
            for (const [key, value] of Object.entries(scopeBinding.props)) {
              if (value !== undefined) props[key] = value
            }
          }
          if (scopeBinding.hooks && typeof scopeBinding.hooks === 'object') {
            for (const [name, src] of Object.entries(scopeBinding.hooks)) {
              const propName = standardHookPropName(name)
              if (propName && isObservableSource(src)) props[propName] = bindObservableHook(src)
            }
          }
          if (scopeBinding.keyedHooks && typeof scopeBinding.keyedHooks === 'object') {
            for (const [name, resolver] of Object.entries(scopeBinding.keyedHooks)) {
              const propName = standardHookPropName(name)
              if (propName && typeof resolver === 'function') props[propName] = bindKeyedObservableHook(resolver)
            }
          }
        }
      }
    } catch { /* fall through to direct service resolution */ }
  }

  if (props.useSession === undefined) {
    let sessionSource = binding?.session
    if (!isObservableSource(sessionSource) && typeof sessions?.get === 'function') {
      try { sessionSource = sessions.get(sessionId) } catch { sessionSource = undefined }
    }
    if (isObservableSource(sessionSource)) {
      props.useSession = bindObservableHook(sessionSource)
    }
  }

  if (props.useProjection === undefined) {
    const projections = binding?.session?.projections
    if (typeof projections?.faceOf === 'function') {
      props.useProjection = bindKeyedObservableHook(getProjectionResolver(projections))
    }
  }

  if (props.useChat === undefined || props.useConversation === undefined) {
    const uiConversation = safeGetService(ctx, 'uiConversation')
    const { chat, conversation } = resolveChatSource(ctx, binding, sessionId, uiConversation)
    if (props.useChat === undefined && isObservableSource(chat)) {
      props.useChat = bindObservableHook(chat)
    }
    if (props.useConversation === undefined && isObservableSource(conversation)) {
      props.useConversation = bindObservableHook(conversation)
    }
  }

  if (props.useAccess === undefined && typeof remoteAccess?.source === 'function') {
    props.useAccess = bindKeyedObservableHook(getSessionAccessResolver(host, remoteAccess, sessionId))
  }

  return props
}

class PluginFenceLayerBoundary extends BaseComponent {
  constructor(props) {
    super(props)
    this.state = {
      failed: false,
      resetKey: props?.resetKey,
    }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    if (!state || props?.resetKey === state.resetKey) return null
    return {
      failed: false,
      resetKey: props?.resetKey,
    }
  }

  componentDidCatch(error) {
    const lang = this.props?.lang ?? ''
    const entryId = this.props?.entryId ?? ''
    console.warn(`[ds-bot] markdown fence layer '${entryId}' for '${lang}' crashed; falling back to code block`, error)
    try {
      this.props?.reportError?.(`markdown-fence:${lang}:${entryId}`, error)
    } catch { /* diagnostics must never disrupt fallback */ }
  }

  render() {
    if (this.state?.failed) return this.props?.fallback ?? null
    return this.props?.children ?? null
  }
}

function PluginSlotComponent({ host, entry, owner, localeService, localeRevision, children }) {
  const standardProps = resolveStandardProps(host, owner.sessionId)
  const storeProps = resolveStoreProps(host, entry, owner.sessionId)
  const localeProps = resolveLocaleProp(entry, localeService, localeRevision)
  const injectProps = resolveInjectProps(host, entry, owner.sessionId, storeProps?.actions)
  // DSH prop merge order (scoped-slots.tsx:689): standard kit -> store -> locale -> inject -> owner -> children.
  const merged = {
    ...standardProps,
    ...storeProps,
    ...localeProps,
    ...injectProps,
    ...owner,
    children,
  }
  return h(entry.component, merged)
}

export function PluginMarkdownFenceOutlet({
  lang,
  code,
  streaming = false,
  meta,
  sessionId,
  fallback,
  unmatchedFallback,
}) {
  const { active, entries, host } = useFenceState()
  const localeService = readHostLocale(host)
  const localeRevision = useLocaleRevision(localeService)
  const normalizedLang = typeof lang === 'string' ? lang.trim().toLowerCase() : ''
  const emptyFallback = unmatchedFallback !== undefined ? unmatchedFallback : fallback
  if (!active || !host || !normalizedLang || entries.length === 0) return emptyFallback
  const layers = resolveFenceLayers(entries, normalizedLang)
  if (layers.length === 0) return emptyFallback

  const fenceOwner = {
    lang: normalizedLang,
    code: typeof code === 'string' ? code : '',
    streaming: Boolean(streaming),
    ...(meta !== undefined && meta !== '' ? { meta } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
  const reportError = host.reportError
  const sessionKey = sessionId ?? ''

  let node = fallback
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const entry = layers[i]
    const opts = entryOptions(entry)
    const entryId = opts?.id ?? String(opts?.order ?? i)
    const entryIdentity = entryKeyOf(entry)
    const inner = node
    const slotEl = h(PluginSlotComponent, {
      host,
      entry,
      owner: fenceOwner,
      localeService,
      localeRevision,
    }, inner)
    const resetKey = `${entryIdentity}\0${sessionKey}\0${normalizedLang}\0${meta ?? ''}\0${fenceOwner.streaming ? '1' : '0'}\0${fenceOwner.code}`
    node = HAS_COMPONENT
      ? h(PluginFenceLayerBoundary, {
        key: `${entryIdentity}:${sessionKey}:${entryId}:${i}`,
        lang: normalizedLang,
        entryId,
        resetKey,
        reportError,
        fallback: inner,
      }, slotEl)
      : slotEl
  }

  return h('div', {
    className: 'dsb-fence-seat dsb-dsh-plugin-surface',
    'data-fence-lang': normalizedLang,
  }, node)
}

// CommonMark §4.5 top-level fence splitter used only in Tier 2 fallback when the
// host's `@deepseek-ai/dsh-client-ui-primitives` does not export `MarkdownDelegateProvider`.
// Tracks ALL open fences (never mis-extracting nested fences inside 4-backtick outer blocks),
// strips opening indent up to `open.indent`, skips bodyless/empty fences, and merges
// adjacent non-extracted blocks back into contiguous markdown segments keyed by start offset.
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\r\n]*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

export function splitMarkdownFences(text, shouldExtract) {
  if (typeof text !== 'string' || text === '') return [{ kind: 'markdown', start: 0, text: '' }]
  if (!text.includes('```') && !text.includes('~~~')) {
    return [{ kind: 'markdown', start: 0, text }]
  }

  const segments = []
  let mdStart = 0
  let mdEnd = 0
  const appendMarkdown = (from, to) => {
    if (to <= from) return
    if (mdEnd === from && mdEnd > mdStart) {
      mdEnd = to
      return
    }
    if (mdEnd > mdStart) {
      segments.push({ kind: 'markdown', start: mdStart, text: text.slice(mdStart, mdEnd) })
    }
    mdStart = from
    mdEnd = to
  }
  const flushMarkdown = () => {
    if (mdEnd > mdStart) {
      segments.push({ kind: 'markdown', start: mdStart, text: text.slice(mdStart, mdEnd) })
      mdStart = mdEnd
    }
  }

  let open = null
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl === -1 ? text.length : nl + 1
    const rawLine = text.slice(pos, lineEnd)
    const noNl = rawLine.endsWith('\r\n')
      ? rawLine.slice(0, -2)
      : rawLine.endsWith('\n')
        ? rawLine.slice(0, -1)
        : rawLine

    if (open === null) {
      const m = FENCE_OPEN_RE.exec(noNl)
      if (m && !(m[2][0] === '`' && m[3].includes('`'))) {
        const info = m[3].trim()
        const langMatch = /^[\w-]+/.exec(info)
        const lang = langMatch ? langMatch[0].toLowerCase() : ''
        const meta = langMatch ? info.slice(langMatch[0].length).trim() : ''
        open = {
          start: pos,
          char: m[2][0],
          len: m[2].length,
          indent: m[1].length,
          lang,
          meta,
          body: [],
          extract: lang !== '' && shouldExtract(lang),
        }
      } else {
        appendMarkdown(pos, lineEnd)
      }
    } else {
      const cm = FENCE_CLOSE_RE.exec(noNl)
      if (cm && cm[1][0] === open.char && cm[1].length >= open.len) {
        const code = open.body.join('\n')
        if (open.extract && code !== '') {
          flushMarkdown()
          segments.push({
            kind: 'fence',
            start: open.start,
            lang: open.lang,
            meta: open.meta,
            code,
            raw: text.slice(open.start, lineEnd),
            unclosed: false,
          })
          mdStart = lineEnd
          mdEnd = lineEnd
        } else {
          appendMarkdown(open.start, lineEnd)
        }
        open = null
      } else {
        const stripped = open.indent > 0
          ? noNl.replace(new RegExp(`^ {0,${open.indent}}`), '')
          : noNl
        open.body.push(stripped)
      }
    }
    pos = lineEnd
  }

  if (open !== null) {
    const code = open.body.join('\n')
    if (open.extract && code !== '') {
      flushMarkdown()
      segments.push({
        kind: 'fence',
        start: open.start,
        lang: open.lang,
        meta: open.meta,
        code,
        raw: text.slice(open.start),
        unclosed: true,
      })
      mdStart = text.length
      mdEnd = text.length
    } else {
      appendMarkdown(open.start, text.length)
    }
  }
  flushMarkdown()
  return segments.length > 0 ? segments : [{ kind: 'markdown', start: 0, text }]
}

export function createPluginMarkdownText(primitives) {
  const UpstreamMarkdownText = primitives?.MarkdownText
  const MarkdownDelegateProvider = primitives?.MarkdownDelegateProvider
  const FenceCodeBlock = primitives?.FenceCodeBlock
  const FenceMathBlock = primitives?.FenceMathBlock
  const HAS_DELEGATE_PROVIDER = typeof MarkdownDelegateProvider === 'function'
  const HAS_FENCE_CODE_BLOCK = typeof FenceCodeBlock === 'function'
  const HAS_FENCE_MATH_BLOCK = typeof FenceMathBlock === 'function'
  const useParentDelegate = typeof primitives?.useMarkdownDelegate === 'function'
    ? primitives.useMarkdownDelegate
    : useNoopDelegate

  function PluginMarkdownText(props) {
    const parentDelegate = useParentDelegate()
    const fenceState = useFenceState()
    const rawCodeLabels = props?.labels?.code
    const codeLabels = useStableMemo(() => {
      if (!rawCodeLabels || typeof rawCodeLabels !== 'object') return DEFAULT_CODE_LABELS
      if (typeof rawCodeLabels.copyLabel === 'string' && typeof rawCodeLabels.copiedLabel === 'string') {
        return rawCodeLabels
      }
      return {
        ...DEFAULT_CODE_LABELS,
        ...rawCodeLabels,
        copyLabel: typeof rawCodeLabels.copyLabel === 'string' ? rawCodeLabels.copyLabel : DEFAULT_CODE_LABELS.copyLabel,
        copiedLabel: typeof rawCodeLabels.copiedLabel === 'string' ? rawCodeLabels.copiedLabel : DEFAULT_CODE_LABELS.copiedLabel,
      }
    }, [rawCodeLabels])
    const sessionId = props?.sessionId

    const pluginRenderCode = useStableCallback((fence) => {
      const normalizedLang = typeof fence?.lang === 'string' ? fence.lang.trim().toLowerCase() : ''
      const code = typeof fence?.code === 'string' ? fence.code : ''
      const streaming = Boolean(fence?.streaming)
      // Always pass plain FenceCodeBlock (diff: false) as HOC children & boundary fallback
      // matching DSH ChatView.tsx:114-119; render FenceMathBlock only when no layer matches.
      const codeFallback = HAS_FENCE_CODE_BLOCK
        ? h(FenceCodeBlock, { lang: normalizedLang || fence?.lang, code, streaming, labels: codeLabels, diff: false })
        : h('pre', null, h('code', { className: normalizedLang ? `language-${normalizedLang}` : undefined }, code))
      const unmatchedFallback = !streaming && normalizedLang === 'math' && HAS_FENCE_MATH_BLOCK
        ? h(FenceMathBlock, { code })
        : codeFallback
      return h(PluginMarkdownFenceOutlet, {
        lang: normalizedLang,
        code,
        streaming,
        meta: fence?.meta,
        sessionId,
        fallback: codeFallback,
        unmatchedFallback,
      })
    }, [codeLabels, sessionId])

    if (typeof UpstreamMarkdownText !== 'function') return null

    // When an enclosing host (e.g. DSH ChatView) already provides `renderCode`,
    // delegate straight to upstream MarkdownText to avoid double-rendering.
    if (typeof parentDelegate?.renderCode === 'function' || !fenceState.active) {
      return h(UpstreamMarkdownText, props)
    }

    // Tier 1: DSH 0.2.2+ exposes MarkdownDelegateProvider — attach our slot outlet
    // via the official delegate contract so UpstreamMarkdownText parses once and never remounts.
    if (HAS_DELEGATE_PROVIDER) {
      return h(
        MarkdownDelegateProvider,
        { ...parentDelegate, renderCode: pluginRenderCode },
        h(UpstreamMarkdownText, props),
      )
    }

    // Tier 2: Older/minimal primitives without MarkdownDelegateProvider — split only
    // matched top-level fences and pass UpstreamMarkdownText directly as fallback.
    const text = props?.text
    if (typeof text !== 'string' || fenceState.entries.length === 0) {
      return h(UpstreamMarkdownText, props)
    }
    const segments = splitMarkdownFences(
      text,
      lang => resolveFenceLayers(fenceState.entries, lang).length > 0,
    )
    if (segments.length === 1 && segments[0].kind === 'markdown') {
      return h(UpstreamMarkdownText, props)
    }
    return h(
      Fragment,
      null,
      segments.map((seg) => {
        if (seg.kind === 'markdown') {
          return h(UpstreamMarkdownText, { ...props, key: `md:${seg.start}`, text: seg.text })
        }
        return h(PluginMarkdownFenceOutlet, {
          key: `fence:${seg.start}:${seg.lang}`,
          lang: seg.lang,
          code: seg.code,
          streaming: Boolean(props?.streaming),
          meta: seg.meta,
          sessionId,
          fallback: h(UpstreamMarkdownText, { ...props, text: seg.raw }),
        })
      }),
    )
  }

  return memo(PluginMarkdownText, undefined, 'PluginMarkdownText')
}
