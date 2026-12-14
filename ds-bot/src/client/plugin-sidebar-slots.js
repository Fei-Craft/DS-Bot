// Plugin-mode bridge for third-party DSH sidebar and right-panel tab slots:
//   - Forwards `sidebar.panellist`, `sidebar.entry`, and `sidebar.footer.action`
//     into DS Bot's `TeamSidebar` while excluding DS Bot's own registrations and
//     isolating every third-party component behind a dedicated ErrorBoundary.
//   - Shadows third-party `sidebar.footer.action` cells inside DSH's collapsed
//     native sidebar while Bot mode is active so components mount once (not twice)
//     and restore cleanly on switch to Classic Agent mode.
//   - Bridges third-party `sidebarRightTabs` (`sidebar.right.pane.tab`) into DS Bot's
//     right-panel `+` menu so users can open them in DSH's native right sidebar.
import {
  Component,
  Fragment,
  createContext,
  createElement as h,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import { noteClientError } from './diagnostics.js'
import { callServiceMethod } from './host-service.js'
import { registerSideApp } from './side-apps.js'
import { freePriority } from './surface.js'

export const SIDEBAR_PANEL_LIST_SLOT = 'sidebar.panellist'
export const SIDEBAR_ENTRY_SLOT = 'sidebar.entry'
export const SIDEBAR_FOOTER_ACTION_SLOT = 'sidebar.footer.action'
export const MAIN_PANEL_SLOT = 'main'
const PANEL_ICON_FACTORY = 'sidebar.panel.icon'

// DSH's built-in shell panels already have dedicated DS Bot controls (the footer
// Plugins button and the Account menu's Scheduled tasks item).
const BUILTIN_SIDEBAR_PANEL_IDS = new Set(['plugins', 'schedules'])
const OWN_FOOTER_ACTION_IDS = new Set(['bot-account', 'bot-return'])
const OWN_REGISTRANTS = new Set(['ds-bot'])
const BUILTIN_RIGHT_TAB_KINDS = new Set(['guide', 'files', 'terminal', 'browser'])

const EMPTY_LIST = Object.freeze([])
const EMPTY_OBJECT = Object.freeze({})
const ANCHOR_STYLE = Object.freeze({ display: 'contents' })
const NOOP_SUBSCRIBE = () => () => {}
const ZERO_SNAPSHOT = () => 0
const NULL_SNAPSHOT = () => null
const identity = value => value

const FooterShadow = () => null
FooterShadow.displayName = 'DsBot(FooterActionShadow)'

const REACT_COMPONENT_TYPES = new Set([
  Symbol.for('react.forward_ref'),
  Symbol.for('react.memo'),
  Symbol.for('react.lazy'),
])

export const isReactComponent = value => typeof value === 'function'
  || (typeof value === 'object' && value !== null && REACT_COMPONENT_TYPES.has(value.$$typeof))

const isObservableSource = value => typeof value === 'object'
  && value !== null
  && typeof value.getSnapshot === 'function'
  && typeof value.subscribe === 'function'

const hookPropName = (name) => {
  if (typeof name !== 'string' || name === '') return ''
  return `use${name[0].toUpperCase()}${name.slice(1)}`
}

export const entryIdOf = entry => entry?.options?.id ?? entry?.id
export const entryKeyOf = entry => entry?.options?.key ?? entry?.key
export const entryOrderOf = (entry) => {
  const order = entry?.options?.order ?? entry?.order
  return typeof order === 'number' && Number.isFinite(order) ? order : 0
}
export const entryPriorityOf = (entry) => {
  const priority = entry?.options?.priority ?? entry?.priority
  return typeof priority === 'number' && Number.isFinite(priority) ? priority : 0
}
const entryRegistrantOf = entry => entry?.registrant ?? entry?.options?.registrant ?? entry?.pluginId ?? entry?.meta?.pluginId
const entryInjectOf = entry => entry?.inject ?? entry?.options?.inject
const entryLocaleOf = entry => entry?.locale ?? entry?.options?.locale
const entryStoreOf = entry => entry?.store ?? entry?.options?.store
const entryChildrenOf = entry => entry?.children ?? entry?.options?.children

export function isOwnSlotEntry(entry, { ownComponents, ownIds, ownRegistrants } = {}) {
  if (!entry) return true
  if (entry.component === FooterShadow || ownComponents?.has(entry.component)) return true
  const id = entryIdOf(entry)
  if (id !== undefined && ownIds?.has(id)) return true
  const registrant = entryRegistrantOf(entry)
  if (typeof registrant === 'string' && (OWN_REGISTRANTS.has(registrant) || ownRegistrants?.has(registrant))) return true
  return false
}

// Strip DS Bot's own injected props, `sidebar.workspaces` owner props, and private
// entry kit props so only DSH's root standard hooks/props (useSessions, usePanelInfo,
// renderFactorySlot, ...) are forwarded into third-party slot components.
const STRIPPED_SLOT_PROPS = new Set([
  'children',
  'wide',
  'expandSidebar',
  'useSectionScroller',
  'actions',
  'renderSlot',
  'renderSlotChain',
  'SessionProvider',
  't',
  'useStore',
])

export function extractStandardSlotProps(props, ownPropKeys) {
  if (!props || typeof props !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(props)) {
    if (STRIPPED_SLOT_PROPS.has(key)) continue
    if (ownPropKeys?.has(key)) continue
    out[key] = value
  }
  return out
}

const sourceHookCache = new WeakMap()
const keyedHookCache = new WeakMap()
const boundSubscribeCache = new WeakMap()
const absentSource = { getSnapshot: () => undefined, subscribe: NOOP_SUBSCRIBE }
boundSubscribeCache.set(absentSource, NOOP_SUBSCRIBE)

function getBoundSubscribe(source) {
  if (!source || typeof source.subscribe !== 'function') return NOOP_SUBSCRIBE
  let subscribe = boundSubscribeCache.get(source)
  if (subscribe === undefined) {
    subscribe = fn => source.subscribe(fn)
    boundSubscribeCache.set(source, subscribe)
  }
  return subscribe
}

function useObservableSelection(rawSource, selector = identity, equal) {
  const source = isObservableSource(rawSource) ? rawSource : absentSource
  const subscribe = getBoundSubscribe(source)
  const lastRef = useRef(null)
  const getSelected = useCallback(() => {
    const snap = source.getSnapshot()
    const prev = lastRef.current
    if (prev !== null && Object.is(prev.source, source) && Object.is(prev.snapshot, snap) && Object.is(prev.selector, selector)) {
      return prev.selected
    }
    const next = typeof selector === 'function' ? selector(snap) : snap
    if (
      prev !== null
      && Object.is(prev.source, source)
      && (typeof equal === 'function' ? equal(prev.selected, next) : Object.is(prev.selected, next))
    ) {
      lastRef.current = { source, snapshot: snap, selector, selected: prev.selected }
      return prev.selected
    }
    lastRef.current = { source, snapshot: snap, selector, selected: next }
    return next
  }, [source, selector, equal])
  return useSyncExternalStore(subscribe, getSelected, getSelected)
}

export function makeSourceHook(source) {
  const target = isObservableSource(source) ? source : absentSource
  let cached = sourceHookCache.get(target)
  if (cached) return cached
  cached = function useBoundSource(selector = identity, equal) {
    return useObservableSelection(target, selector, equal)
  }
  sourceHookCache.set(target, cached)
  return cached
}

export function makeKeyedSourceHook(resolver) {
  let cached = keyedHookCache.get(resolver)
  if (cached) return cached
  cached = function useBoundKeyedSource(keyOrSelector, second, equal) {
    let key
    let member
    let selector
    let eq
    if (typeof keyOrSelector === 'function') {
      selector = keyOrSelector
      eq = second
    } else if (typeof keyOrSelector === 'string') {
      key = keyOrSelector
      if (typeof second === 'string') {
        member = second
      } else {
        selector = second
        eq = equal
      }
    } else if (typeof second === 'function') {
      selector = second
      eq = equal
    }
    const resolved = key === undefined
      ? undefined
      : (member === undefined ? resolver(key) : resolver(key, member))
    return useObservableSelection(resolved ?? absentSource, selector ?? identity, eq)
  }
  keyedHookCache.set(resolver, cached)
  return cached
}

function bindInjectFace(face) {
  if (!face || typeof face !== 'object') return EMPTY_OBJECT
  const { hooks, keyedHooks, ...rest } = face
  if (!hooks && !keyedHooks) return rest
  const out = { ...rest }
  for (const [name, source] of Object.entries(hooks ?? {})) {
    const propName = hookPropName(name)
    if (!propName) continue
    if (isObservableSource(source)) out[propName] = makeSourceHook(source)
    else if (typeof source === 'function') out[propName] = source
  }
  for (const [name, resolver] of Object.entries(keyedHooks ?? {})) {
    const propName = hookPropName(name)
    if (!propName || typeof resolver !== 'function') continue
    out[propName] = makeKeyedSourceHook(resolver)
  }
  return out
}

function normalizeStoreInstance(candidate) {
  if (!candidate || typeof candidate !== 'object') return undefined
  if (typeof candidate.create === 'function') return candidate.create()
  if (isObservableSource(candidate) || candidate.actions) return candidate
  return undefined
}

const storeHandleCache = new WeakMap()
const entryStoreCache = new WeakMap()

export function resolveStoreInstance(entry) {
  const storeDecl = entryStoreOf(entry)
  if (!storeDecl) return undefined
  if (typeof storeDecl === 'function') {
    if (!entry || typeof entry !== 'object') return undefined
    let cached = entryStoreCache.get(entry)
    if (cached !== undefined) return cached
    const handle = storeDecl()
    cached = normalizeStoreInstance(handle)
    if (cached !== undefined) entryStoreCache.set(entry, cached)
    return cached
  }
  if (typeof storeDecl !== 'object') return undefined
  let cached = storeHandleCache.get(storeDecl)
  if (cached !== undefined) return cached
  cached = normalizeStoreInstance(storeDecl)
  if (cached !== undefined) storeHandleCache.set(storeDecl, cached)
  return cached
}

const injectCache = new WeakMap()
function resolveInjectProps(entry, actions) {
  const inject = entryInjectOf(entry)
  if (!inject) return EMPTY_OBJECT
  if (!entry || typeof entry !== 'object') {
    if (typeof inject !== 'function') return bindInjectFace(inject)
    return bindInjectFace(actions === undefined ? inject() : inject(actions))
  }
  let cached = injectCache.get(entry)
  if (cached && cached.inject === inject && cached.actions === actions) return cached.props
  const raw = typeof inject === 'function'
    ? (actions === undefined ? inject() : inject(actions))
    : inject
  const props = bindInjectFace(raw)
  injectCache.set(entry, { inject, actions, props })
  return props
}

function useSlotLocale(getLocale, namespace) {
  const locale = typeof getLocale === 'function' ? getLocale() : undefined
  const subscribe = useCallback(
    listener => (namespace && typeof locale?.subscribe === 'function' ? locale.subscribe(listener) : NOOP_SUBSCRIBE()),
    [locale, namespace],
  )
  const getRevision = useCallback(() => {
    if (!namespace) return ZERO_SNAPSHOT()
    const snap = locale?.getSnapshot?.()
    if (!snap) return 0
    return `${snap.revision ?? 0}:${snap.active ?? ''}`
  }, [locale, namespace])
  const rev = useSyncExternalStore(subscribe, getRevision, getRevision)
  return useMemo(() => {
    void rev
    if (!namespace) return undefined
    if (typeof locale?.bind === 'function') {
      const bound = locale.bind(namespace)
      // Mint a fresh wrapper per revision so React.memo / useMemo([t]) re-run on
      // locale switches even when locale.bind(ns) returns a cached stable function.
      return (key, params) => bound(key, params)
    }
    return key => key
  }, [locale, namespace, rev])
}

// Subscribe to a slot key and cache the projected array by version + locale revision so
// `useSyncExternalStore` always receives a referentially stable snapshot between mutations.
function useSlotProjection(slots, slotName, getLocale, project, { watchLocale = false } = {}) {
  const bumpRef = useRef(0)
  const cacheRef = useRef({ version: -1, localeKey: null, bump: -1, project: null, value: EMPTY_LIST })
  const projectRef = useRef(project)
  projectRef.current = project
  const locale = watchLocale && typeof getLocale === 'function' ? getLocale() : undefined
  const subscribe = useCallback((listener) => {
    const offs = []
    const onNotify = () => {
      bumpRef.current += 1
      listener()
    }
    if (typeof slots?.subscribe === 'function') offs.push(slots.subscribe(slotName, onNotify))
    if (watchLocale && typeof locale?.subscribe === 'function') offs.push(locale.subscribe(onNotify))
    return () => { for (const off of offs) off?.() }
  }, [slots, slotName, watchLocale, locale])
  const getSnapshot = useCallback(() => {
    const version = typeof slots?.getVersion === 'function' ? slots.getVersion(slotName) : bumpRef.current
    const localeSnap = watchLocale ? locale?.getSnapshot?.() : undefined
    const localeKey = watchLocale ? `${localeSnap?.revision ?? ''}:${localeSnap?.active ?? ''}` : ''
    const bump = bumpRef.current
    const cached = cacheRef.current
    if (cached.version === version && cached.localeKey === localeKey && cached.bump === bump && cached.project === projectRef.current) {
      return cached.value
    }
    const next = projectRef.current(slots)
    const sameEntries = cached.localeKey === localeKey
      && next.length === cached.value.length
      && next.every((item, idx) => item === cached.value[idx])
    const value = sameEntries ? cached.value : (next.length > 0 ? next : EMPTY_LIST)
    cacheRef.current = { version, localeKey, bump, project: projectRef.current, value }
    return value
  }, [slots, slotName, watchLocale, locale])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useActivePanelId(layout) {
  const panelInfo = layout?.panelInfo
  const subscribe = useCallback(
    listener => (typeof panelInfo?.subscribe === 'function' ? panelInfo.subscribe(listener) : NOOP_SUBSCRIBE()),
    [panelInfo],
  )
  const getSnapshot = useCallback(
    () => (typeof panelInfo?.getSnapshot === 'function' ? (panelInfo.getSnapshot()?.activePanelId ?? null) : NULL_SNAPSHOT()),
    [panelInfo],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function resolveLabel(entry) {
  const labelSource = entry?.options?.label ?? entry?.meta?.label ?? entry?.label
  try {
    const value = typeof labelSource === 'function' ? labelSource() : labelSource
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value)
  } catch {
    // Fall back to the entry id if a third-party label getter throws.
  }
  return entryIdOf(entry) ?? entryKeyOf(entry) ?? ''
}

function selectWinningEntries(rawEntries, { ownComponents, ownIds, ownRegistrants, excludeIds } = {}) {
  const filtered = (rawEntries ?? []).filter((entry) => {
    if (!entry || !isReactComponent(entry.component)) return false
    if (isOwnSlotEntry(entry, { ownComponents, ownIds, ownRegistrants })) return false
    const id = entryIdOf(entry)
    if (id !== undefined && excludeIds?.has(id)) return false
    return true
  })
  const byPriority = [...filtered].sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))
  const seen = new Set()
  const winners = []
  for (const entry of byPriority) {
    const id = entryIdOf(entry)
    if (id !== undefined) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    winners.push(entry)
  }
  return winners.sort((a, b) => entryOrderOf(a) - entryOrderOf(b))
}

let nextEntryIdentity = 1
const entryIdentityKeys = new WeakMap()
export function entryIdentityKey(entry) {
  let assigned = entryIdentityKeys.get(entry)
  if (assigned === undefined) {
    assigned = nextEntryIdentity++
    entryIdentityKeys.set(entry, assigned)
  }
  return assigned
}

// Per-entry ErrorBoundary: a crashing third-party plugin drops only its own row/action
// so sibling plugins and the Bot list keep rendering cleanly.
export class PluginSlotErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false, resetKey: props.resetKey }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props, state) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey }
  }

  componentDidCatch(error) {
    console.error(`ds-bot: third-party sidebar slot "${this.props.slotName}" failed:`, error)
    noteClientError(`slot:${this.props.slotName ?? 'sidebar'}`, error)
    this.props.onError?.(error)
  }

  render() {
    if (this.state.failed) return null
    return this.props.children
  }
}

const PluginSlotHostContext = createContext(null)
const renderSlotCache = new WeakMap()
const renderSlotChainCache = new WeakMap()

function boundEntryRenderSlot(entry) {
  let binding = renderSlotCache.get(entry)
  if (binding) return binding
  binding = (key, owner = EMPTY_OBJECT, opts) => {
    const declared = entryChildrenOf(entry)?.[key]
    if (!declared) {
      throw new Error(`slot '${key}' is not declared by this entry's children`)
    }
    if (declared.kind === 'chain') {
      throw new Error(`slot '${key}' is declared 'chain' — use renderSlotChain`)
    }
    return h(ChildSlotOutlet, { slotKey: key, declared, ownerProps: owner ?? EMPTY_OBJECT, opts })
  }
  renderSlotCache.set(entry, binding)
  return binding
}

function boundEntryRenderSlotChain(entry) {
  let binding = renderSlotChainCache.get(entry)
  if (binding) return binding
  binding = (key, owner = EMPTY_OBJECT, opts) => {
    const declared = entryChildrenOf(entry)?.[key]
    if (!declared) {
      throw new Error(`slot '${key}' is not declared by this entry's children`)
    }
    if (declared.kind !== 'chain') {
      throw new Error(`slot '${key}' is declared '${declared.kind}', not 'chain' — use renderSlot`)
    }
    return h(ChildSlotOutlet, { slotKey: key, declared, ownerProps: owner ?? EMPTY_OBJECT, opts })
  }
  renderSlotChainCache.set(entry, binding)
  return binding
}

function bindSlotLevelInject(face, standard, hookContext) {
  if (!face || typeof face !== 'object') return EMPTY_OBJECT
  const { hooks, ...rest } = face
  if (!hooks) return rest
  const out = { ...rest }
  for (const [name, definition] of Object.entries(hooks)) {
    const propName = hookPropName(name)
    if (!propName) continue
    if (typeof definition === 'function') out[propName] = definition(standard, hookContext)
    else if (isObservableSource(definition)) out[propName] = makeSourceHook(definition)
  }
  return out
}

function selectChildListWinners(entries, only) {
  const byPriority = entries.filter(e => e && isReactComponent(e.component))
    .sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))
  const seen = new Set()
  const winners = []
  for (const entry of byPriority) {
    const id = entryIdOf(entry)
    if (id !== undefined) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    winners.push(entry)
  }
  const ordered = winners.sort((a, b) => entryOrderOf(a) - entryOrderOf(b))
  return only === undefined ? ordered : ordered.filter(entry => entryIdOf(entry) === only)
}

function selectHocLayers(entries, entryKey) {
  const valid = entries.filter(e => e && isReactComponent(e.component))
    .sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))
  const seenCells = new Set()
  const winners = []
  for (const entry of valid) {
    const cellKey = `${entryKeyOf(entry) ?? ''}\0${entryIdOf(entry) ?? ''}`
    if (seenCells.has(cellKey)) continue
    seenCells.add(cellKey)
    winners.push(entry)
  }
  const exactIds = new Set()
  if (entryKey !== undefined) {
    for (const entry of winners) {
      if (entryKeyOf(entry) === entryKey) exactIds.add(entryIdOf(entry))
    }
  }
  return winners
    .filter(entry => (entryKeyOf(entry) === undefined ? !exactIds.has(entryIdOf(entry)) : entryKeyOf(entry) === entryKey))
    .sort((a, b) => entryOrderOf(a) - entryOrderOf(b))
}

function ChildSlotOutlet({ slotKey, declared, ownerProps, opts }) {
  const host = useContext(PluginSlotHostContext)
  const slots = host?.slots
  const getLocale = host?.getLocale
  const standardProps = host?.standardProps ?? EMPTY_OBJECT
  const liveSpec = typeof slots?.spec === 'function' ? slots.spec(slotKey) : declared
  const kind = liveSpec?.kind ?? declared?.kind
  const project = useCallback((s) => {
    if (!s) return []
    const raw = kind === 'chain'
      ? (s.entries?.(slotKey) ?? [])
      : (typeof s.entriesOfSlot === 'function' ? s.entriesOfSlot(slotKey) : s.entries?.(slotKey)) ?? []
    return [...raw]
  }, [slotKey, kind])
  const entries = useSlotProjection(slots, slotKey, getLocale, project, { watchLocale: true })
  const Anchor = (liveSpec?.inline ?? declared?.inline) === true ? 'span' : 'div'
  const specDisposed = typeof slots?.spec === 'function' && slots.spec(slotKey) === undefined
  const slotInjected = useMemo(
    () => bindSlotLevelInject(liveSpec?.inject, standardProps, opts?.hookContext),
    [liveSpec?.inject, standardProps, opts?.hookContext],
  )

  if (specDisposed) return h(Anchor, { 'data-slot': slotKey, style: ANCHOR_STYLE }, null)

  const renderGuarded = (entry, owner = ownerProps, children) => h(
    PluginSlotErrorBoundary,
    { key: `child:${entryIdentityKey(entry)}`, slotName: `${slotKey}:${entryIdOf(entry) ?? entryKeyOf(entry) ?? ''}`, resetKey: entry },
    h(PluginSlotComponent, { entry, owner, standardProps, slotInjected, getLocale }, children),
  )

  let content = null
  if (kind === 'single') {
    const winner = entries.filter(e => e && isReactComponent(e.component))
      .sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))[0]
    content = winner ? renderGuarded(winner) : (opts?.fallback ?? null)
  } else if (kind === 'keyed') {
    const winner = entries
      .filter(e => e && isReactComponent(e.component) && entryKeyOf(e) === opts?.entryKey)
      .sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))[0]
    content = winner ? renderGuarded(winner) : (opts?.fallback ?? null)
  } else if (kind === 'chain') {
    let elected = null
    if (opts?.fallbackOnly !== true) {
      const sorted = entries.filter(e => e && isReactComponent(e.component))
        .sort((a, b) => entryPriorityOf(a) - entryPriorityOf(b))
      for (const entry of sorted) {
        if (typeof entry.select !== 'function') continue
        let matched = null
        try {
          matched = entry.select(ownerProps)
        } catch (error) {
          console.error(`ds-bot: chain selector crashed in "${slotKey}":`, error)
          continue
        }
        if (matched !== null && matched !== undefined) {
          elected = renderGuarded(entry, { ...ownerProps, matched })
          break
        }
      }
    }
    if (opts?.overlay) {
      content = h(Fragment, null,
        h(Anchor, {
          'data-chain-overlay-fallback': slotKey,
          style: { display: elected === null ? 'contents' : 'none' },
        }, opts?.fallback ?? null),
        elected)
    } else {
      content = elected ?? (opts?.fallback ?? null)
    }
  } else if (kind === 'hoc') {
    const layers = selectHocLayers(entries, opts?.entryKey)
    content = layers.reduceRight(
      (inner, entry) => renderGuarded(entry, ownerProps, inner),
      opts?.children ?? null,
    )
  } else {
    const winners = selectChildListWinners(entries, opts?.only)
    content = winners.length > 0 ? winners.map(entry => renderGuarded(entry)) : (opts?.fallback ?? null)
  }

  return h(Anchor, { 'data-slot': slotKey, style: ANCHOR_STYLE }, content)
}

function PluginSlotComponent({ entry, owner, standardProps, slotInjected, getLocale, children }) {
  const boundT = useSlotLocale(getLocale, entryLocaleOf(entry))
  const storeInstance = resolveStoreInstance(entry)
  const storeProps = storeInstance
    ? {
        ...(isObservableSource(storeInstance) ? { useStore: makeSourceHook(storeInstance) } : {}),
        ...(storeInstance.actions ? { actions: storeInstance.actions } : {}),
      }
    : undefined
  const entryChildren = entryChildrenOf(entry)
  let childKitProps
  if (entryChildren && typeof entryChildren === 'object') {
    childKitProps = {
      renderSlot: boundEntryRenderSlot(entry),
      ...(Object.values(entryChildren).some(spec => spec?.kind === 'chain')
        ? { renderSlotChain: boundEntryRenderSlotChain(entry) }
        : {}),
    }
  }
  const injectedProps = resolveInjectProps(entry, storeInstance?.actions)
  const Comp = entry.component
  const merged = {
    ...standardProps,
    ...storeProps,
    ...childKitProps,
    ...(boundT ? { t: boundT } : {}),
    ...injectedProps,
    ...slotInjected,
    ...owner,
  }
  return children === undefined ? h(Comp, merged) : h(Comp, merged, children)
}

function PanelRow({ entry, wide, active, onSelectPanel, standardProps, getLocale }) {
  const id = entryIdOf(entry)
  const label = resolveLabel(entry)
  const size = wide ? 16 : 18
  const fallback = h(PluginSlotComponent, { entry, owner: { size, active }, standardProps, getLocale })
  const icon = typeof standardProps?.renderFactorySlot === 'function' && typeof id === 'string' && id !== ''
    ? standardProps.renderFactorySlot(PANEL_ICON_FACTORY, { id, size, active }, { fallback })
    : fallback
  return h('button', {
    type: 'button',
    className: 'bt-row bt-plugin-row',
    'data-plugin-panel': id,
    'aria-label': label,
    title: wide ? undefined : label,
    'aria-current': active ? 'page' : undefined,
    onClick: () => onSelectPanel(id),
  },
  h('span', { className: 'bt-plugin-row-ico', 'aria-hidden': true }, icon),
  wide ? h('span', { className: 'bt-row-title' }, label) : null)
}

export function PluginSidebarRows({
  slots,
  layout,
  getLocale,
  wide,
  standardProps,
  onSelectPanel,
  ownComponents,
  ownIds,
  ownRegistrants,
}) {
  const activePanelId = useActivePanelId(layout)
  const hostContext = useMemo(() => ({ slots, getLocale, standardProps }), [slots, getLocale, standardProps])
  const projectPanelList = useCallback((s) => {
    const raw = typeof s?.entriesOfSlot === 'function' ? s.entriesOfSlot(SIDEBAR_PANEL_LIST_SLOT) : s?.entries?.(SIDEBAR_PANEL_LIST_SLOT)
    return selectWinningEntries(raw, { ownComponents, ownIds, ownRegistrants, excludeIds: BUILTIN_SIDEBAR_PANEL_IDS })
  }, [ownComponents, ownIds, ownRegistrants])
  const projectMainPanels = useCallback((s) => {
    const raw = typeof s?.entriesOfSlot === 'function' ? s.entriesOfSlot(MAIN_PANEL_SLOT) : s?.entries?.(MAIN_PANEL_SLOT)
    return raw ?? []
  }, [])
  const projectEntries = useCallback((s) => {
    const raw = typeof s?.entriesOfSlot === 'function' ? s.entriesOfSlot(SIDEBAR_ENTRY_SLOT) : s?.entries?.(SIDEBAR_ENTRY_SLOT)
    return selectWinningEntries(raw, { ownComponents, ownIds, ownRegistrants })
  }, [ownComponents, ownIds, ownRegistrants])

  const panelRows = useSlotProjection(slots, SIDEBAR_PANEL_LIST_SLOT, getLocale, projectPanelList, { watchLocale: true })
  const mainPanels = useSlotProjection(slots, MAIN_PANEL_SLOT, getLocale, projectMainPanels)
  const sidebarEntries = useSlotProjection(slots, SIDEBAR_ENTRY_SLOT, getLocale, projectEntries, { watchLocale: true })

  const panelKeys = useMemo(
    () => new Set(mainPanels.map(entryKeyOf).filter(key => key !== undefined && key !== '')),
    [mainPanels],
  )
  if (panelRows.length === 0 && sidebarEntries.length === 0) return null

  return h(PluginSlotHostContext.Provider, { value: hostContext },
    panelRows.map((entry) => {
      const id = entryIdOf(entry)
      const key = `panel:${entryIdentityKey(entry)}`
      const active = id !== undefined && id === activePanelId
      const hasMain = id !== undefined && panelKeys.has(id)
      let content
      if (hasMain) {
        content = h(PanelRow, { entry, wide, active, onSelectPanel, standardProps, getLocale })
      } else {
        const size = wide ? 16 : 18
        const fallback = h(PluginSlotComponent, { entry, owner: { size, active, wide }, standardProps, getLocale })
        content = typeof standardProps?.renderFactorySlot === 'function' && typeof id === 'string' && id !== ''
          ? standardProps.renderFactorySlot(PANEL_ICON_FACTORY, { id, size, active }, { fallback })
          : fallback
      }
      return h(PluginSlotErrorBoundary, { key, slotName: `${SIDEBAR_PANEL_LIST_SLOT}:${id ?? ''}`, resetKey: entry }, content)
    }),
    sidebarEntries.map((entry) => {
      const id = entryIdOf(entry)
      const key = `entry:${entryIdentityKey(entry)}`
      return h(PluginSlotErrorBoundary, { key, slotName: `${SIDEBAR_ENTRY_SLOT}:${id ?? ''}`, resetKey: entry },
        h(PluginSlotComponent, { entry, owner: { wide }, standardProps, getLocale }))
    }))
}

export function PluginFooterActions({
  slots,
  getLocale,
  wide,
  standardProps,
  ownComponents,
  ownIds = OWN_FOOTER_ACTION_IDS,
  ownRegistrants,
}) {
  const hostContext = useMemo(() => ({ slots, getLocale, standardProps }), [slots, getLocale, standardProps])
  const projectFooter = useCallback((s) => {
    // Read raw `entries` so third-party actions remain visible here while `FooterShadow`
    // holds their cells inside DSH's hidden collapsed `_footArea`.
    const raw = s?.entries?.(SIDEBAR_FOOTER_ACTION_SLOT)
    return selectWinningEntries(raw, { ownComponents, ownIds, ownRegistrants })
  }, [ownComponents, ownIds, ownRegistrants])

  const entries = useSlotProjection(slots, SIDEBAR_FOOTER_ACTION_SLOT, getLocale, projectFooter, { watchLocale: true })
  if (entries.length === 0) return null

  return h(PluginSlotHostContext.Provider, { value: hostContext },
    h('div', { className: 'bt-plugin-footer-actions' },
      entries.map((entry) => {
        const id = entryIdOf(entry)
        const key = `foot:${entryIdentityKey(entry)}`
        return h(PluginSlotErrorBoundary, { key, slotName: `${SIDEBAR_FOOTER_ACTION_SLOT}:${id ?? ''}`, resetKey: entry },
          h(PluginSlotComponent, { entry, owner: { wide }, standardProps, getLocale }))
      })))
}

// While Bot mode is active, shadow every third-party `sidebar.footer.action` cell with a
// no-op component so DSH's hidden collapsed sidebar does not double-mount third-party
// components (e.g. duplicate listeners/popovers or rail icons overflowing a 0px track).
// Disposing this effect in Classic Agent mode restores every cell to DSH's native sidebar.
export function installFooterActionShadow(slots, {
  ownComponents = new Set(),
  ownIds = OWN_FOOTER_ACTION_IDS,
  ownRegistrants,
  priority = -100,
  windowMs = 1000,
  maxRegistrations = 20,
  backoffMs = 250,
  maxBackoffMs = 5000,
  now = () => Date.now(),
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  cancelTimer = id => clearTimeout(id),
  warn = message => console.warn(message),
} = {}) {
  if (
    typeof slots?.inject !== 'function'
    || typeof slots?.register !== 'function'
    || typeof slots?.entries !== 'function'
    || typeof slots?.subscribe !== 'function'
  ) {
    return () => {}
  }
  const allOwn = new Set(ownComponents)
  allOwn.add(FooterShadow)

  return slots.inject(SIDEBAR_FOOTER_ACTION_SLOT, () => {
    const active = new Map()
    let disposed = false
    let syncing = false
    let pending = false
    let microtaskQueued = false
    let backoffTimer = null
    let pendingAfterBackoff = false
    let consecutiveBackoffs = 0
    const timestamps = []

    const disposeOne = (id) => {
      const held = active.get(id)
      if (!held) return
      active.delete(id)
      try { held.dispose() } catch { /* ignore cleanup failure */ }
    }

    const scheduleSync = () => {
      if (disposed) return
      if (backoffTimer !== null) {
        pendingAfterBackoff = true
        return
      }
      if (syncing) {
        pending = true
        return
      }
      if (microtaskQueued) return
      microtaskQueued = true
      queueMicrotask(() => {
        microtaskQueued = false
        if (!disposed && backoffTimer === null) sync()
      })
    }

    const sync = () => {
      if (disposed || backoffTimer !== null) return
      if (syncing) { pending = true; return }
      syncing = true
      try {
        pending = false
        const allEntries = slots.entries(SIDEBAR_FOOTER_ACTION_SLOT) ?? []
        const byId = new Map()
        for (const entry of allEntries) {
          if (isOwnSlotEntry(entry, { ownComponents: allOwn, ownIds, ownRegistrants })) continue
          const id = entryIdOf(entry)
          if (typeof id !== 'string' || id === '') continue
          let list = byId.get(id)
          if (!list) byId.set(id, list = [])
          list.push(entry)
        }
        for (const id of Array.from(active.keys())) {
          if (!byId.has(id)) disposeOne(id)
        }
        for (const [id, thirdParty] of byId) {
          const minThirdParty = Math.min(...thirdParty.map(entryPriorityOf))
          const held = active.get(id)
          if (held && held.priority < minThirdParty) continue
          const t = now()
          while (timestamps.length > 0 && t - timestamps[0] >= windowMs) timestamps.shift()
          if (timestamps.length >= maxRegistrations) {
            consecutiveBackoffs += 1
            const oldest = timestamps[0]
            const windowRemaining = oldest === undefined ? 0 : Math.max(0, windowMs - (t - oldest))
            const expBackoff = Math.min(maxBackoffMs, backoffMs * (2 ** Math.min(consecutiveBackoffs - 1, 6)))
            const delayMs = Math.max(windowRemaining > 0 ? windowRemaining + 2 : 0, expBackoff)
            if (consecutiveBackoffs === 1) {
              warn(`ds-bot: footer action shadow for "${SIDEBAR_FOOTER_ACTION_SLOT}" exceeded ${maxRegistrations} registrations in ${windowMs}ms; backing off for ${delayMs}ms`)
            }
            pendingAfterBackoff = true
            backoffTimer = scheduleTimer(() => {
              backoffTimer = null
              if (disposed) return
              if (pendingAfterBackoff) {
                pendingAfterBackoff = false
                sync()
              }
            }, delayMs)
            return
          }
          timestamps.push(t)
          disposeOne(id)
          const cellEntries = allEntries.filter(entry => entryIdOf(entry) === id && entry.component !== FooterShadow)
          const nextPriority = freePriority(cellEntries, { id, priority })
          try {
            const dispose = slots.register({
              name: SIDEBAR_FOOTER_ACTION_SLOT,
              id,
              order: entryOrderOf(thirdParty[0]),
              priority: nextPriority,
            }, FooterShadow)
            active.set(id, { dispose, priority: nextPriority })
          } catch {
            // Restricted host refused registration; leave unshadowed while TeamSidebar still renders it.
          }
        }
        consecutiveBackoffs = 0
      } finally {
        syncing = false
        if (pending && !disposed && backoffTimer === null) {
          pending = false
          scheduleSync()
        }
      }
    }

    const unsubscribe = slots.subscribe(SIDEBAR_FOOTER_ACTION_SLOT, scheduleSync)
    sync()
    return () => {
      disposed = true
      if (backoffTimer !== null) {
        cancelTimer(backoffTimer)
        backoffTimer = null
      }
      pendingAfterBackoff = false
      unsubscribe()
      for (const id of Array.from(active.keys())) disposeOne(id)
    }
  })
}

function safeTabTitle(source, fallback, ...args) {
  try {
    const value = typeof source === 'function' ? source(...args) : source
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value)
  } catch {
    // Fall back to the tab kind when a third-party title thunk throws.
  }
  return fallback
}

// Bridge third-party right-sidebar page tabs (`ctx.sidebarRightTabs` -> `sidebar.right.pane.tab`)
// into DS Bot's right-panel `+` menu so users can open them in DSH's native right sidebar.
export function installRightTabBridge(ctx) {
  if (typeof ctx?.inject !== 'function') return () => {}
  let disposed = false
  let activeCleanup = null
  const teardown = () => {
    const fn = activeCleanup
    activeCleanup = null
    fn?.()
  }
  const fiber = ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
    if (disposed) return
    scope.effect(() => {
      if (disposed) return undefined
      const tabs = scope.sidebarRightTabs
      let disposers = []
      const clear = () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* ignore cleanup failure */ }
        }
        disposers = []
      }
      const sync = () => {
        if (disposed) return
        clear()
        const collected = []
        const seenKinds = new Set()
        if (typeof tabs?.guide === 'function') {
          for (const box of tabs.guide() ?? []) {
            const kind = box?.kind
            if (typeof kind !== 'string' || kind === '' || BUILTIN_RIGHT_TAB_KINDS.has(kind) || seenKinds.has(kind)) continue
            seenKinds.add(kind)
            collected.push({
              kind,
              order: Number.isFinite(box.order) ? box.order : 100,
              icon: isReactComponent(box.icon) ? box.icon : undefined,
              label: () => safeTabTitle(box.title, kind),
            })
          }
        }
        if (typeof tabs?.entries === 'function') {
          for (const def of tabs.entries() ?? []) {
            const kind = def?.kind
            if (typeof kind !== 'string' || kind === '' || BUILTIN_RIGHT_TAB_KINDS.has(kind) || seenKinds.has(kind)) continue
            // Resource-only viewers declare URI patterns and are opened via openResource, not openTab.
            if (Array.isArray(def.patterns) && def.patterns.length > 0) continue
            if (def.priority === 'builtin' || def.priority === 'fallback') continue
            seenKinds.add(kind)
            collected.push({
              kind,
              order: 100,
              icon: undefined,
              label: () => safeTabTitle(def.title, kind, `sidebar://${kind}`),
            })
          }
        }
        for (const item of collected) {
          try {
            disposers.push(registerSideApp({
              id: `dsh-right:${item.kind}`,
              order: 200 + item.order,
              label: item.label,
              icon: item.icon,
              source: 'plugin',
              onOpen: ({ actions }) => {
                actions?.closePanel?.()
                try {
                  callServiceMethod(scope, 'sidebarRight', 'openTab', item.kind)
                } catch (error) {
                  actions?.reportError?.(error, 'right-sidebar')
                }
              },
            }))
          } catch {
            // Skip invalid or colliding third-party right-tab registrations.
          }
        }
      }
      const off = typeof tabs?.subscribe === 'function' ? tabs.subscribe(sync) : () => {}
      sync()
      const cleanup = () => {
        off?.()
        clear()
      }
      activeCleanup = cleanup
      return () => {
        if (activeCleanup === cleanup) activeCleanup = null
        cleanup()
      }
    }, 'ds-bot: third-party right-sidebar tab bridge')
  })
  return () => {
    disposed = true
    teardown()
    fiber.dispose()
  }
}

export const PLUGIN_SIDEBAR_SLOTS_CSS = `
.bt-side:not(.bt-rail) .bt-plugin-row{min-height:36px;padding:6px 10px}
.bt-plugin-row-ico{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--bt-ink-2)}
.bt-plugin-row[aria-current=page] .bt-plugin-row-ico{color:var(--bt-ink)}
.bt-leftcol-foot{flex-wrap:wrap}
.bt-plugin-footer-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;max-width:100%;flex:1 1 auto;overflow-wrap:anywhere}
.bt-plugin-footer-actions:empty{display:none}
.bt-plugin-footer-actions>*{min-width:0;max-width:100%}
.bt-leftcol-foot-rail .bt-plugin-footer-actions{flex-direction:column;flex:none;gap:8px}
`
