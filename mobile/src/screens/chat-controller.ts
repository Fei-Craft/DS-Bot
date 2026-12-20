import { canCarryBackfilledRoomHistory, roomHeadPart } from '../team/chat-cache.ts'
import { PreviewError, attachmentOpenMode, type FilePreview, type FileRef } from '../team/file-preview.ts'
import { keysOf, outboxWindow, reconcileOutbox, type Outgoing } from './chat/rows.ts'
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
  const prevKeys = keysOf(prev)
  const known = new Map(prev.map((item, index) => [prevKeys[index], item]))
  const nextKeys = keysOf(next)
  let same = prev.length === next.length
  const merged = next.map((item, index) => {
    const old = known.get(nextKeys[index])
    if (old !== undefined && JSON.stringify(old) === JSON.stringify(item)) {
      if (prev[index] !== old) same = false
      return old
    }
    same = false
    return item
  })
  return same ? prev : merged
}

export function computeRefreshedChatPageState(
  prev: ChatPageState,
  next: ChatPage,
  opts: { chatKey: string; carryBackfill: boolean; resetHistory: boolean; cursor: unknown },
): ChatPageState {
  if (opts.carryBackfill && prev.key === opts.chatKey && prev.page !== null && canCarryBackfilledRoomHistory(prev.page, next)) {
    return {
      key: opts.chatKey,
      older: [...prev.older, ...prev.page.items],
      cursor: prev.cursor,
      page: next,
    }
  }
  return {
    key: opts.chatKey,
    older: prev.key === opts.chatKey && !opts.resetHistory ? prev.older : [],
    cursor: opts.cursor,
    page: prev.key === opts.chatKey && prev.page !== null && prev.page.sessionId === next.sessionId
      ? { ...next, items: keepSameItems(prev.page.items, next.items) }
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
