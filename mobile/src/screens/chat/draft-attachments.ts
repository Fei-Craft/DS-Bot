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
// lets pre-uploads finish in the background while enforcing the host's 20-file cap.
const entries = new Map<string, AttachmentChatEntry>()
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

function totalHostAttachments(hostId: string): number {
  let total = 0
  for (const entry of entries.values()) {
    if (entry.hostId === hostId) total += entry.attachments.length
  }
  return total
}

function evictOldestInactiveForHost(hostId: string, activeChatKey: string, incomingCount: number): void {
  if (incomingCount <= 0) return
  while (totalHostAttachments(hostId) + incomingCount > MAX_DOCUMENTS) {
    let victim: string | undefined
    for (const [key, entry] of entries.entries()) {
      if (key === activeChatKey || entry.hostId !== hostId) continue
      victim = key
      break
    }
    if (victim === undefined) break
    evictChatEntry(victim)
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

export function hostAttachmentCount(hostId: string): number {
  return totalHostAttachments(hostId)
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

  // The host only keeps 20 staged files per device at once; a larger pick fails as a batch.
  try {
    checkDocumentCount(
      currentList.filter(entry => entry.item.kind === 'file').length
      + items.filter(item => item.kind === 'file').length,
    )
  } catch (failure) {
    firstError = translate(failure instanceof Error ? failure.message : String(failure))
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
    if (firstError !== null && item.kind === 'file') {
      item.cleanup?.()
      continue
    }
    const limit = item.kind === 'image' ? options.maxImageBytes : options.maxFileBytes
    if (item.size > limit) {
      firstError ??= `${item.name}: max ${formatBytes(limit)}`
      item.cleanup?.()
      continue
    }
    accepted.push({ item, status: 'queued', progress: 0, handle: {} })
  }

  if (accepted.length === 0) return { accepted, error: firstError }

  const hostId = hostIdOfChatKey(chatKey)
  evictOldestInactiveForHost(hostId, chatKey, accepted.length)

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
// outbox on send: in-flight uploads keep running and local files stay alive.
export function takeDraftAttachments(chatKey: string): DraftAttachment[] {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return []
  const taken = chatEntry.attachments
  entries.delete(chatKey)
  removeQueued(chatKey)
  notify(chatKey)
  return taken
}

export function clearHostDraftAttachments(hostId: string, call?: AttachmentCall): void {
  for (const [key, entry] of [...entries.entries()]) {
    if (entry.hostId === hostId) evictChatEntry(key, call)
  }
}

export function clearAllDraftAttachments(call?: AttachmentCall): void {
  for (const key of [...entries.keys()]) {
    evictChatEntry(key, call)
  }
}
