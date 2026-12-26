import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

// Interactive cards live in virtualized chat rows, and ChatView remounts on every
// chat switch. Non-sensitive card drafts live in an external bounded LRU store keyed
// by chatKey so unfinished input survives scrolling and switching chats, while host
// switches and sign-out clear the store. Secrets never enter this store.
export type Drafts = Map<string, unknown>

export const CARD_DRAFTS_KEPT = 16

const chatDrafts = new Map<string, Drafts>()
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

export function draftsForChat(chatKey: string, limit = CARD_DRAFTS_KEPT): Drafts {
  const existing = chatDrafts.get(chatKey)
  if (existing !== undefined) {
    chatDrafts.delete(chatKey)
    chatDrafts.set(chatKey, existing)
    return existing
  }
  const next: Drafts = new Map()
  chatDrafts.set(chatKey, next)
  const cap = Math.max(1, limit)
  while (chatDrafts.size > cap) {
    const oldest = chatDrafts.keys().next().value
    if (oldest === undefined) break
    chatDrafts.delete(oldest)
  }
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
// a freshly indexed Map instead of a detached one.
export function useChatDrafts(chatKey: string): Drafts {
  const version = useSyncExternalStore(subscribeChatDrafts, chatDraftsVersion)
  return useMemo(() => draftsForChat(chatKey), [chatKey, version])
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
): string | undefined {
  const identity = viewDraftIdentity(view, rowKey)
  return identity === undefined ? undefined : `view:${sessionId}:${identity}`
}

const DraftContext = createContext<Drafts | null>(null)
export const DraftProvider = DraftContext.Provider
export const useDrafts = (): Drafts | null => useContext(DraftContext)

type Initial<T> = T | (() => T)
const initialOf = <T>(initial: Initial<T>): T => typeof initial === 'function' ? (initial as () => T)() : initial

// A card without an identity has no key: it keeps plain state and never shares a draft.
export function usePersistentState<T>(key: string | undefined, initial: Initial<T>): [T, (next: T | ((prev: T) => T)) => void] {
  const drafts = useDrafts()
  const read = () => key !== undefined && drafts?.has(key) ? drafts.get(key) as T : initialOf(initial)
  const [value, setValue] = useState<T>(read)
  useEffect(() => { setValue(read()) }, [drafts, key])
  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue(prev => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
      if (key !== undefined) drafts?.set(key, resolved)
      return resolved
    })
  }, [drafts, key])
  return [value, set]
}

const under = (key: string, prefix: string): boolean => key === prefix || key.startsWith(`${prefix}/`)

export function clearDrafts(drafts: Drafts | null, prefix: string | undefined): void {
  if (drafts === null || prefix === undefined) return
  for (const key of [...drafts.keys()]) if (under(key, prefix)) drafts.delete(key)
}

// Drops the drafts of one kind whose request is no longer waiting.
export function keepDrafts(drafts: Drafts, kind: string, waiting: string[]): void {
  for (const key of [...drafts.keys()]) {
    if (key.startsWith(kind) && !waiting.some(prefix => under(key, prefix))) drafts.delete(key)
  }
}

// Prunes settled drafts of one kind across cached per-chat Maps belonging to hostId.
// When inboxOnly is true, only isolated `:inbox:` Maps are pruned so ChatView's
// inline view drafts in `:bot:`/`:room:` Maps are not disturbed.
export function keepHostDrafts(
  hostId: string,
  kind: string,
  waiting: string[],
  options?: { inboxOnly?: boolean },
): void {
  if (hostId === '') return
  const inboxPrefix = `${hostId}:inbox:`
  for (const [key, map] of chatDrafts.entries()) {
    if (hostIdOfChatKey(key) !== hostId) continue
    if (options?.inboxOnly === true && !key.startsWith(inboxPrefix)) continue
    keepDrafts(map, kind, waiting)
  }
}
