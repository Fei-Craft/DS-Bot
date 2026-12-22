import type { BinaryCall } from '../../team/context.tsx'
import {
  abortStagedAttachment,
  formatBytes,
  uploadAttachment,
  type PickedAttachment,
  type UploadOptions,
  type UploadedStage,
} from '../../team/upload.ts'
import { checkDocumentCount, MAX_DOCUMENTS } from './documents.ts'
import { hostIdOfChatKey } from './draft-state.ts'

export interface DraftAttachmentHandle {
  uploadId?: string
  stagedId?: string
  abort?: AbortController
  promise?: Promise<UploadedStage>
}

export interface DraftAttachment {
  item: PickedAttachment
  status: 'queued' | 'uploading' | 'ready' | 'error'
  progress: number
  stagedId?: string
  uploadId?: string
  error?: string
  promise?: Promise<UploadedStage>
  abort?: AbortController
  handle: DraftAttachmentHandle
}

export type AttachmentKind = PickedAttachment['kind']
export type AttachmentCall = (endpoint: string, payload?: unknown) => Promise<unknown>
export type AttachmentUploadFn = (item: PickedAttachment, options: UploadOptions) => Promise<UploadedStage>
export type AttachmentAbortFn = (call: AttachmentCall, target: { uploadId?: string; id?: string }) => Promise<void>

export interface AttachmentTransport {
  call: AttachmentCall
  callBinary?: BinaryCall
  canChunkUpload: boolean
  uploadFn?: AttachmentUploadFn
  abortFn?: AttachmentAbortFn
}

export interface EnqueueAttachmentOptions extends AttachmentTransport {
  canAttachImages: boolean
  canAttachFiles: boolean
  maxImageBytes: number
  maxFileBytes: number
  translate?: (message: string) => string
}

export const MAX_CONCURRENT_PRE_UPLOADS = 2

interface AttachmentChatEntry {
  hostId: string
  attachments: DraftAttachment[]
  transport: AttachmentTransport
}

interface QueuedUpload {
  chatKey: string
  id: string
}

const EMPTY: DraftAttachment[] = []

// External per-chat attachment store keyed by chatKey (`${hostDeviceId}:${kind}:${id}`).
// Composer unmounts on every chat switch, so keeping uploads and staged entries here
// lets pre-uploads finish in the background while enforcing the host's separate 20-entry
// caps for staged images (`staged`) and staged files (`stagedFiles`).
const entries = new Map<string, AttachmentChatEntry>()
// Attachments detached by takeDraftAttachments for an in-flight outbox send.
// They still occupy host staged slots until `send` claims them, the send is
// discarded, or the host is cleared.
const inflightOutbox = new Map<DraftAttachment, { hostId: string; kind: AttachmentKind }>()
const listeners = new Map<string, Set<() => void>>()
let pendingQueue: QueuedUpload[] = []
let activeUploads = 0

function notify(chatKey: string): void {
  const set = listeners.get(chatKey)
  if (set === undefined) return
  for (const listener of [...set]) listener()
}

function touchEntry(chatKey: string): AttachmentChatEntry | undefined {
  const entry = entries.get(chatKey)
  if (entry === undefined) return undefined
  entries.delete(chatKey)
  entries.set(chatKey, entry)
  return entry
}

function abortAndCleanup(
  attachment: DraftAttachment,
  call: AttachmentCall,
  abortFn: AttachmentAbortFn = abortStagedAttachment,
): void {
  attachment.handle.abort?.abort()
  const uploadId = attachment.handle.uploadId ?? attachment.uploadId
  const stagedId = attachment.handle.stagedId ?? attachment.stagedId
  if (uploadId || stagedId) {
    void abortFn(call, { uploadId, id: stagedId })
  }
  attachment.item.cleanup?.()
}

function removeQueued(chatKey: string, id?: string): void {
  pendingQueue = pendingQueue.filter(job => (
    id === undefined ? job.chatKey !== chatKey : !(job.chatKey === chatKey && job.id === id)
  ))
}

function patchAttachment(chatKey: string, id: string, patch: Partial<DraftAttachment>): void {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return
  let changed = false
  const next = chatEntry.attachments.map(entry => {
    if (entry.item.id !== id) return entry
    changed = true
    return { ...entry, ...patch }
  })
  if (!changed) return
  chatEntry.attachments = next
  notify(chatKey)
}

function evictChatEntry(chatKey: string, overrideCall?: AttachmentCall): void {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return
  entries.delete(chatKey)
  removeQueued(chatKey)
  const call = overrideCall ?? chatEntry.transport.call
  const abortFn = chatEntry.transport.abortFn ?? abortStagedAttachment
  for (const attachment of chatEntry.attachments) {
    abortAndCleanup(attachment, call, abortFn)
  }
  notify(chatKey)
}

function evictChatKind(chatKey: string, kind: AttachmentKind, overrideCall?: AttachmentCall): void {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return
  const evicted: DraftAttachment[] = []
  const kept: DraftAttachment[] = []
  for (const attachment of chatEntry.attachments) {
    if (attachment.item.kind === kind) evicted.push(attachment)
    else kept.push(attachment)
  }
  if (evicted.length === 0) return
  if (kept.length === 0) {
    entries.delete(chatKey)
  } else {
    chatEntry.attachments = kept
  }
  const call = overrideCall ?? chatEntry.transport.call
  const abortFn = chatEntry.transport.abortFn ?? abortStagedAttachment
  for (const attachment of evicted) {
    removeQueued(chatKey, attachment.item.id)
    abortAndCleanup(attachment, call, abortFn)
  }
  notify(chatKey)
}

function totalHostDraftsByKind(hostId: string, kind: AttachmentKind): number {
  let total = 0
  for (const entry of entries.values()) {
    if (entry.hostId !== hostId) continue
    for (const attachment of entry.attachments) {
      if (attachment.item.kind === kind) total += 1
    }
  }
  return total
}

function totalHostOutboxByKind(hostId: string, kind: AttachmentKind): number {
  let total = 0
  for (const info of inflightOutbox.values()) {
    if (info.hostId === hostId && info.kind === kind) total += 1
  }
  return total
}

function totalHostAttachments(hostId: string, kind?: AttachmentKind): number {
  if (kind !== undefined) {
    return totalHostDraftsByKind(hostId, kind) + totalHostOutboxByKind(hostId, kind)
  }
  return totalHostDraftsByKind(hostId, 'file')
    + totalHostOutboxByKind(hostId, 'file')
    + totalHostDraftsByKind(hostId, 'image')
    + totalHostOutboxByKind(hostId, 'image')
}

function evictOldestInactiveForHost(
  hostId: string,
  activeChatKey: string,
  kind: AttachmentKind,
  incomingCount: number,
): void {
  if (incomingCount <= 0) return
  while (totalHostAttachments(hostId, kind) + incomingCount > MAX_DOCUMENTS) {
    let victim: string | undefined
    for (const [key, entry] of entries.entries()) {
      if (key === activeChatKey || entry.hostId !== hostId) continue
      if (!entry.attachments.some(attachment => attachment.item.kind === kind)) continue
      victim = key
      break
    }
    if (victim === undefined) break
    evictChatKind(victim, kind)
  }
}

function pumpUploads(): void {
  while (activeUploads < MAX_CONCURRENT_PRE_UPLOADS && pendingQueue.length > 0) {
    const job = pendingQueue.shift()!
    const chatEntry = entries.get(job.chatKey)
    if (chatEntry === undefined) continue
    const entry = chatEntry.attachments.find(a => a.item.id === job.id)
    if (entry === undefined || entry.status !== 'queued') continue

    activeUploads += 1
    let slotReleased = false
    const releaseSlot = () => {
      if (slotReleased) return
      slotReleased = true
      activeUploads = Math.max(0, activeUploads - 1)
      queueMicrotask(pumpUploads)
    }
    const transport = chatEntry.transport
    const uploadFn = transport.uploadFn ?? uploadAttachment
    const abortFn = transport.abortFn ?? abortStagedAttachment
    const abort = new AbortController()
    abort.signal.addEventListener('abort', releaseSlot, { once: true })
    const handle = entry.handle
    handle.abort = abort
    handle.uploadId = undefined
    const promise = uploadFn(entry.item, {
      call: transport.call,
      callBinary: transport.callBinary,
      canChunkUpload: transport.canChunkUpload,
      signal: abort.signal,
      onUploadId: (uploadId) => {
        handle.uploadId = uploadId
        patchAttachment(job.chatKey, job.id, { uploadId })
      },
      onProgress: (loaded, total) => {
        const pct = total > 0 ? Math.min(1, loaded / total) : 1
        patchAttachment(job.chatKey, job.id, { progress: pct })
      },
    })
    handle.promise = promise
    patchAttachment(job.chatKey, job.id, { status: 'uploading', progress: 0.02, abort, promise, error: undefined })

    void promise.then((staged) => {
      handle.uploadId = undefined
      if (abort.signal.aborted) {
        if (staged.id) void abortFn(transport.call, { id: staged.id })
        return
      }
      handle.stagedId = staged.id
      patchAttachment(job.chatKey, job.id, { status: 'ready', progress: 1, stagedId: staged.id, uploadId: undefined })
    }, (failure) => {
      handle.uploadId = undefined
      if (abort.signal.aborted) return
      const msg = failure instanceof Error ? failure.message : String(failure)
      patchAttachment(job.chatKey, job.id, { status: 'error', error: msg, uploadId: undefined })
    }).finally(releaseSlot)
  }
}

export function draftAttachmentsOf(chatKey: string): DraftAttachment[] {
  return entries.get(chatKey)?.attachments ?? EMPTY
}

export function hostAttachmentCount(hostId: string, kind?: AttachmentKind): number {
  return totalHostAttachments(hostId, kind)
}

export function hostOutboxAttachmentCount(hostId: string, kind?: AttachmentKind): number {
  if (kind !== undefined) return totalHostOutboxByKind(hostId, kind)
  return totalHostOutboxByKind(hostId, 'file') + totalHostOutboxByKind(hostId, 'image')
}

export function trackOutboxAttachments(chatKey: string, attachments: DraftAttachment[]): void {
  if (attachments.length === 0) return
  const hostId = hostIdOfChatKey(chatKey)
  for (const attachment of attachments) {
    inflightOutbox.set(attachment, { hostId, kind: attachment.item.kind })
  }
}

export function releaseOutboxAttachments(attachments: DraftAttachment[]): void {
  for (const attachment of attachments) {
    inflightOutbox.delete(attachment)
  }
}

export function touchDraftAttachments(chatKey: string): void {
  touchEntry(chatKey)
}

export function subscribeDraftAttachments(chatKey: string, listener: () => void): () => void {
  touchEntry(chatKey)
  let set = listeners.get(chatKey)
  if (set === undefined) {
    set = new Set()
    listeners.set(chatKey, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(chatKey)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) listeners.delete(chatKey)
  }
}

export function enqueueDraftAttachments(
  chatKey: string,
  items: PickedAttachment[],
  options: EnqueueAttachmentOptions,
): { accepted: DraftAttachment[]; error: string | null } {
  if (items.length === 0) return { accepted: [], error: null }
  const translate = options.translate ?? ((s: string) => s)
  const existing = touchEntry(chatKey)
  const currentList = existing?.attachments ?? EMPTY
  const accepted: DraftAttachment[] = []
  let firstError: string | null = null

  const candidatesByKind: Record<AttachmentKind, PickedAttachment[]> = {
    file: [],
    image: [],
  }

  for (const item of items) {
    if (item.kind === 'image' && !options.canAttachImages) {
      item.cleanup?.()
      continue
    }
    if (item.kind === 'file' && !options.canAttachFiles) {
      item.cleanup?.()
      continue
    }
    const limit = item.kind === 'image' ? options.maxImageBytes : options.maxFileBytes
    if (item.size > limit) {
      firstError ??= `${item.name}: max ${formatBytes(limit)}`
      item.cleanup?.()
      continue
    }
    candidatesByKind[item.kind].push(item)
  }

  const hostId = hostIdOfChatKey(chatKey)

  // The host keeps two independent 20-entry staging maps (`staged` for images and
  // `stagedFiles` for files). Check non-evictable occupancy (active chat + in-flight
  // outbox) per kind before evicting any inactive chats so a rejected batch never
  // discards another chat's drafts, and only evict inactive entries of the same kind.
  for (const kind of ['file', 'image'] as const) {
    const incoming = candidatesByKind[kind]
    if (incoming.length === 0) continue

    const activeCount = currentList.filter(entry => entry.item.kind === kind).length
    const outboxCount = totalHostOutboxByKind(hostId, kind)

    if (activeCount + outboxCount + incoming.length > MAX_DOCUMENTS) {
      for (const item of incoming) item.cleanup?.()
      let message: string
      if (activeCount + incoming.length > MAX_DOCUMENTS) {
        if (kind === 'file') {
          try {
            checkDocumentCount(activeCount + incoming.length)
            message = 'You can send up to 20 files per message'
          } catch (failure) {
            message = failure instanceof Error ? failure.message : String(failure)
          }
        } else {
          message = 'You can send up to 20 photos per message'
        }
      } else {
        message = kind === 'image'
          ? 'Too many photos are currently sending. Try again in a moment.'
          : 'Too many files are currently sending. Try again in a moment.'
      }
      firstError ??= translate(message)
      continue
    }

    evictOldestInactiveForHost(hostId, chatKey, kind, incoming.length)
    for (const item of incoming) {
      accepted.push({ item, status: 'queued', progress: 0, handle: {} })
    }
  }

  if (accepted.length === 0) return { accepted, error: firstError }

  const transport: AttachmentTransport = {
    call: options.call,
    callBinary: options.callBinary,
    canChunkUpload: options.canChunkUpload,
    uploadFn: options.uploadFn,
    abortFn: options.abortFn,
  }
  const refreshed = touchEntry(chatKey)
  if (refreshed === undefined) {
    entries.set(chatKey, { hostId, attachments: accepted, transport })
  } else {
    refreshed.transport = transport
    refreshed.attachments = [...refreshed.attachments, ...accepted]
  }
  for (const entry of accepted) {
    pendingQueue.push({ chatKey, id: entry.item.id })
  }
  notify(chatKey)
  queueMicrotask(pumpUploads)
  return { accepted, error: firstError }
}

export function removeDraftAttachment(chatKey: string, id: string, call?: AttachmentCall): void {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return
  const target = chatEntry.attachments.find(entry => entry.item.id === id)
  if (target === undefined) return
  removeQueued(chatKey, id)
  abortAndCleanup(target, call ?? chatEntry.transport.call, chatEntry.transport.abortFn)
  const remaining = chatEntry.attachments.filter(entry => entry.item.id !== id)
  if (remaining.length === 0) {
    entries.delete(chatKey)
  } else {
    chatEntry.attachments = remaining
  }
  notify(chatKey)
}

export function retryDraftAttachment(chatKey: string, id: string, transport?: AttachmentTransport): void {
  const chatEntry = touchEntry(chatKey)
  if (chatEntry === undefined) return
  const target = chatEntry.attachments.find(entry => entry.item.id === id)
  if (target === undefined || target.status !== 'error') return
  if (transport !== undefined) chatEntry.transport = transport
  patchAttachment(chatKey, id, { status: 'queued', progress: 0, error: undefined })
  pendingQueue.push({ chatKey, id })
  queueMicrotask(pumpUploads)
}

// Detaches staged attachments from the draft store when handing them off to the
// outbox on send: in-flight uploads keep running, local files stay alive, and the
// detached entries remain accounted for in the host's per-kind staging budget until
// `releaseOutboxAttachments` is called when the send settles or is discarded.
export function takeDraftAttachments(chatKey: string): DraftAttachment[] {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return []
  const taken = chatEntry.attachments
  entries.delete(chatKey)
  removeQueued(chatKey)
  for (const attachment of taken) {
    inflightOutbox.set(attachment, { hostId: chatEntry.hostId, kind: attachment.item.kind })
  }
  notify(chatKey)
  return taken
}

export function clearHostDraftAttachments(hostId: string, call?: AttachmentCall): void {
  for (const [key, entry] of [...entries.entries()]) {
    if (entry.hostId === hostId) evictChatEntry(key, call)
  }
  for (const [attachment, info] of [...inflightOutbox.entries()]) {
    if (info.hostId === hostId) inflightOutbox.delete(attachment)
  }
}

export function clearAllDraftAttachments(call?: AttachmentCall): void {
  for (const key of [...entries.keys()]) {
    evictChatEntry(key, call)
  }
  inflightOutbox.clear()
}
