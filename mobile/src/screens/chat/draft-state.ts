import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

// Interactive cards live in virtualized chat rows, and ChatView remounts on every
// chat switch. Non-sensitive card drafts live in an external bounded LRU store keyed
// by chatKey so unfinished input survives scrolling and switching chats, while host
// switches and sign-out clear the store. Secrets never enter this store.
export type Drafts = Map<string, unknown>

export const CARD_DRAFTS_KEPT = 16

const chatDrafts = new Map<string, Drafts>()
const mountedDraftCounts = new Map<string, number>()
const draftListeners = new Set<() => void>()
let draftVersion = 0

function notifyDraftStore(): void {
  draftVersion += 1
  for (const listener of [...draftListeners]) listener()
}

export function subscribeChatDrafts(listener: () => void): () => void {
  draftListeners.add(listener)
  return () => { draftListeners.delete(listener) }
}

export function chatDraftsVersion(): number {
  return draftVersion
}

export function hostIdOfChatKey(chatKey: string): string {
  const match = chatKey.match(/^(.*?):(?:bot|room|agent|inbox):/)
  if (match !== null) return match[1]
  const colon = chatKey.indexOf(':')
  return colon >= 0 ? chatKey.slice(0, colon) : ''
}

// Resolves which external draft Map an Inbox row writes to.
// Room cards and bot main-session cards share the chat's Map so unfinished input
// carries across "Open in chat"; background-task question/view cards use an
// isolated `:inbox:${sessionId}` Map so ChatView's keepDrafts on the bot's main
// chat Map cannot evict them while the Inbox modal sits over ChatView.
export function inboxRowDraftKey(
  hostId: string,
  row: { kind: string; roomId?: string; botId?: string; sessionId?: string },
  botSessionId?: string,
  target?: { kind: 'bot' | 'room'; id: string } | null,
): string | null {
  if (hostId === '') return null
  if (row.kind === 'question' || row.kind === 'view') {
    if (row.roomId !== undefined && row.roomId !== '') return `${hostId}:room:${row.roomId}`
    if (
      row.botId !== undefined
      && row.botId !== ''
      && botSessionId !== undefined
      && botSessionId !== ''
      && row.sessionId === botSessionId
    ) {
      return `${hostId}:bot:${row.botId}`
    }
    if (row.sessionId !== undefined && row.sessionId !== '') return `${hostId}:inbox:${row.sessionId}`
  }
  return target !== null && target !== undefined ? `${hostId}:${target.kind}:${target.id}` : null
}

function touchChatDrafts(chatKey: string): Drafts | undefined {
  const existing = chatDrafts.get(chatKey)
  if (existing === undefined) return undefined
  chatDrafts.delete(chatKey)
  chatDrafts.set(chatKey, existing)
  return existing
}

function ensureChatDrafts(chatKey: string): Drafts {
  const existing = touchChatDrafts(chatKey)
  if (existing !== undefined) return existing
  const next: Drafts = new Map()
  chatDrafts.set(chatKey, next)
  return next
}

function evictInactiveDrafts(limit = CARD_DRAFTS_KEPT): void {
  const cap = Math.max(1, limit)
  if (chatDrafts.size <= cap) return
  for (const key of [...chatDrafts.keys()]) {
    if (chatDrafts.size <= cap) break
    // Never evict a Map that is currently retained by a mounted screen/card;
    // eviction runs once its last mounted consumer unmounts.
    if ((mountedDraftCounts.get(key) ?? 0) > 0) continue
    chatDrafts.delete(key)
  }
}

export function retainChatDrafts(chatKey: string, map?: Drafts): () => void {
  mountedDraftCounts.set(chatKey, (mountedDraftCounts.get(chatKey) ?? 0) + 1)
  if (map !== undefined) {
    const current = chatDrafts.get(chatKey)
    if (current === undefined) {
      // Re-attach if an eviction ran between render and passive effect commit.
      chatDrafts.set(chatKey, map)
    } else if (current !== map) {
      // Another Map replaced chatKey before mount; notify so useChatDrafts
      // re-syncs to the indexed Map instead of writing into a detached one.
      notifyDraftStore()
    }
  }
  touchChatDrafts(chatKey)
  return () => {
    const next = (mountedDraftCounts.get(chatKey) ?? 0) - 1
    if (next > 0) {
      mountedDraftCounts.set(chatKey, next)
    } else {
      mountedDraftCounts.delete(chatKey)
      // Mark the just-unmounted chat as most recently used before trimming
      // older inactive entries so returning to it preserves its drafts.
      touchChatDrafts(chatKey)
      evictInactiveDrafts()
    }
  }
}

export function draftsForChat(chatKey: string, limit = CARD_DRAFTS_KEPT): Drafts {
  const existing = touchChatDrafts(chatKey)
  if (existing !== undefined) return existing
  const next: Drafts = new Map()
  chatDrafts.set(chatKey, next)
  evictInactiveDrafts(limit)
  return next
}

export function hasChatDrafts(chatKey: string): boolean {
  return chatDrafts.has(chatKey)
}

export function clearHostDrafts(hostId: string): void {
  let cleared = false
  for (const [key, map] of [...chatDrafts.entries()]) {
    if (hostIdOfChatKey(key) === hostId) {
      map.clear()
      chatDrafts.delete(key)
      cleared = true
    }
  }
  if (cleared) notifyDraftStore()
}

export function clearAllChatDrafts(): void {
  if (chatDrafts.size === 0) return
  for (const map of chatDrafts.values()) map.clear()
  chatDrafts.clear()
  notifyDraftStore()
}

// Subscribes a mounted screen to clearHostDrafts / clearAllChatDrafts so that
// clearing drops stale input in mounted cards and routes subsequent edits into
// a freshly indexed Map instead of a detached one. Retaining the chatKey in an
// effect prevents LRU eviction from detaching a mounted Map while >16 rows render.
export function useChatDrafts(chatKey: string): Drafts {
  const version = useSyncExternalStore(subscribeChatDrafts, chatDraftsVersion)
  const drafts = useMemo(() => ensureChatDrafts(chatKey), [chatKey, version])
  useEffect(() => retainChatDrafts(chatKey, drafts), [chatKey, drafts])
  return drafts
}

export function viewDraftIdentity(
  view?: { id?: string; callId?: string } | null,
  rowKey?: string,
): string | undefined {
  const id = view?.id !== undefined && view.id !== '' ? view.id : undefined
  const callId = view?.callId !== undefined && view.callId !== '' ? view.callId : undefined
  const fallback = rowKey !== undefined && rowKey !== '' ? rowKey : undefined
  return id ?? callId ?? fallback
}

export function viewDraftKey(
  sessionId: string,
  view?: { id?: string; callId?: string } | null,
  rowKey?: string,
  options?: { displayOnly?: boolean },
): string | undefined {
  const identity = viewDraftIdentity(view, rowKey)
  if (identity === undefined) return undefined
  const prefix = options?.displayOnly === true ? 'display-view' : 'view'
  return `${prefix}:${sessionId}:${identity}`
}

const DraftContext = createContext<Drafts | null>(null)
export const DraftProvider = DraftContext.Provider
export const useDrafts = (): Drafts | null => useContext(DraftContext)

const draftEntryListeners = new WeakMap<Drafts, Map<string, Set<() => void>>>()

export function subscribeDraftEntry(drafts: Drafts, key: string, listener: () => void): () => void {
  let byKey = draftEntryListeners.get(drafts)
  if (byKey === undefined) {
    byKey = new Map()
    draftEntryListeners.set(drafts, byKey)
  }
  let set = byKey.get(key)
  if (set === undefined) {
    set = new Set()
    byKey.set(key, set)
  }
  set.add(listener)
  return () => {
    const currentByKey = draftEntryListeners.get(drafts)
    const currentSet = currentByKey?.get(key)
    if (currentSet === undefined) return
    currentSet.delete(listener)
    if (currentSet.size === 0) currentByKey!.delete(key)
    if (currentByKey!.size === 0) draftEntryListeners.delete(drafts)
  }
}

function notifyDraftEntry(drafts: Drafts, key: string): void {
  const set = draftEntryListeners.get(drafts)?.get(key)
  if (set === undefined) return
  for (const listener of [...set]) listener()
}

type Initial<T> = T | (() => T)
const initialOf = <T>(initial: Initial<T>): T => typeof initial === 'function' ? (initial as () => T)() : initial

// A card without an identity has no key: it keeps plain state and never shares a draft.
export function usePersistentState<T>(key: string | undefined, initial: Initial<T>): [T, (next: T | ((prev: T) => T)) => void] {
  const drafts = useDrafts()
  const initialRef = useRef(initial)
  initialRef.current = initial
  const read = () => key !== undefined && drafts?.has(key) ? drafts.get(key) as T : initialOf(initialRef.current)
  const [value, setValue] = useState<T>(read)
  const valueRef = useRef(value)
  valueRef.current = value
  useEffect(() => {
    const next = read()
    valueRef.current = next
    setValue(next)
    if (drafts === null || key === undefined) return
    return subscribeDraftEntry(drafts, key, () => {
      const latest = read()
      if (Object.is(valueRef.current, latest)) return
      valueRef.current = latest
      setValue(latest)
    })
  }, [drafts, key])
  const set = useCallback((next: T | ((prev: T) => T)) => {
    if (drafts !== null && key !== undefined) {
      const base = drafts.has(key) ? drafts.get(key) as T : valueRef.current
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(base) : next
      drafts.set(key, resolved)
      valueRef.current = resolved
      setValue(resolved)
      notifyDraftEntry(drafts, key)
      return
    }
    setValue(prev => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
      valueRef.current = resolved
      return resolved
    })
  }, [drafts, key])
  return [value, set]
}

const under = (key: string, prefix: string): boolean => key === prefix || key.startsWith(`${prefix}/`)

export function clearDrafts(drafts: Drafts | null, prefix: string | undefined): void {
  if (drafts === null || prefix === undefined) return
  for (const key of [...drafts.keys()]) {
    if (under(key, prefix)) {
      drafts.delete(key)
      notifyDraftEntry(drafts, key)
    }
  }
}

// Migrates a draft entry (and any nested `/...` subkeys) from one prefix to another,
// preserving existing values at the destination prefix if already populated.
export function migrateDraftPrefix(drafts: Drafts, fromPrefix: string, toPrefix: string): void {
  if (fromPrefix === toPrefix) return
  for (const [key, value] of [...drafts.entries()]) {
    if (!under(key, fromPrefix)) continue
    const nextKey = `${toPrefix}${key.slice(fromPrefix.length)}`
    drafts.delete(key)
    notifyDraftEntry(drafts, key)
    if (!drafts.has(nextKey)) {
      drafts.set(nextKey, value)
      notifyDraftEntry(drafts, nextKey)
    }
  }
}

// Drops the drafts of one kind whose request is no longer waiting.
export function keepDrafts(drafts: Drafts, kind: string, waiting: string[]): void {
  for (const key of [...drafts.keys()]) {
    if (key.startsWith(kind) && !waiting.some(prefix => under(key, prefix))) {
      drafts.delete(key)
      notifyDraftEntry(drafts, key)
    }
  }
}

const isTailFallbackKey = (key: string, kind: string): boolean => {
  if (!key.startsWith(kind)) return false
  const slash = key.indexOf('/', kind.length)
  const base = slash === -1 ? key : key.slice(0, slash)
  return base.endsWith(':tail')
}

// Prunes settled drafts of one kind across cached per-chat Maps belonging to hostId.
// When inboxOnly is true, only isolated `:inbox:` Maps are fully pruned so ChatView's
// inline view drafts in `:bot:`/`:room:` Maps are not disturbed; if includeTailFallback
// is also set, settled `view:<sessionId>:tail` fallback keys are pruned across all host Maps.
export function keepHostDrafts(
  hostId: string,
  kind: string,
  waiting: string[],
  options?: { inboxOnly?: boolean; includeTailFallback?: boolean },
): void {
  if (hostId === '') return
  const inboxPrefix = `${hostId}:inbox:`
  for (const [key, map] of chatDrafts.entries()) {
    if (hostIdOfChatKey(key) !== hostId) continue
    if (options?.inboxOnly === true && !key.startsWith(inboxPrefix)) {
      if (options.includeTailFallback === true) {
        for (const draftKey of [...map.keys()]) {
          if (isTailFallbackKey(draftKey, kind) && !waiting.some(prefix => under(draftKey, prefix))) {
            map.delete(draftKey)
            notifyDraftEntry(map, draftKey)
          }
        }
      }
      continue
    }
    keepDrafts(map, kind, waiting)
  }
}
