import { canCarryBackfilledRoomHistory, roomHeadPart } from '../team/chat-cache.ts'
import { PreviewError, attachmentOpenMode, type FilePreview, type FileRef } from '../team/file-preview.ts'
import { deepEqual, keepSame, outboxWindow, reconcileOutbox, type Outgoing } from './chat/rows.ts'
import type { ChatItem } from './chat/items.tsx'

export type ChatKind = 'bot' | 'room' | 'agent'

export interface ChatPage {
  sessionId?: string
  items: ChatItem[]
  cursor: unknown
  read: number
  tip?: { part?: number; sessionId?: string }
}

export interface ChatPageState {
  key: string
  page: ChatPage | null
  older: ChatItem[]
  cursor: unknown
}

export function historyHead(kind: ChatKind, page?: ChatPage): string | number | null | undefined {
  if (page === undefined) return undefined
  return kind === 'room' ? roomHeadPart(page.cursor) : (page.sessionId ?? null)
}

export function pageWindow(kind: ChatKind, page: ChatPage) {
  return outboxWindow(historyHead(kind, page), page.read, page.cursor, kind === 'agent')
}

export function keepSameItems(prev: ChatItem[], next: ChatItem[]): ChatItem[] {
  return keepSame(prev, next)
}

export function appendFeedChatItem(
  prev: ChatPageState,
  chatKey: string,
  item: ChatItem,
  isRoom = false,
): ChatPageState {
  if (prev.key !== chatKey || prev.page === null) return prev
  if (isRoom && prev.page.tip?.part !== undefined) {
    const headPart = roomHeadPart(prev.page.cursor)
    if (headPart !== undefined && headPart < prev.page.tip.part) return prev
  }
  if (prev.page.items.some(it => it.seq !== undefined && it.seq === item.seq)) return prev
  return { ...prev, page: { ...prev.page, items: [...prev.page.items, item] } }
}

function hasStableItemIdentity(item: ChatItem): boolean {
  return item.seq !== undefined
    || (item.id !== undefined && item.id !== '')
    || (item.requestId !== undefined && item.requestId !== '')
}

function trimCarriedTailOverlap(prevItems: ChatItem[], nextItems: ChatItem[]): ChatItem[] {
  const maxOverlap = Math.min(prevItems.length, nextItems.length)
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matched = true
    for (let i = 0; i < overlap; i += 1) {
      const prevItem = prevItems[prevItems.length - overlap + i]
      const nextItem = nextItems[i]
      if (!hasStableItemIdentity(prevItem) || !hasStableItemIdentity(nextItem) || !deepEqual(prevItem, nextItem)) {
        matched = false
        break
      }
    }
    if (matched) return prevItems.slice(0, prevItems.length - overlap)
  }
  return prevItems
}

export function computeRefreshedChatPageState(
  prev: ChatPageState,
  next: ChatPage,
  opts: {
    chatKey: string
    carryBackfill: boolean
    resetHistory: boolean
    cursor: unknown
    keepItems?: (prev: ChatItem[], next: ChatItem[]) => ChatItem[]
  },
): ChatPageState {
  if (opts.carryBackfill && prev.key === opts.chatKey && prev.page !== null && canCarryBackfilledRoomHistory(prev.page, next)) {
    const carried = trimCarriedTailOverlap(prev.page.items, next.items)
    return {
      key: opts.chatKey,
      older: [...prev.older, ...carried],
      cursor: prev.cursor,
      page: next,
    }
  }
  return {
    key: opts.chatKey,
    older: prev.key === opts.chatKey && !opts.resetHistory ? prev.older : [],
    cursor: opts.cursor,
    page: prev.key === opts.chatKey && prev.page !== null && prev.page.sessionId === next.sessionId
      ? { ...next, items: (opts.keepItems ?? keepSameItems)(prev.page.items, next.items) }
      : next,
  }
}

export function reconcileVisibleOutbox(pending: Outgoing[], page: ChatPage | null, kind: ChatKind): Outgoing[] {
  if (pending.length === 0 || page === null) return pending
  return reconcileOutbox(pending, page.items, pageWindow(kind, page))
}

export function cleanupSettledOutbox(prev: Outgoing[], next: Outgoing[]): void {
  if (next === prev) return
  const kept = new Set(next.map(o => o.item.localId))
  for (const entry of prev) {
    if (!kept.has(entry.item.localId)) {
      for (const att of entry.attachments) att.item.cleanup?.()
    }
  }
}

export interface AttachmentOpenDeps {
  isAndroid: boolean
  sessionId: string
  saveFile: (file: FileRef) => void
  readLongMessage: (file: FileRef) => void
  abortPreviousPreview: () => void
  setActivePreviewController: (controller: AbortController) => void
  setFileError: (error: string | null) => void
  setPreview: (preview: { name: string; body?: FilePreview; error?: string } | null) => void
  readFilePreview: (file: FileRef, sessionId: string, signal: AbortSignal) => Promise<FilePreview>
  translate: (key: string) => string
}

export function openChatAttachment(file: FileRef, deps: AttachmentOpenDeps): 'save' | 'text' | 'preview' {
  const mode = attachmentOpenMode(file, deps.isAndroid)
  if (mode === 'save') {
    deps.saveFile(file)
    return 'save'
  }
  if (mode === 'text') {
    deps.readLongMessage(file)
    return 'text'
  }
  deps.abortPreviousPreview()
  const request = new AbortController()
  deps.setActivePreviewController(request)
  deps.setFileError(null)
  deps.setPreview({ name: file.name })
  void deps.readFilePreview(file, deps.sessionId, request.signal).then(body => {
    if (!request.signal.aborted) deps.setPreview({ name: file.name, body })
  }, failure => {
    if (request.signal.aborted) return
    const msg = failure instanceof PreviewError
      ? deps.translate(failure.kind === 'too-large' ? 'This file is too large to preview' : 'This file cannot be read here')
      : ((failure as { message?: string })?.message || deps.translate('This file cannot be read here'))
    deps.setPreview({ name: file.name, error: msg })
  })
  return 'preview'
}
