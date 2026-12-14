import {
  Component as ReactComponent,
  Fragment,
  createElement as h,
  useCallback,
  useSyncExternalStore,
} from 'react'
import { memo } from './memo.js'
import { registerUiFenceLanguagesSource } from './fold.js'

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
const INACTIVE_STATE = Object.freeze({ active: false, entries: EMPTY_ENTRIES })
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
const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined
const useNoopDelegate = () => undefined

let activeHost = null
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

const storeInstanceCache = new WeakMap()
const injectResultCache = new WeakMap()

function notifyHostListeners() {
  hostEpoch += 1
  for (const listener of Array.from(hostListeners)) listener()
}

function subscribeHost(listener) {
  hostListeners.add(listener)
  return () => { hostListeners.delete(listener) }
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
  if (!host || !host.slots) return INACTIVE_STATE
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
  const nextState = Object.freeze({ active: true, entries })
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

export function installPluginFenceHost({ slots, getLocale, reportError } = {}) {
  if (!slots) return () => {}
  const host = {
    slots,
    getLocale: typeof getLocale === 'function' ? getLocale : () => undefined,
    reportError: typeof reportError === 'function' ? reportError : undefined,
  }
  activeHost = host
  const onSlotChange = () => {
    if (activeHost === host) notifyHostListeners()
  }
  const unsubSlot = typeof slots.subscribe === 'function'
    ? slots.subscribe(MARKDOWN_FENCE_SLOT, onSlotChange)
    : typeof slots.onChange === 'function'
      ? slots.onChange(MARKDOWN_FENCE_SLOT, onSlotChange)
      : null
  const unsubFold = registerUiFenceLanguagesSource({
    subscribe: subscribeHost,
    getSnapshot: getRegisteredUiFenceLanguages,
  })
  notifyHostListeners()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    try { unsubSlot?.() } catch {}
    try { unsubFold?.() } catch {}
    if (activeHost === host) {
      activeHost = null
      notifyHostListeners()
    }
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
  return `use${name.charAt(0).toUpperCase()}${name.slice(1)}`
}

function bindObservableHook(source) {
  if (typeof source === 'function') return source
  const subscribe = typeof source?.subscribe === 'function' ? source.subscribe.bind(source) : noopSubscribe
  const getSnapshot = typeof source?.getSnapshot === 'function' ? source.getSnapshot.bind(source) : noopSnapshot
  return function useBoundObservable(selector) {
    const snap = useExternalStore(subscribe, getSnapshot, getSnapshot)
    return typeof selector === 'function' ? selector(snap) : snap
  }
}

function bindKeyedObservableHook(resolver) {
  return function useKeyedBoundObservable(key, selector) {
    const source = typeof resolver === 'function' ? resolver(key) : undefined
    const subscribe = typeof source?.subscribe === 'function' ? source.subscribe.bind(source) : noopSubscribe
    const getSnapshot = typeof source?.getSnapshot === 'function' ? source.getSnapshot.bind(source) : noopSnapshot
    const snap = useExternalStore(subscribe, getSnapshot, getSnapshot)
    return typeof selector === 'function' ? selector(snap) : snap
  }
}

function bindInjectFace(face) {
  if (!face || typeof face !== 'object') return {}
  const { hooks, keyedHooks, ...rest } = face
  if (hooks === undefined && keyedHooks === undefined) return rest
  const bound = { ...rest }
  if (hooks && typeof hooks === 'object') {
    for (const [name, source] of Object.entries(hooks)) {
      bound[standardHookPropName(name)] = bindObservableHook(source)
    }
  }
  if (keyedHooks && typeof keyedHooks === 'object') {
    for (const [name, resolver] of Object.entries(keyedHooks)) {
      bound[standardHookPropName(name)] = bindKeyedObservableHook(resolver)
    }
  }
  return bound
}

function resolveStoreProps(entry) {
  const rawStore = entry?.store ?? entryOptions(entry)?.store
  if (!rawStore) return null
  let cached = storeInstanceCache.get(entry)
  if (cached !== undefined) return cached
  let instance = rawStore
  if (typeof rawStore === 'function') instance = rawStore()
  else if (typeof rawStore.create === 'function') instance = rawStore.create()
  const props = {}
  if (instance && typeof instance.subscribe === 'function' && typeof instance.getSnapshot === 'function') {
    props.useStore = bindObservableHook(instance)
  }
  if (instance && typeof instance.actions === 'object' && instance.actions !== null) {
    props.actions = instance.actions
  }
  storeInstanceCache.set(entry, props)
  return props
}

function resolveInjectProps(entry, sessionId, actions) {
  const inject = entry?.inject ?? entryOptions(entry)?.inject
  if (!inject) return null
  let perSession = injectResultCache.get(entry)
  if (!perSession) {
    perSession = new Map()
    injectResultCache.set(entry, perSession)
  }
  const cacheKey = sessionId ?? '__none__'
  if (perSession.has(cacheKey)) return perSession.get(cacheKey)
  const face = typeof inject === 'function'
    ? (actions !== undefined ? inject(sessionId, actions) : inject(sessionId))
    : inject
  const bound = bindInjectFace(face)
  perSession.set(cacheKey, bound)
  return bound
}

function resolveLocaleProp(entry, getLocale) {
  const ns = entry?.locale ?? entryOptions(entry)?.locale
  if (typeof ns !== 'string' || ns === '') return null
  const service = getLocale?.()
  if (service && typeof service.bind === 'function') {
    return { t: service.bind(ns) }
  }
  return {
    t: (key, params) => {
      const text = String(key ?? '')
      if (!params || typeof params !== 'object') return text
      return text.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
    },
  }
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

function PluginSlotComponent({ entry, owner, getLocale, children }) {
  const storeProps = resolveStoreProps(entry)
  const injectProps = resolveInjectProps(entry, owner.sessionId, storeProps?.actions)
  const localeProps = resolveLocaleProp(entry, getLocale)
  const merged = {
    ...injectProps,
    ...storeProps,
    ...localeProps,
    ...owner,
    children,
  }
  return h(entry.component, merged)
}

export function PluginMarkdownFenceOutlet({ lang, code, streaming = false, meta, sessionId, fallback }) {
  const { active, entries } = useFenceState()
  const normalizedLang = typeof lang === 'string' ? lang.trim().toLowerCase() : ''
  if (!active || !normalizedLang || entries.length === 0) return fallback
  const layers = resolveFenceLayers(entries, normalizedLang)
  if (layers.length === 0) return fallback

  const fenceOwner = {
    lang: normalizedLang,
    code: typeof code === 'string' ? code : '',
    streaming: Boolean(streaming),
    ...(meta !== undefined && meta !== '' ? { meta } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
  const resetKey = `${normalizedLang}\0${meta ?? ''}\0${fenceOwner.streaming ? '1' : '0'}\0${fenceOwner.code}`
  const host = activeHost
  const getLocale = host?.getLocale
  const reportError = host?.reportError

  let node = fallback
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const entry = layers[i]
    const opts = entryOptions(entry)
    const entryId = opts?.id ?? String(opts?.order ?? i)
    const inner = node
    const slotEl = h(PluginSlotComponent, { entry, owner: fenceOwner, getLocale }, inner)
    node = HAS_COMPONENT
      ? h(PluginFenceLayerBoundary, {
        key: `${entryId}:${i}`,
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
    const codeLabels = props?.labels?.code
    const sessionId = props?.sessionId

    const pluginRenderCode = useStableCallback((fence) => {
      const normalizedLang = typeof fence?.lang === 'string' ? fence.lang.trim().toLowerCase() : ''
      const code = typeof fence?.code === 'string' ? fence.code : ''
      const streaming = Boolean(fence?.streaming)
      const codeFallback = HAS_FENCE_CODE_BLOCK
        ? h(FenceCodeBlock, { lang: normalizedLang || fence?.lang, code, streaming, labels: codeLabels, diff: false })
        : h('pre', null, h('code', { className: normalizedLang ? `language-${normalizedLang}` : undefined }, code))
      const fallback = !streaming && normalizedLang === 'math' && HAS_FENCE_MATH_BLOCK
        ? h(FenceMathBlock, { code })
        : codeFallback
      return h(PluginMarkdownFenceOutlet, {
        lang: normalizedLang,
        code,
        streaming,
        meta: fence?.meta,
        sessionId,
        fallback,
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
          streaming: Boolean(props?.streaming || seg.unclosed),
          meta: seg.meta,
          sessionId,
          fallback: h(UpstreamMarkdownText, { ...props, text: seg.raw }),
        })
      }),
    )
  }

  return memo(PluginMarkdownText, undefined, 'PluginMarkdownText')
}
