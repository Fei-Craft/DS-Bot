import type { BinaryCall } from '../../team/context.tsx'
import {
  LEGACY_SINGLE_MAX_BYTES,
  UPLOAD_CHUNK_BYTES,
  formatBytes,
  uploadAttachment,
  type PickedAttachment,
  type UploadOptions,
  type UploadedStage,
} from '../../team/upload.ts'
import { checkDocumentCount, MAX_DOCUMENTS } from './documents.ts'
import { hostIdOfChatKey } from './draft-state.ts'

export const HOST_STAGED_MEMORY_QUOTA_BYTES = 64 * 1024 * 1024
export const HOST_STAGED_DISK_QUOTA_BYTES = 128 * 1024 * 1024
export const HOST_STAGED_TTL_MS = 30 * 60 * 1000
export const ABORT_FLUSH_TIMEOUT_MS = 1_500
export const PENDING_ABORT_RETRY_BASE_MS = 1_000
export const PENDING_ABORT_RETRY_MAX_MS = 30_000
const MAX_PENDING_HOST_ABORTS = 64
const MAX_CONFIRMED_HOST_ABORTS = 128

export type AttachmentQuotaPool = 'memory' | 'disk'

export interface DraftAttachmentHandle {
  uploadId?: string
  stagedId?: string
  stagedAt?: number
  abort?: AbortController
  promise?: Promise<UploadedStage>
}

export interface DraftAttachment {
  item: PickedAttachment
  status: 'queued' | 'uploading' | 'ready' | 'error'
  progress: number
  pool?: AttachmentQuotaPool
  stagedBytes?: number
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

interface InflightOutboxEntry {
  hostId: string
  kind: AttachmentKind
  pool: AttachmentQuotaPool
  stagedBytes: number
  trackedAt: number
  committedAt?: number
  call?: AttachmentCall
  abortFn?: AttachmentAbortFn
}

export interface PendingAbortQuota {
  kind: AttachmentKind
  pool: AttachmentQuotaPool
  stagedBytes: number
  expiresAt?: number
}

interface PendingHostAbort {
  uploadId?: string
  id?: string
  expiresAt: number
  abortFn?: AttachmentAbortFn
  quota?: PendingAbortQuota
}

interface InflightHostAbort {
  hostId: string
  uploadId?: string
  id?: string
  quota: PendingAbortQuota
  activeCount: number
}

interface ConfirmedHostAbort {
  uploadId?: string
  id?: string
  expiresAt: number
}

interface HostAbortRetryState {
  timer?: ReturnType<typeof setTimeout>
  attempts: number
}

interface QueuedUpload {
  chatKey: string
  id: string
  canChunkUpload: boolean
}

export interface ClearAllDraftAttachmentsOptions {
  /**
   * When true (explicit user sign-out), also deletes local cached files for
   * in-flight outbox entries and notifies outbox listeners (`onClearAllDraftAttachments`)
   * to discard queued/failed outbox rows.
   * When false (passive session expiry such as 400/401 token refresh failure),
   * aborts host-side staged uploads while keeping local cached files and outbox rows
   * intact so the user can retry after signing back in.
   */
  clearOutbox?: boolean
  /**
   * Optional hostId scoping the `call` override so a single-host RPC client
   * is never used to abort staged IDs belonging to other hosts.
   */
  callHostId?: string
}

const EMPTY: DraftAttachment[] = []

// External per-chat attachment store keyed by chatKey (`${hostDeviceId}:${kind}:${id}`).
// Composer unmounts on every chat switch, so keeping uploads and staged entries here
// lets pre-uploads finish in the background while enforcing the host's separate 20-entry
// caps (`staged` / `stagedFiles`) and cross-map byte quotas (64 MiB RAM / 128 MiB disk).
const entries = new Map<string, AttachmentChatEntry>()
// Attachments detached by takeDraftAttachments for an in-flight outbox send.
// They still occupy host staged slots and byte quotas until `send` claims them,
// the send is discarded, or the host is cleared.
const inflightOutbox = new Map<DraftAttachment, InflightOutboxEntry>()
const pendingHostAborts = new Map<string, PendingHostAbort[]>()
const hostQuotaDegradedUntil = new Map<string, number>()
const inflightHostAborts = new Set<InflightHostAbort>()
const inflightAbortPromises = new Map<string, Set<Promise<void>>>()
const liveHostCalls = new Map<string, AttachmentCall>()
const hostAbortRetries = new Map<string, HostAbortRetryState>()
const confirmedHostAborts = new Map<string, ConfirmedHostAbort[]>()
const hostTeardownGenerations = new Map<string, number>()
let globalTeardownGeneration = 0
const listeners = new Map<string, Set<() => void>>()
const clearAllListeners = new Set<() => void>()
let pendingQueue: QueuedUpload[] = []
let activeUploads = 0

function safeSize(size: number): number {
  return Number.isFinite(size) && size > 0 ? size : 0
}

function quotaPoolOf(item: PickedAttachment, canChunkUpload: boolean): AttachmentQuotaPool {
  return canChunkUpload && safeSize(item.size) > UPLOAD_CHUNK_BYTES ? 'disk' : 'memory'
}

// Matches host accounting in ds-bot/src/host/channel.js and staged-uploads.js:
// disk-backed chunked uploads count raw file bytes against the 128 MiB disk quota;
// in-memory entries (non-chunked uploads and <=256 KiB 1-RTT fast-path uploads) count
// base64 length for images and raw bytes for files against the 64 MiB RAM quota.
function stagedBytesOf(item: PickedAttachment, canChunkUpload: boolean): number {
  const bytes = safeSize(item.size)
  if (quotaPoolOf(item, canChunkUpload) === 'disk') return bytes
  return item.kind === 'image' ? Math.ceil(bytes / 3) * 4 : bytes
}

function attachmentPoolOf(attachment: DraftAttachment, fallbackCanChunkUpload: boolean): AttachmentQuotaPool {
  return attachment.pool ?? quotaPoolOf(attachment.item, fallbackCanChunkUpload)
}

function attachmentStagedBytesOf(attachment: DraftAttachment, fallbackCanChunkUpload: boolean): number {
  return attachment.stagedBytes ?? stagedBytesOf(attachment.item, fallbackCanChunkUpload)
}

function occupiesHostQuota(attachment: DraftAttachment): boolean {
  return attachment.status !== 'error'
}

function hasCommittedStage(attachment: DraftAttachment): boolean {
  return Boolean(
    attachment.handle?.stagedId
    ?? attachment.stagedId
    ?? attachment.handle?.uploadId
    ?? attachment.uploadId
    ?? attachment.handle?.promise
    ?? attachment.promise,
  )
}

function quotaForPool(pool: AttachmentQuotaPool): number {
  return pool === 'disk' ? HOST_STAGED_DISK_QUOTA_BYTES : HOST_STAGED_MEMORY_QUOTA_BYTES
}

function awaitBounded(promises: Promise<void>[], timeoutMs = ABORT_FLUSH_TIMEOUT_MS): Promise<void> {
  if (promises.length === 0) return Promise.resolve()
  const all = Promise.allSettled(promises).then(() => {})
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return all
  return new Promise<void>(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as { unref: () => void }).unref()
    }
    void all.finally(finish)
  })
}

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

function quotaOfAttachment(
  attachment: DraftAttachment,
  fallbackCanChunkUpload: boolean,
  committedAt?: number,
): PendingAbortQuota | undefined {
  if (!occupiesHostQuota(attachment) && attachment.pool === undefined && attachment.stagedBytes === undefined) {
    return undefined
  }
  const pool = attachmentPoolOf(attachment, fallbackCanChunkUpload)
  const stagedBytes = attachmentStagedBytesOf(attachment, fallbackCanChunkUpload)
  const stagedAt = committedAt ?? attachment.handle?.stagedAt
  return {
    kind: attachment.item.kind,
    pool,
    stagedBytes,
    expiresAt: (stagedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
  }
}

function abortTargetsMatch(
  a: { uploadId?: string; id?: string },
  b: { uploadId?: string; id?: string },
): boolean {
  if (a.id !== undefined && b.id !== undefined && a.id === b.id) return true
  if (a.uploadId !== undefined && b.uploadId !== undefined && a.uploadId === b.uploadId) return true
  return false
}

// Checks whether the specific host target has already been confirmed aborted.
// Note: when `target.id` is present (a committed staged entry), only a prior
// confirmed abort of that same `id` counts as confirmed; an earlier abort of
// `{ uploadId }` alone may have missed a race where `finalizeUpload` had already
// promoted the upload into `staged` under `target.id`.
function isAbortConfirmed(
  hostId: string | undefined,
  target: { uploadId?: string; id?: string },
  now = Date.now(),
): boolean {
  if (!hostId || (!target.uploadId && !target.id)) return false
  const list = confirmedHostAborts.get(hostId)
  if (list === undefined) return false
  const active = list.filter(entry => entry.expiresAt > now)
  if (active.length === 0) {
    confirmedHostAborts.delete(hostId)
    return false
  }
  if (active.length !== list.length) confirmedHostAborts.set(hostId, active)
  if (target.id !== undefined) {
    return active.some(entry => entry.id === target.id)
  }
  return active.some(entry => entry.uploadId === target.uploadId)
}

function recordConfirmedAbort(
  hostId: string | undefined,
  target: { uploadId?: string; id?: string },
  now = Date.now(),
): void {
  if (!hostId || (!target.uploadId && !target.id)) return
  const expiresAt = now + HOST_STAGED_TTL_MS
  const list = (confirmedHostAborts.get(hostId) ?? []).filter(entry => entry.expiresAt > now)
  const existing = list.find(entry => (
    (target.id !== undefined && entry.id === target.id)
    || (target.id === undefined && target.uploadId !== undefined && entry.uploadId === target.uploadId)
  ))
  if (existing === undefined) {
    list.push({ uploadId: target.uploadId, id: target.id, expiresAt })
    while (list.length > MAX_CONFIRMED_HOST_ABORTS) list.shift()
  } else {
    if (existing.uploadId === undefined && target.uploadId !== undefined) existing.uploadId = target.uploadId
    if (existing.id === undefined && target.id !== undefined) existing.id = target.id
    existing.expiresAt = Math.max(existing.expiresAt, expiresAt)
  }
  confirmedHostAborts.set(hostId, list)
}

function enqueuePendingAbort(
  hostId: string | undefined,
  target: { uploadId?: string; id?: string },
  abortFn?: AttachmentAbortFn,
  expiresAt = Date.now() + HOST_STAGED_TTL_MS,
  quota?: PendingAbortQuota,
): void {
  if (!hostId || (!target.uploadId && !target.id)) return
  const now = Date.now()
  if (expiresAt <= now) return
  if (isAbortConfirmed(hostId, target, now)) return
  const list = (pendingHostAborts.get(hostId) ?? []).filter(entry => entry.expiresAt > now)
  const existing = list.find(entry => abortTargetsMatch(entry, target))
  if (existing === undefined) {
    const hasActiveQuota = (entry: { quota?: PendingAbortQuota; expiresAt: number }) => (
      entry.quota !== undefined && (entry.quota.expiresAt ?? entry.expiresAt) > now
    )
    const incoming: PendingHostAbort = { uploadId: target.uploadId, id: target.id, expiresAt, abortFn, quota }
    if (!hasActiveQuota(incoming) && list.length >= MAX_PENDING_HOST_ABORTS && list.every(hasActiveQuota)) {
      return
    }
    list.push(incoming)
    while (list.length > MAX_PENDING_HOST_ABORTS) {
      const dropIndex = list.findIndex(entry => !hasActiveQuota(entry))
      if (dropIndex >= 0) {
        list.splice(dropIndex, 1)
      } else {
        const dropped = list.shift()
        if (dropped !== undefined && hasActiveQuota(dropped)) {
          const droppedUntil = dropped.quota?.expiresAt ?? dropped.expiresAt
          const prevUntil = hostQuotaDegradedUntil.get(hostId) ?? 0
          if (droppedUntil > prevUntil) hostQuotaDegradedUntil.set(hostId, droppedUntil)
        }
      }
    }
  } else {
    if (existing.uploadId === undefined && target.uploadId !== undefined) existing.uploadId = target.uploadId
    if (existing.id === undefined && target.id !== undefined) existing.id = target.id
    if (existing.quota === undefined && quota !== undefined) {
      existing.quota = quota
    } else if (existing.quota !== undefined && quota !== undefined) {
      if (quota.expiresAt !== undefined) {
        existing.quota.expiresAt = existing.quota.expiresAt !== undefined
          ? Math.min(existing.quota.expiresAt, quota.expiresAt)
          : quota.expiresAt
      }
    }
  }
  pendingHostAborts.set(hostId, list)
  schedulePendingAbortRetry(hostId)
}

function cancelPendingAbortRetry(hostId: string, resetAttempts = true): void {
  const state = hostAbortRetries.get(hostId)
  if (state === undefined) return
  if (state.timer !== undefined) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  if (resetAttempts) hostAbortRetries.delete(hostId)
}

function schedulePendingAbortRetry(hostId: string): void {
  if (!liveHostCalls.has(hostId)) return
  if (pendingHostAbortCount(hostId) === 0) {
    cancelPendingAbortRetry(hostId, true)
    return
  }
  let state = hostAbortRetries.get(hostId)
  if (state === undefined) {
    state = { attempts: 0 }
    hostAbortRetries.set(hostId, state)
  }
  if (state.timer !== undefined) return
  const delay = Math.min(
    PENDING_ABORT_RETRY_MAX_MS,
    PENDING_ABORT_RETRY_BASE_MS * (2 ** state.attempts),
  )
  const timer = setTimeout(() => {
    const current = hostAbortRetries.get(hostId)
    if (current !== undefined) current.timer = undefined
    const liveCall = liveHostCalls.get(hostId)
    if (liveCall === undefined || pendingHostAbortCount(hostId) === 0) {
      cancelPendingAbortRetry(hostId, true)
      return
    }
    if (current !== undefined) current.attempts = Math.min(current.attempts + 1, 10)
    void flushPendingHostAborts(hostId, liveCall).finally(() => {
      if (pendingHostAbortCount(hostId) === 0) {
        cancelPendingAbortRetry(hostId, true)
      } else {
        schedulePendingAbortRetry(hostId)
      }
    })
  }, delay)
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    ;(timer as { unref: () => void }).unref()
  }
  state.timer = timer
}

function trackInflightAbortPromise(hostId: string | undefined, promise: Promise<void>): void {
  if (!hostId) return
  let set = inflightAbortPromises.get(hostId)
  if (set === undefined) {
    set = new Set()
    inflightAbortPromises.set(hostId, set)
  }
  set.add(promise)
  void promise.finally(() => {
    const current = inflightAbortPromises.get(hostId)
    if (current === undefined) return
    current.delete(promise)
    if (current.size === 0) inflightAbortPromises.delete(hostId)
  })
}

function triggerPendingAbortFlush(hostId: string, fallbackCall?: AttachmentCall): void {
  if (pendingHostAbortCount(hostId) === 0) return
  const flushCall = liveHostCalls.get(hostId) ?? fallbackCall
  if (flushCall !== undefined) {
    void flushPendingHostAborts(hostId, flushCall)
  }
}

export function setHostAbortCall(hostId: string, call?: AttachmentCall): void {
  if (call === undefined) {
    liveHostCalls.delete(hostId)
    cancelPendingAbortRetry(hostId, true)
    return
  }
  liveHostCalls.set(hostId, call)
  cancelPendingAbortRetry(hostId, true)
  if (pendingHostAbortCount(hostId) > 0) {
    schedulePendingAbortRetry(hostId)
  }
}

function reserveInflightAbort(
  hostId: string,
  target: { uploadId?: string; id?: string },
  quota: PendingAbortQuota,
): InflightHostAbort {
  const existing = [...inflightHostAborts].find(entry => (
    entry.hostId === hostId && abortTargetsMatch(entry, target)
  ))
  if (existing !== undefined) {
    if (existing.uploadId === undefined && target.uploadId !== undefined) existing.uploadId = target.uploadId
    if (existing.id === undefined && target.id !== undefined) existing.id = target.id
    if (quota.expiresAt !== undefined) {
      existing.quota.expiresAt = existing.quota.expiresAt !== undefined
        ? Math.min(existing.quota.expiresAt, quota.expiresAt)
        : quota.expiresAt
    }
    existing.activeCount += 1
    return existing
  }
  const reservation: InflightHostAbort = {
    hostId,
    uploadId: target.uploadId,
    id: target.id,
    quota: { ...quota },
    activeCount: 1,
  }
  inflightHostAborts.add(reservation)
  return reservation
}

function releaseInflightAbort(reservation: InflightHostAbort | undefined): void {
  if (reservation === undefined) return
  reservation.activeCount -= 1
  if (reservation.activeCount <= 0) inflightHostAborts.delete(reservation)
}

function pendingAbortSatisfiedBy(
  entry: { uploadId?: string; id?: string },
  confirmed: { uploadId?: string; id?: string },
): boolean {
  if (entry.id !== undefined) {
    return confirmed.id !== undefined && entry.id === confirmed.id
  }
  return entry.uploadId !== undefined && confirmed.uploadId !== undefined && entry.uploadId === confirmed.uploadId
}

function removeMatchingPendingAborts(hostId: string | undefined, target: { uploadId?: string; id?: string }): void {
  if (!hostId) return
  const list = pendingHostAborts.get(hostId)
  if (list === undefined) return
  const remaining = list.filter(entry => !pendingAbortSatisfiedBy(entry, target))
  if (remaining.length === 0) pendingHostAborts.delete(hostId)
  else if (remaining.length !== list.length) pendingHostAborts.set(hostId, remaining)
}

function sendAbortWithRetry(
  hostId: string | undefined,
  target: { uploadId?: string; id?: string },
  call?: AttachmentCall,
  abortFn?: AttachmentAbortFn,
  options?: { quota?: PendingAbortQuota; reserveUntilConfirmed?: boolean; enqueuePendingBeforeCall?: boolean },
): Promise<void> {
  if (!target.uploadId && !target.id) return Promise.resolve()
  const now = Date.now()
  if (isAbortConfirmed(hostId, target, now)) {
    removeMatchingPendingAborts(hostId, target)
    return Promise.resolve()
  }
  const pendingExpiresAt = options?.quota?.expiresAt !== undefined && options.quota.expiresAt > now
    ? options.quota.expiresAt
    : undefined
  if (call === undefined) {
    enqueuePendingAbort(hostId, target, abortFn, pendingExpiresAt, options?.quota)
    return Promise.resolve()
  }
  if (options?.enqueuePendingBeforeCall === true) {
    enqueuePendingAbort(hostId, target, abortFn, pendingExpiresAt, options?.quota)
  }
  let reservation: InflightHostAbort | undefined
  if (
    options?.reserveUntilConfirmed === true
    && options.quota !== undefined
    && hostId
    && (options.quota.expiresAt === undefined || options.quota.expiresAt > now)
  ) {
    reservation = reserveInflightAbort(hostId, target, options.quota)
  }
  const request = abortFn !== undefined
    ? Promise.resolve(abortFn(call, target))
    : Promise.resolve(call('stage-upload-abort', target)).then(() => {})
  const settled = request.then(() => {
    releaseInflightAbort(reservation)
    recordConfirmedAbort(hostId, target)
    removeMatchingPendingAborts(hostId, target)
  }, () => {
    releaseInflightAbort(reservation)
    if (!isAbortConfirmed(hostId, target)) {
      enqueuePendingAbort(hostId, target, abortFn, pendingExpiresAt, options?.quota)
    }
  })
  trackInflightAbortPromise(hostId, settled)
  return settled
}

export function abortHostStagedAttachment(
  hostId: string,
  target: { uploadId?: string; id?: string },
  call?: AttachmentCall,
  abortFn?: AttachmentAbortFn,
  options?: { quota?: PendingAbortQuota; reserveUntilConfirmed?: boolean },
): Promise<void> {
  return sendAbortWithRetry(hostId, target, call, abortFn, options)
}

export function abortOutboxStagedTarget(
  hostId: string,
  attachment: DraftAttachment,
  target: { uploadId?: string; id?: string },
  call?: AttachmentCall,
  fallbackCanChunkUpload = true,
): Promise<void> {
  const info = inflightOutbox.get(attachment)
  const committedAt = info?.committedAt ?? attachment.handle?.stagedAt
  const quota: PendingAbortQuota = info !== undefined
    ? {
      kind: info.kind,
      pool: info.pool,
      stagedBytes: info.stagedBytes,
      expiresAt: (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
    }
    : {
      kind: attachment.item.kind,
      pool: attachmentPoolOf(attachment, fallbackCanChunkUpload),
      stagedBytes: attachmentStagedBytesOf(attachment, fallbackCanChunkUpload),
      expiresAt: (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
    }
  return sendAbortWithRetry(
    hostId,
    target,
    call ?? info?.call,
    call !== undefined ? undefined : info?.abortFn,
    { quota, reserveUntilConfirmed: true },
  )
}

export function isOutboxAttachmentTracked(attachment: DraftAttachment): boolean {
  return inflightOutbox.has(attachment)
}

export function markOutboxAttachmentStaged(
  attachment: DraftAttachment,
  stagedId: string,
  now = Date.now(),
): void {
  attachment.stagedId = stagedId
  if (attachment.handle !== undefined) {
    attachment.handle.stagedId = stagedId
    attachment.handle.stagedAt = now
  }
  const info = inflightOutbox.get(attachment)
  if (info !== undefined) {
    info.committedAt = now
    info.trackedAt = now
  }
}

function hasActiveInflightUpload(attachment: DraftAttachment): boolean {
  return Boolean(
    attachment.handle?.promise
    ?? attachment.promise
    ?? attachment.handle?.uploadId
    ?? attachment.uploadId
    ?? (attachment.status === 'uploading' ? true : undefined),
  )
}

export function pruneExpiredOutbox(now = Date.now()): void {
  for (const [attachment, info] of [...inflightOutbox.entries()]) {
    const committedAt = info.committedAt ?? attachment.handle?.stagedAt
    if (committedAt === undefined && hasActiveInflightUpload(attachment)) continue
    const referenceTime = committedAt ?? info.trackedAt
    if (now - referenceTime < HOST_STAGED_TTL_MS) continue
    inflightOutbox.delete(attachment)
    // Abort any host-side staged entry or in-flight upload (queuing for reconnect
    // if offline) while keeping local cached files intact so the user can retry.
    void abortAndCleanup(attachment, info.call, info.abortFn, false, info.hostId)
  }
  for (const [chatKey, chatEntry] of [...entries.entries()]) {
    let changed = false
    const nextAttachments = chatEntry.attachments.map(attachment => {
      if (!occupiesHostQuota(attachment)) return attachment
      const stagedAt = attachment.handle?.stagedAt
      if (stagedAt === undefined || now - stagedAt < HOST_STAGED_TTL_MS) return attachment
      changed = true
      // Host staged entries expire after HOST_STAGED_TTL_MS; release local quota,
      // abort best-effort on host, and keep local files so the user can retry or send.
      void abortAndCleanup(attachment, chatEntry.transport.call, chatEntry.transport.abortFn, false, chatEntry.hostId)
      return {
        ...attachment,
        status: 'error' as const,
        progress: 0,
        stagedId: undefined,
        uploadId: undefined,
        promise: undefined,
        pool: undefined,
        stagedBytes: undefined,
        error: undefined,
      }
    })
    if (changed) {
      chatEntry.attachments = nextAttachments
      notify(chatKey)
    }
  }
}

export function hostTeardownGeneration(hostId: string): number {
  return globalTeardownGeneration + (hostTeardownGenerations.get(hostId) ?? 0)
}

export function pendingHostAbortCount(hostId: string): number {
  const now = Date.now()
  const list = pendingHostAborts.get(hostId)
  if (list === undefined) return 0
  const active = list.filter(entry => entry.expiresAt > now)
  if (active.length === 0) {
    pendingHostAborts.delete(hostId)
    return 0
  }
  if (active.length !== list.length) pendingHostAborts.set(hostId, active)
  return active.length
}

function isHostQuotaDegraded(hostId: string, now = Date.now()): boolean {
  const until = hostQuotaDegradedUntil.get(hostId)
  if (until === undefined) return false
  if (until <= now || !hasPendingOrInflightHostAborts(hostId)) {
    hostQuotaDegradedUntil.delete(hostId)
    return false
  }
  return true
}

export function clearPendingHostAborts(hostId?: string): void {
  if (hostId === undefined) {
    pendingHostAborts.clear()
    hostQuotaDegradedUntil.clear()
    inflightHostAborts.clear()
    inflightAbortPromises.clear()
    confirmedHostAborts.clear()
    liveHostCalls.clear()
    for (const id of [...hostAbortRetries.keys()]) {
      cancelPendingAbortRetry(id, true)
    }
  } else {
    pendingHostAborts.delete(hostId)
    hostQuotaDegradedUntil.delete(hostId)
    inflightAbortPromises.delete(hostId)
    confirmedHostAborts.delete(hostId)
    liveHostCalls.delete(hostId)
    cancelPendingAbortRetry(hostId, true)
    for (const entry of [...inflightHostAborts]) {
      if (entry.hostId === hostId) inflightHostAborts.delete(entry)
    }
  }
}

export function hasPendingOrInflightHostAborts(hostId: string): boolean {
  if (pendingHostAbortCount(hostId) > 0) return true
  const inflight = inflightAbortPromises.get(hostId)
  return inflight !== undefined && inflight.size > 0
}

export async function flushAndAwaitHostAborts(
  hostId: string,
  call?: AttachmentCall,
  timeoutMs = ABORT_FLUSH_TIMEOUT_MS,
): Promise<void> {
  const flushCall = call ?? liveHostCalls.get(hostId)
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity
  const remainingMs = () => (Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : timeoutMs)

  const active: Promise<void>[] = []
  if (flushCall !== undefined && pendingHostAbortCount(hostId) > 0) {
    active.push(flushPendingHostAborts(hostId, flushCall))
  }
  const inflight = inflightAbortPromises.get(hostId)
  if (inflight !== undefined) {
    for (const p of inflight) active.push(p)
  }
  if (active.length > 0) {
    await awaitBounded(active, remainingMs())
  }

  // If a pre-existing in-flight abort just failed and moved into pendingHostAborts,
  // give it one immediate retry before the caller re-checks host quota.
  if (flushCall !== undefined && pendingHostAbortCount(hostId) > 0) {
    const left = remainingMs()
    if (!Number.isFinite(deadline) || left > 0) {
      await awaitBounded([flushPendingHostAborts(hostId, flushCall)], left)
    }
  }
}

export function flushPendingHostAborts(hostId: string, call: AttachmentCall): Promise<void> {
  const queued = pendingHostAborts.get(hostId)
  if (queued === undefined || queued.length === 0) {
    const inflight = inflightAbortPromises.get(hostId)
    if (inflight !== undefined && inflight.size > 0) {
      return Promise.allSettled([...inflight]).then(() => {
        if (pendingHostAbortCount(hostId) > 0) {
          return flushPendingHostAborts(hostId, call)
        }
        cancelPendingAbortRetry(hostId, true)
      })
    }
    cancelPendingAbortRetry(hostId, true)
    return Promise.resolve()
  }
  pendingHostAborts.delete(hostId)
  const now = Date.now()
  const attempts: Promise<void>[] = []
  for (const entry of queued) {
    if (entry.expiresAt <= now) continue
    const target = { uploadId: entry.uploadId, id: entry.id }
    if (isAbortConfirmed(hostId, target, now)) continue
    let reservation: InflightHostAbort | undefined
    if (entry.quota !== undefined && (entry.quota.expiresAt ?? entry.expiresAt) > now) {
      reservation = reserveInflightAbort(hostId, target, entry.quota)
    }
    const request = entry.abortFn !== undefined
      ? Promise.resolve(entry.abortFn(call, target))
      : Promise.resolve(call('stage-upload-abort', target)).then(() => {})
    const settled = request.then(() => {
      releaseInflightAbort(reservation)
      recordConfirmedAbort(hostId, target)
      removeMatchingPendingAborts(hostId, target)
    }, () => {
      releaseInflightAbort(reservation)
      if (!isAbortConfirmed(hostId, target)) {
        enqueuePendingAbort(hostId, target, entry.abortFn, entry.expiresAt, entry.quota)
      }
    })
    trackInflightAbortPromise(hostId, settled)
    attempts.push(settled)
  }
  return Promise.allSettled(attempts).then(() => {
    if (pendingHostAbortCount(hostId) === 0) {
      cancelPendingAbortRetry(hostId, true)
    }
  })
}

function abortAndCleanup(
  attachment: DraftAttachment,
  call?: AttachmentCall,
  abortFn?: AttachmentAbortFn,
  cleanupLocal = true,
  hostId?: string,
  abortOptions?: { quota?: PendingAbortQuota; reserveUntilConfirmed?: boolean; enqueuePendingBeforeCall?: boolean },
): Promise<void> {
  attachment.handle?.abort?.abort()
  if (attachment.abort !== undefined && attachment.abort !== attachment.handle?.abort) {
    attachment.abort.abort()
  }
  const uploadId = attachment.handle?.uploadId ?? attachment.uploadId
  const stagedId = attachment.handle?.stagedId ?? attachment.stagedId
  if (attachment.handle !== undefined) {
    attachment.handle.uploadId = undefined
    attachment.handle.stagedId = undefined
    attachment.handle.stagedAt = undefined
    attachment.handle.promise = undefined
  }
  attachment.uploadId = undefined
  attachment.stagedId = undefined
  attachment.promise = undefined
  attachment.pool = undefined
  attachment.stagedBytes = undefined
  if (cleanupLocal) attachment.item.cleanup?.()
  return sendAbortWithRetry(hostId, { uploadId, id: stagedId }, call, abortFn, abortOptions)
}

export function abortOutboxAttachments(
  hostId: string,
  attachments: DraftAttachment[],
  call?: AttachmentCall,
  cleanupLocal = false,
): Promise<void> {
  const aborts: Promise<void>[] = []
  for (const attachment of attachments) {
    const info = inflightOutbox.get(attachment)
    const committedAt = info?.committedAt ?? attachment.handle?.stagedAt
    const quotaExpiresAt = (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS
    const quota: PendingAbortQuota | undefined = info !== undefined
      ? { kind: info.kind, pool: info.pool, stagedBytes: info.stagedBytes, expiresAt: quotaExpiresAt }
      : (attachment.pool !== undefined && attachment.stagedBytes !== undefined
        ? { kind: attachment.item.kind, pool: attachment.pool, stagedBytes: attachment.stagedBytes, expiresAt: quotaExpiresAt }
        : undefined)
    inflightOutbox.delete(attachment)
    aborts.push(
      abortAndCleanup(
        attachment,
        call ?? info?.call,
        call !== undefined ? undefined : info?.abortFn,
        cleanupLocal,
        hostId,
        { quota, reserveUntilConfirmed: true },
      ),
    )
  }
  return Promise.allSettled(aborts).then(() => {})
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

function evictChatEntry(
  chatKey: string,
  overrideCall?: AttachmentCall,
  options?: { enqueuePendingBeforeCall?: boolean },
): Promise<void>[] {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return []
  entries.delete(chatKey)
  removeQueued(chatKey)
  const call = overrideCall ?? chatEntry.transport.call
  const abortFn = chatEntry.transport.abortFn
  const aborts: Promise<void>[] = []
  for (const attachment of chatEntry.attachments) {
    const quota = quotaOfAttachment(attachment, chatEntry.transport.canChunkUpload)
    aborts.push(abortAndCleanup(attachment, call, abortFn, true, chatEntry.hostId, {
      quota,
      reserveUntilConfirmed: true,
      enqueuePendingBeforeCall: options?.enqueuePendingBeforeCall,
    }))
  }
  notify(chatKey)
  return aborts
}

interface EvictedKindResult {
  reservedCount: number
  reservedBytesByPool: Record<AttachmentQuotaPool, number>
}

function evictChatKind(chatKey: string, kind: AttachmentKind, overrideCall?: AttachmentCall): EvictedKindResult {
  const empty: EvictedKindResult = { reservedCount: 0, reservedBytesByPool: { memory: 0, disk: 0 } }
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return empty
  const evicted: DraftAttachment[] = []
  const kept: DraftAttachment[] = []
  for (const attachment of chatEntry.attachments) {
    if (attachment.item.kind === kind && occupiesHostQuota(attachment)) evicted.push(attachment)
    else kept.push(attachment)
  }
  if (evicted.length === 0) return empty
  if (kept.length === 0) {
    entries.delete(chatKey)
  } else {
    chatEntry.attachments = kept
  }
  const hostId = chatEntry.hostId
  const call = overrideCall ?? chatEntry.transport.call
  const abortFn = chatEntry.transport.abortFn
  const beforeCount = totalHostPendingAbortsByKind(hostId, kind)
  const beforeMemoryBytes = totalHostPendingAbortBytesByPool(hostId, 'memory')
  const beforeDiskBytes = totalHostPendingAbortBytesByPool(hostId, 'disk')
  for (const attachment of evicted) {
    removeQueued(chatKey, attachment.item.id)
    const quota = quotaOfAttachment(attachment, chatEntry.transport.canChunkUpload)
    void abortAndCleanup(attachment, call, abortFn, true, hostId, { quota, reserveUntilConfirmed: true })
  }
  const reservedCount = Math.max(0, totalHostPendingAbortsByKind(hostId, kind) - beforeCount)
  const reservedBytesByPool: Record<AttachmentQuotaPool, number> = {
    memory: Math.max(0, totalHostPendingAbortBytesByPool(hostId, 'memory') - beforeMemoryBytes),
    disk: Math.max(0, totalHostPendingAbortBytesByPool(hostId, 'disk') - beforeDiskBytes),
  }
  notify(chatKey)
  return { reservedCount, reservedBytesByPool }
}

function evictChatPool(chatKey: string, pool: AttachmentQuotaPool, overrideCall?: AttachmentCall): number {
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return 0
  const evicted: DraftAttachment[] = []
  const kept: DraftAttachment[] = []
  for (const attachment of chatEntry.attachments) {
    if (occupiesHostQuota(attachment) && attachmentPoolOf(attachment, chatEntry.transport.canChunkUpload) === pool) {
      evicted.push(attachment)
    } else {
      kept.push(attachment)
    }
  }
  if (evicted.length === 0) return 0
  if (kept.length === 0) {
    entries.delete(chatKey)
  } else {
    chatEntry.attachments = kept
  }
  const hostId = chatEntry.hostId
  const call = overrideCall ?? chatEntry.transport.call
  const abortFn = chatEntry.transport.abortFn
  const beforePoolBytes = totalHostPendingAbortBytesByPool(hostId, pool)
  for (const attachment of evicted) {
    removeQueued(chatKey, attachment.item.id)
    const quota = quotaOfAttachment(attachment, chatEntry.transport.canChunkUpload)
    void abortAndCleanup(attachment, call, abortFn, true, hostId, { quota, reserveUntilConfirmed: true })
  }
  const reservedBytes = Math.max(0, totalHostPendingAbortBytesByPool(hostId, pool) - beforePoolBytes)
  notify(chatKey)
  return reservedBytes
}

function totalHostPendingAbortsByKind(hostId: string, kind: AttachmentKind): number {
  const now = Date.now()
  let total = 0
  let countedPending: PendingHostAbort[] = []
  const list = pendingHostAborts.get(hostId)
  if (list !== undefined) {
    const active = list.filter(entry => entry.expiresAt > now)
    if (active.length === 0) pendingHostAborts.delete(hostId)
    else if (active.length !== list.length) pendingHostAborts.set(hostId, active)
    countedPending = active.filter(entry => entry.quota?.kind === kind && (entry.quota.expiresAt ?? entry.expiresAt) > now)
    total += countedPending.length
  }
  for (const entry of inflightHostAborts) {
    if (
      entry.hostId === hostId
      && entry.quota.kind === kind
      && (entry.quota.expiresAt ?? Infinity) > now
      && !countedPending.some(pending => abortTargetsMatch(pending, entry))
    ) {
      total += 1
    }
  }
  return total
}

function totalHostPendingAbortBytesByPool(hostId: string, pool: AttachmentQuotaPool): number {
  const now = Date.now()
  let total = 0
  let countedPending: PendingHostAbort[] = []
  const list = pendingHostAborts.get(hostId)
  if (list !== undefined) {
    const active = list.filter(entry => entry.expiresAt > now)
    if (active.length === 0) pendingHostAborts.delete(hostId)
    else if (active.length !== list.length) pendingHostAborts.set(hostId, active)
    countedPending = active.filter(entry => entry.quota?.pool === pool && (entry.quota.expiresAt ?? entry.expiresAt) > now)
    for (const entry of countedPending) total += entry.quota!.stagedBytes
  }
  for (const entry of inflightHostAborts) {
    if (
      entry.hostId === hostId
      && entry.quota.pool === pool
      && (entry.quota.expiresAt ?? Infinity) > now
      && !countedPending.some(pending => abortTargetsMatch(pending, entry))
    ) {
      total += entry.quota.stagedBytes
    }
  }
  return total
}

function totalHostDraftsByKind(hostId: string, kind: AttachmentKind): number {
  pruneExpiredOutbox()
  let total = 0
  for (const entry of entries.values()) {
    if (entry.hostId !== hostId) continue
    for (const attachment of entry.attachments) {
      if (occupiesHostQuota(attachment) && attachment.item.kind === kind) total += 1
    }
  }
  return total
}

function totalHostOutboxByKind(hostId: string, kind: AttachmentKind): number {
  pruneExpiredOutbox()
  let total = 0
  for (const info of inflightOutbox.values()) {
    if (info.hostId === hostId && info.kind === kind) total += 1
  }
  return total
}

function totalHostAttachments(hostId: string, kind?: AttachmentKind): number {
  if (kind !== undefined) {
    return totalHostDraftsByKind(hostId, kind)
      + totalHostOutboxByKind(hostId, kind)
      + totalHostPendingAbortsByKind(hostId, kind)
  }
  return totalHostDraftsByKind(hostId, 'file')
    + totalHostOutboxByKind(hostId, 'file')
    + totalHostPendingAbortsByKind(hostId, 'file')
    + totalHostDraftsByKind(hostId, 'image')
    + totalHostOutboxByKind(hostId, 'image')
    + totalHostPendingAbortsByKind(hostId, 'image')
}

function totalHostDraftBytesByPool(hostId: string, pool: AttachmentQuotaPool): number {
  pruneExpiredOutbox()
  let total = 0
  for (const entry of entries.values()) {
    if (entry.hostId !== hostId) continue
    for (const attachment of entry.attachments) {
      if (occupiesHostQuota(attachment) && attachmentPoolOf(attachment, entry.transport.canChunkUpload) === pool) {
        total += attachmentStagedBytesOf(attachment, entry.transport.canChunkUpload)
      }
    }
  }
  return total
}

function totalHostOutboxBytesByPool(hostId: string, pool: AttachmentQuotaPool): number {
  pruneExpiredOutbox()
  let total = 0
  for (const info of inflightOutbox.values()) {
    if (info.hostId === hostId && info.pool === pool) total += info.stagedBytes
  }
  return total
}

function totalHostBytes(hostId: string, pool?: AttachmentQuotaPool): number {
  if (pool !== undefined) {
    return totalHostDraftBytesByPool(hostId, pool)
      + totalHostOutboxBytesByPool(hostId, pool)
      + totalHostPendingAbortBytesByPool(hostId, pool)
  }
  return totalHostDraftBytesByPool(hostId, 'memory')
    + totalHostOutboxBytesByPool(hostId, 'memory')
    + totalHostPendingAbortBytesByPool(hostId, 'memory')
    + totalHostDraftBytesByPool(hostId, 'disk')
    + totalHostOutboxBytesByPool(hostId, 'disk')
    + totalHostPendingAbortBytesByPool(hostId, 'disk')
}

function evictOldestInactiveForHost(
  hostId: string,
  activeChatKey: string,
  kind: AttachmentKind,
  incomingCount: number,
): Record<AttachmentQuotaPool, number> {
  const freedBytesByPool: Record<AttachmentQuotaPool, number> = { memory: 0, disk: 0 }
  if (incomingCount <= 0) return freedBytesByPool
  let pendingAbortFreed = 0
  while (totalHostAttachments(hostId, kind) - pendingAbortFreed + incomingCount > MAX_DOCUMENTS) {
    let victim: string | undefined
    for (const [key, entry] of entries.entries()) {
      if (key === activeChatKey || entry.hostId !== hostId) continue
      if (!entry.attachments.some(attachment => occupiesHostQuota(attachment) && attachment.item.kind === kind)) continue
      victim = key
      break
    }
    if (victim === undefined) break
    const evicted = evictChatKind(victim, kind)
    pendingAbortFreed += evicted.reservedCount
    freedBytesByPool.memory += evicted.reservedBytesByPool.memory
    freedBytesByPool.disk += evicted.reservedBytesByPool.disk
  }
  return freedBytesByPool
}

function evictOldestInactiveForHostBytes(
  hostId: string,
  activeChatKey: string,
  pool: AttachmentQuotaPool,
  incomingBytes: number,
  initialPendingAbortFreedBytes = 0,
): void {
  if (incomingBytes <= 0) return
  const quota = quotaForPool(pool)
  let pendingAbortFreedBytes = initialPendingAbortFreedBytes
  while (totalHostBytes(hostId, pool) - pendingAbortFreedBytes + incomingBytes > quota) {
    let victim: string | undefined
    for (const [key, entry] of entries.entries()) {
      if (key === activeChatKey || entry.hostId !== hostId) continue
      const hasPoolBytes = entry.attachments.some(attachment => (
        occupiesHostQuota(attachment)
        && attachmentPoolOf(attachment, entry.transport.canChunkUpload) === pool
        && attachmentStagedBytesOf(attachment, entry.transport.canChunkUpload) > 0
      ))
      if (!hasPoolBytes) continue
      victim = key
      break
    }
    if (victim === undefined) break
    pendingAbortFreedBytes += evictChatPool(victim, pool)
  }
}

function pumpUploads(): void {
  while (activeUploads < MAX_CONCURRENT_PRE_UPLOADS && pendingQueue.length > 0) {
    const job = pendingQueue.shift()!
    const chatEntry = entries.get(job.chatKey)
    if (chatEntry === undefined) continue
    const entry = chatEntry.attachments.find(a => a.item.id === job.id)
    if (entry === undefined || entry.status !== 'queued') continue

    const transport = chatEntry.transport
    let canChunkUpload = job.canChunkUpload
    if (transport.canChunkUpload !== job.canChunkUpload) {
      const nextCanChunk = transport.canChunkUpload
      const nextPool = quotaPoolOf(entry.item, nextCanChunk)
      const nextStagedBytes = stagedBytesOf(entry.item, nextCanChunk)
      const prevPool = attachmentPoolOf(entry, job.canChunkUpload)
      if (!nextCanChunk && entry.item.size > LEGACY_SINGLE_MAX_BYTES) {
        patchAttachment(job.chatKey, job.id, {
          status: 'error',
          error: 'Update DS Bot on the computer to send files larger than 2.8 MB',
          pool: undefined,
          stagedBytes: undefined,
          uploadId: undefined,
          promise: undefined,
        })
        continue
      }
      if (nextPool !== prevPool) {
        const activeBytes = chatEntry.attachments.reduce((sum, other) => (
          other.item.id !== job.id && occupiesHostQuota(other) && attachmentPoolOf(other, job.canChunkUpload) === nextPool
            ? sum + attachmentStagedBytesOf(other, job.canChunkUpload)
            : sum
        ), 0)
        const outboxBytes = totalHostOutboxBytesByPool(chatEntry.hostId, nextPool)
          + totalHostPendingAbortBytesByPool(chatEntry.hostId, nextPool)
        const quota = quotaForPool(nextPool)
        if (activeBytes + outboxBytes + nextStagedBytes <= quota) {
          evictOldestInactiveForHostBytes(chatEntry.hostId, job.chatKey, nextPool, nextStagedBytes)
          canChunkUpload = nextCanChunk
        } else if (!nextCanChunk) {
          // Host downgraded to legacy and memory pool cannot fit this attachment.
          triggerPendingAbortFlush(chatEntry.hostId, transport.call)
          const msg = activeBytes + nextStagedBytes > quota
            ? 'Attachments exceed the host staging limit. Remove some and try again.'
            : 'Too much attachment data is currently sending. Try again in a moment.'
          patchAttachment(job.chatKey, job.id, {
            status: 'error',
            error: msg,
            pool: undefined,
            stagedBytes: undefined,
            uploadId: undefined,
            promise: undefined,
          })
          continue
        }
      } else {
        canChunkUpload = nextCanChunk
      }
    }

    activeUploads += 1
    let slotReleased = false
    const releaseSlot = () => {
      if (slotReleased) return
      slotReleased = true
      activeUploads = Math.max(0, activeUploads - 1)
      queueMicrotask(pumpUploads)
    }
    const uploadFn = transport.uploadFn ?? uploadAttachment
    const abortFn = transport.abortFn
    const pool = quotaPoolOf(entry.item, canChunkUpload)
    const stagedBytes = stagedBytesOf(entry.item, canChunkUpload)
    const abort = new AbortController()
    abort.signal.addEventListener('abort', releaseSlot, { once: true })
    const handle = entry.handle
    handle.abort = abort
    handle.uploadId = undefined
    let uploadIdForAbort: string | undefined
    const promise = uploadFn(entry.item, {
      call: transport.call,
      callBinary: transport.callBinary,
      canChunkUpload,
      signal: abort.signal,
      abortStaged: (target) => sendAbortWithRetry(
        chatEntry.hostId,
        target,
        transport.call,
        abortFn,
        {
          quota: {
            kind: entry.item.kind,
            pool,
            stagedBytes,
            expiresAt: (handle.stagedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
          },
          reserveUntilConfirmed: true,
        },
      ),
      onUploadId: (uploadId) => {
        uploadIdForAbort = uploadId
        if (abort.signal.aborted || handle.abort !== abort) return
        handle.uploadId = uploadId
        patchAttachment(job.chatKey, job.id, { uploadId })
      },
      onProgress: (loaded, total) => {
        if (abort.signal.aborted || handle.abort !== abort) return
        const pct = total > 0 ? Math.min(1, loaded / total) : 1
        patchAttachment(job.chatKey, job.id, { progress: pct })
      },
    })
    handle.promise = promise
    patchAttachment(job.chatKey, job.id, {
      status: 'uploading',
      progress: 0.02,
      pool,
      stagedBytes,
      abort,
      promise,
      error: undefined,
    })

    void promise.then((staged) => {
      if (abort.signal.aborted || handle.promise !== promise) {
        if (handle.promise === promise) {
          handle.uploadId = undefined
          handle.promise = undefined
        }
        if (staged.id) {
          void sendAbortWithRetry(
            chatEntry.hostId,
            { uploadId: uploadIdForAbort, id: staged.id },
            transport.call,
            abortFn,
            {
              quota: {
                kind: entry.item.kind,
                pool,
                stagedBytes,
                expiresAt: Date.now() + HOST_STAGED_TTL_MS,
              },
              reserveUntilConfirmed: true,
            },
          )
        }
        return
      }
      handle.uploadId = undefined
      const committedAt = Date.now()
      handle.stagedId = staged.id
      handle.stagedAt = committedAt
      // If this attachment was already handed off to inflightOutbox while uploading,
      // anchor its 30-min host TTL to the actual host commit timestamp.
      for (const [outboxAttachment, info] of inflightOutbox.entries()) {
        if (outboxAttachment.handle === handle) {
          info.committedAt = committedAt
          info.trackedAt = committedAt
        }
      }
      patchAttachment(job.chatKey, job.id, { status: 'ready', progress: 1, stagedId: staged.id, uploadId: undefined })
    }, (failure) => {
      if (handle.promise === promise) {
        handle.uploadId = undefined
        handle.promise = undefined
      }
      if (abort.signal.aborted || handle.abort !== abort) return
      const msg = failure instanceof Error ? failure.message : String(failure)
      patchAttachment(job.chatKey, job.id, {
        status: 'error',
        error: msg,
        pool: undefined,
        stagedBytes: undefined,
        uploadId: undefined,
        promise: undefined,
      })
    }).finally(releaseSlot)
  }
}

export function draftAttachmentsOf(chatKey: string): DraftAttachment[] {
  return entries.get(chatKey)?.attachments ?? EMPTY
}

export function hostAttachmentCount(hostId: string, kind?: AttachmentKind): number {
  return totalHostAttachments(hostId, kind)
}

export function hostAttachmentBytes(hostId: string, pool?: AttachmentQuotaPool): number {
  return totalHostBytes(hostId, pool)
}

export function hostOutboxAttachmentCount(hostId: string, kind?: AttachmentKind): number {
  if (kind !== undefined) return totalHostOutboxByKind(hostId, kind)
  return totalHostOutboxByKind(hostId, 'file') + totalHostOutboxByKind(hostId, 'image')
}

export function trackOutboxAttachments(
  chatKey: string,
  attachments: DraftAttachment[],
  transport?: Partial<Pick<AttachmentTransport, 'call' | 'canChunkUpload' | 'abortFn'>> & {
    translate?: (message: string) => string
  },
): { ok: boolean; error: string | null } {
  if (attachments.length === 0) return { ok: true, error: null }
  pruneExpiredOutbox()
  const hostId = hostIdOfChatKey(chatKey)
  const translate = transport?.translate ?? ((s: string) => s)
  const planned: Array<{
    attachment: DraftAttachment
    prev?: InflightOutboxEntry
    pool: AttachmentQuotaPool
    stagedBytes: number
  }> = []
  const deltaCountByKind: Record<AttachmentKind, number> = { file: 0, image: 0 }
  const deltaBytesByPool: Record<AttachmentQuotaPool, number> = { memory: 0, disk: 0 }

  for (const attachment of attachments) {
    const prev = inflightOutbox.get(attachment)
    const committed = hasCommittedStage(attachment)
    if (!committed && transport?.canChunkUpload === false && attachment.item.size > LEGACY_SINGLE_MAX_BYTES) {
      return {
        ok: false,
        error: translate('Update DS Bot on the computer to send files larger than 2.8 MB'),
      }
    }
    let pool: AttachmentQuotaPool
    let stagedBytes: number
    if (committed) {
      const fallbackCanChunk = transport?.canChunkUpload ?? (prev !== undefined ? prev.pool === 'disk' : true)
      pool = attachment.pool ?? prev?.pool ?? quotaPoolOf(attachment.item, fallbackCanChunk)
      stagedBytes = attachment.stagedBytes ?? prev?.stagedBytes ?? stagedBytesOf(attachment.item, fallbackCanChunk)
    } else if (transport?.canChunkUpload !== undefined) {
      pool = quotaPoolOf(attachment.item, transport.canChunkUpload)
      stagedBytes = stagedBytesOf(attachment.item, transport.canChunkUpload)
    } else {
      const fallbackCanChunk = prev !== undefined ? prev.pool === 'disk' : true
      pool = attachment.pool ?? prev?.pool ?? quotaPoolOf(attachment.item, fallbackCanChunk)
      stagedBytes = attachment.stagedBytes ?? prev?.stagedBytes ?? stagedBytesOf(attachment.item, fallbackCanChunk)
    }
    if (prev === undefined) {
      deltaCountByKind[attachment.item.kind] += 1
      deltaBytesByPool[pool] += stagedBytes
    } else if (prev.pool !== pool) {
      deltaBytesByPool[pool] += stagedBytes
    } else if (stagedBytes > prev.stagedBytes) {
      deltaBytesByPool[pool] += stagedBytes - prev.stagedBytes
    }
    planned.push({ attachment, prev, pool, stagedBytes })
  }

  // Check non-evictable occupancy (active chat drafts + in-flight outbox + incoming delta)
  // before evicting any inactive chats so a rejected send never discards another chat's drafts.
  const hasIncomingDelta = deltaCountByKind.file > 0
    || deltaCountByKind.image > 0
    || deltaBytesByPool.memory > 0
    || deltaBytesByPool.disk > 0
  if (hasIncomingDelta && isHostQuotaDegraded(hostId)) {
    triggerPendingAbortFlush(hostId, transport?.call)
    return {
      ok: false,
      error: translate('Too much attachment data is currently sending. Try again in a moment.'),
    }
  }
  const activeEntry = entries.get(chatKey)
  const activeList = activeEntry?.attachments ?? EMPTY
  const activeCanChunk = activeEntry?.transport.canChunkUpload ?? (transport?.canChunkUpload ?? true)

  for (const kind of ['file', 'image'] as const) {
    const delta = deltaCountByKind[kind]
    if (delta <= 0) continue
    const activeCount = activeList.filter(entry => entry.item.kind === kind && occupiesHostQuota(entry)).length
    const outboxCount = totalHostOutboxByKind(hostId, kind) + totalHostPendingAbortsByKind(hostId, kind)
    if (activeCount + outboxCount + delta > MAX_DOCUMENTS) {
      triggerPendingAbortFlush(hostId, transport?.call)
      const message = kind === 'image'
        ? 'Too many photos are currently sending. Try again in a moment.'
        : 'Too many files are currently sending. Try again in a moment.'
      return { ok: false, error: translate(message) }
    }
  }

  for (const pool of ['memory', 'disk'] as const) {
    const deltaBytes = deltaBytesByPool[pool]
    if (deltaBytes <= 0) continue
    const activeBytes = activeList.reduce((sum, entry) => (
      occupiesHostQuota(entry) && attachmentPoolOf(entry, activeCanChunk) === pool
        ? sum + attachmentStagedBytesOf(entry, activeCanChunk)
        : sum
    ), 0)
    const outboxBytes = totalHostOutboxBytesByPool(hostId, pool) + totalHostPendingAbortBytesByPool(hostId, pool)
    if (activeBytes + outboxBytes + deltaBytes > quotaForPool(pool)) {
      triggerPendingAbortFlush(hostId, transport?.call)
      return {
        ok: false,
        error: translate('Too much attachment data is currently sending. Try again in a moment.'),
      }
    }
  }

  const freedBytesByPool: Record<AttachmentQuotaPool, number> = { memory: 0, disk: 0 }
  for (const kind of ['file', 'image'] as const) {
    if (deltaCountByKind[kind] > 0) {
      const freed = evictOldestInactiveForHost(hostId, chatKey, kind, deltaCountByKind[kind])
      freedBytesByPool.memory += freed.memory
      freedBytesByPool.disk += freed.disk
    }
  }
  for (const pool of ['memory', 'disk'] as const) {
    if (deltaBytesByPool[pool] > 0) {
      evictOldestInactiveForHostBytes(hostId, chatKey, pool, deltaBytesByPool[pool], freedBytesByPool[pool])
    }
  }

  const now = Date.now()
  for (const { attachment, prev, pool, stagedBytes } of planned) {
    attachment.pool = pool
    attachment.stagedBytes = stagedBytes
    const hasStagedId = Boolean(attachment.handle?.stagedId ?? attachment.stagedId)
    const committedAt = prev?.committedAt ?? attachment.handle?.stagedAt ?? (hasStagedId ? now : undefined)
    inflightOutbox.set(attachment, {
      hostId,
      kind: attachment.item.kind,
      pool,
      stagedBytes,
      trackedAt: prev?.trackedAt ?? now,
      committedAt,
      call: transport?.call ?? prev?.call,
      abortFn: transport?.abortFn ?? prev?.abortFn,
    })
  }
  return { ok: true, error: null }
}

export function onClearAllDraftAttachments(listener: () => void): () => void {
  clearAllListeners.add(listener)
  return () => {
    clearAllListeners.delete(listener)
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
  pruneExpiredOutbox()
  const translate = options.translate ?? ((s: string) => s)
  const existing = touchEntry(chatKey)
  const currentList = existing?.attachments ?? EMPTY
  const currentCanChunk = existing?.transport.canChunkUpload ?? options.canChunkUpload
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
    if (!options.canChunkUpload && item.size > LEGACY_SINGLE_MAX_BYTES) {
      firstError ??= translate('Update DS Bot on the computer to send files larger than 2.8 MB')
      item.cleanup?.()
      continue
    }
    candidatesByKind[item.kind].push(item)
  }

  const hostId = hostIdOfChatKey(chatKey)

  if (isHostQuotaDegraded(hostId)) {
    triggerPendingAbortFlush(hostId, options.call)
    for (const kind of ['file', 'image'] as const) {
      for (const item of candidatesByKind[kind]) item.cleanup?.()
      candidatesByKind[kind] = []
    }
    firstError ??= translate('Too much attachment data is currently sending. Try again in a moment.')
    return { accepted: [], error: firstError }
  }

  // Step 1: Check non-evictable per-kind 20-entry caps (active chat + in-flight outbox)
  // before evicting any inactive chats so a rejected batch never discards another chat's drafts.
  for (const kind of ['file', 'image'] as const) {
    const incoming = candidatesByKind[kind]
    if (incoming.length === 0) continue

    const messageCount = currentList.filter(entry => entry.item.kind === kind).length
    const activeHostCount = currentList.filter(entry => entry.item.kind === kind && occupiesHostQuota(entry)).length
    const outboxCount = totalHostOutboxByKind(hostId, kind) + totalHostPendingAbortsByKind(hostId, kind)

    if (messageCount + incoming.length > MAX_DOCUMENTS || activeHostCount + outboxCount + incoming.length > MAX_DOCUMENTS) {
      triggerPendingAbortFlush(hostId, options.call)
      for (const item of incoming) item.cleanup?.()
      candidatesByKind[kind] = []
      let message: string
      if (messageCount + incoming.length > MAX_DOCUMENTS) {
        if (kind === 'file') {
          try {
            checkDocumentCount(messageCount + incoming.length)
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
    }
  }

  // Step 2: Check non-evictable host byte quotas (64 MiB memory / 128 MiB disk) across
  // both kinds before evicting any inactive chats.
  const incomingBytesByPool: Record<AttachmentQuotaPool, number> = { memory: 0, disk: 0 }
  for (const pool of ['memory', 'disk'] as const) {
    const poolCandidates = [...candidatesByKind.file, ...candidatesByKind.image]
      .filter(item => quotaPoolOf(item, options.canChunkUpload) === pool)
    if (poolCandidates.length === 0) continue

    const incomingBytes = poolCandidates.reduce(
      (sum, item) => sum + stagedBytesOf(item, options.canChunkUpload),
      0,
    )
    const activeBytes = currentList.reduce((sum, entry) => (
      occupiesHostQuota(entry) && attachmentPoolOf(entry, currentCanChunk) === pool
        ? sum + attachmentStagedBytesOf(entry, currentCanChunk)
        : sum
    ), 0)
    const outboxBytes = totalHostOutboxBytesByPool(hostId, pool) + totalHostPendingAbortBytesByPool(hostId, pool)
    const quota = quotaForPool(pool)

    if (activeBytes + outboxBytes + incomingBytes > quota) {
      triggerPendingAbortFlush(hostId, options.call)
      const rejected = new Set(poolCandidates)
      for (const item of poolCandidates) item.cleanup?.()
      candidatesByKind.file = candidatesByKind.file.filter(item => !rejected.has(item))
      candidatesByKind.image = candidatesByKind.image.filter(item => !rejected.has(item))
      const message = activeBytes + incomingBytes > quota
        ? 'Attachments exceed the host staging limit. Remove some and try again.'
        : 'Too much attachment data is currently sending. Try again in a moment.'
      firstError ??= translate(message)
      continue
    }
    incomingBytesByPool[pool] = incomingBytes
  }

  // Step 3: Evict oldest inactive chats for this host to satisfy both per-kind count caps
  // and cross-kind byte quotas, then admit the validated candidates.
  const freedBytesByPool: Record<AttachmentQuotaPool, number> = { memory: 0, disk: 0 }
  for (const kind of ['file', 'image'] as const) {
    const incoming = candidatesByKind[kind]
    if (incoming.length === 0) continue
    const freed = evictOldestInactiveForHost(hostId, chatKey, kind, incoming.length)
    freedBytesByPool.memory += freed.memory
    freedBytesByPool.disk += freed.disk
  }
  for (const pool of ['memory', 'disk'] as const) {
    const incomingBytes = incomingBytesByPool[pool]
    if (incomingBytes <= 0) continue
    evictOldestInactiveForHostBytes(hostId, chatKey, pool, incomingBytes, freedBytesByPool[pool])
  }
  for (const kind of ['file', 'image'] as const) {
    for (const item of candidatesByKind[kind]) {
      accepted.push({
        item,
        status: 'queued',
        progress: 0,
        pool: quotaPoolOf(item, options.canChunkUpload),
        stagedBytes: stagedBytesOf(item, options.canChunkUpload),
        handle: {},
      })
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
    pendingQueue.push({ chatKey, id: entry.item.id, canChunkUpload: options.canChunkUpload })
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
  const quota = quotaOfAttachment(target, chatEntry.transport.canChunkUpload)
  void abortAndCleanup(
    target,
    call ?? chatEntry.transport.call,
    chatEntry.transport.abortFn,
    true,
    chatEntry.hostId,
    { quota, reserveUntilConfirmed: true },
  )
  const remaining = chatEntry.attachments.filter(entry => entry.item.id !== id)
  if (remaining.length === 0) {
    entries.delete(chatKey)
  } else {
    chatEntry.attachments = remaining
  }
  notify(chatKey)
}

export function retryDraftAttachment(
  chatKey: string,
  id: string,
  transport?: AttachmentTransport,
  translate: (message: string) => string = (s) => s,
): { ok: boolean; error: string | null } {
  pruneExpiredOutbox()
  const chatEntry = touchEntry(chatKey)
  if (chatEntry === undefined) return { ok: false, error: null }
  const target = chatEntry.attachments.find(entry => entry.item.id === id)
  if (target === undefined || target.status !== 'error') return { ok: false, error: null }
  const prevCanChunk = chatEntry.transport.canChunkUpload
  if (transport !== undefined) chatEntry.transport = transport
  const canChunkUpload = chatEntry.transport.canChunkUpload

  if (!canChunkUpload && target.item.size > LEGACY_SINGLE_MAX_BYTES) {
    const error = translate('Update DS Bot on the computer to send files larger than 2.8 MB')
    patchAttachment(chatKey, id, { error })
    return { ok: false, error }
  }

  const hostId = chatEntry.hostId
  if (isHostQuotaDegraded(hostId)) {
    triggerPendingAbortFlush(hostId, chatEntry.transport.call)
    const error = translate('Too much attachment data is currently sending. Try again in a moment.')
    patchAttachment(chatKey, id, { error })
    return { ok: false, error }
  }
  const kind = target.item.kind
  const nextPool = quotaPoolOf(target.item, canChunkUpload)
  const nextStagedBytes = stagedBytesOf(target.item, canChunkUpload)

  // Since errored drafts do not occupy host capacity, re-admit against both per-kind
  // 20-entry caps and target-pool byte quotas before re-queuing.
  const activeKindCount = chatEntry.attachments.filter(entry => (
    entry.item.id !== id && occupiesHostQuota(entry) && entry.item.kind === kind
  )).length
  const outboxKindCount = totalHostOutboxByKind(hostId, kind) + totalHostPendingAbortsByKind(hostId, kind)
  if (activeKindCount + outboxKindCount + 1 > MAX_DOCUMENTS) {
    triggerPendingAbortFlush(hostId, chatEntry.transport.call)
    const message = activeKindCount + 1 > MAX_DOCUMENTS
      ? (kind === 'image' ? 'You can send up to 20 photos per message' : 'You can send up to 20 files per message')
      : (kind === 'image'
        ? 'Too many photos are currently sending. Try again in a moment.'
        : 'Too many files are currently sending. Try again in a moment.')
    const error = translate(message)
    patchAttachment(chatKey, id, { error })
    return { ok: false, error }
  }

  const activeBytes = chatEntry.attachments.reduce((sum, entry) => (
    entry.item.id !== id && occupiesHostQuota(entry) && attachmentPoolOf(entry, prevCanChunk) === nextPool
      ? sum + attachmentStagedBytesOf(entry, prevCanChunk)
      : sum
  ), 0)
  const outboxBytes = totalHostOutboxBytesByPool(hostId, nextPool) + totalHostPendingAbortBytesByPool(hostId, nextPool)
  const quota = quotaForPool(nextPool)
  if (activeBytes + outboxBytes + nextStagedBytes > quota) {
    triggerPendingAbortFlush(hostId, chatEntry.transport.call)
    const message = activeBytes + nextStagedBytes > quota
      ? 'Attachments exceed the host staging limit. Remove some and try again.'
      : 'Too much attachment data is currently sending. Try again in a moment.'
    const error = translate(message)
    patchAttachment(chatKey, id, { error })
    return { ok: false, error }
  }

  const freedBytesByPool = evictOldestInactiveForHost(hostId, chatKey, kind, 1)
  evictOldestInactiveForHostBytes(hostId, chatKey, nextPool, nextStagedBytes, freedBytesByPool[nextPool])

  target.handle.uploadId = undefined
  target.handle.promise = undefined
  patchAttachment(chatKey, id, {
    status: 'queued',
    progress: 0,
    error: undefined,
    uploadId: undefined,
    promise: undefined,
    pool: nextPool,
    stagedBytes: nextStagedBytes,
  })
  pendingQueue.push({ chatKey, id, canChunkUpload })
  queueMicrotask(pumpUploads)
  return { ok: true, error: null }
}

// Detaches staged attachments from the draft store when handing them off to the
// outbox on send: in-flight uploads keep running, local files stay alive, and the
// detached entries remain accounted for in the host's staging count & byte budgets
// until `releaseOutboxAttachments` is called when the send settles or is discarded.
export function takeDraftAttachments(chatKey: string): DraftAttachment[] {
  pruneExpiredOutbox()
  const chatEntry = entries.get(chatKey)
  if (chatEntry === undefined) return []
  const taken = chatEntry.attachments
  entries.delete(chatKey)
  removeQueued(chatKey)
  const now = Date.now()
  for (const attachment of taken) {
    if (!occupiesHostQuota(attachment)) continue
    const pool = attachmentPoolOf(attachment, chatEntry.transport.canChunkUpload)
    const stagedBytes = attachmentStagedBytesOf(attachment, chatEntry.transport.canChunkUpload)
    attachment.pool = pool
    attachment.stagedBytes = stagedBytes
    const hasStagedId = Boolean(attachment.handle?.stagedId ?? attachment.stagedId)
    const committedAt = attachment.handle?.stagedAt ?? (hasStagedId ? now : undefined)
    inflightOutbox.set(attachment, {
      hostId: chatEntry.hostId,
      kind: attachment.item.kind,
      pool,
      stagedBytes,
      trackedAt: now,
      committedAt,
      call: chatEntry.transport.call,
      abortFn: chatEntry.transport.abortFn,
    })
  }
  notify(chatKey)
  return taken
}

// Aborts remote staged entries and in-flight uploads on `hostId` without bumping
// `hostTeardownGenerations`, deleting local draft `entries`, or deleting local
// cached files (`item.cleanup?.()`). Used on passive cloud-auth expiry so unsent
// drafts and outbox items stay intact and retryable until explicit sign-out or a
// verified account switch.
export function abortHostStagedAttachments(
  hostId: string,
  call?: AttachmentCall,
  timeoutMs = ABORT_FLUSH_TIMEOUT_MS,
): Promise<void> {
  const aborts: Promise<void>[] = []
  for (const [chatKey, chatEntry] of [...entries.entries()]) {
    if (chatEntry.hostId !== hostId) continue
    removeQueued(chatKey)
    const activeCall = call ?? chatEntry.transport.call
    const abortFn = chatEntry.transport.abortFn
    let changed = false
    const nextAttachments = chatEntry.attachments.map(attachment => {
      const hasRemote = Boolean(
        attachment.handle?.uploadId
        ?? attachment.uploadId
        ?? attachment.handle?.stagedId
        ?? attachment.stagedId
        ?? attachment.handle?.promise
        ?? attachment.promise,
      )
      if (!hasRemote && attachment.status !== 'uploading' && attachment.status !== 'queued') {
        return attachment
      }
      changed = true
      const quota = quotaOfAttachment(attachment, chatEntry.transport.canChunkUpload)
      aborts.push(abortAndCleanup(attachment, activeCall, abortFn, false, hostId, {
        quota,
        reserveUntilConfirmed: true,
        enqueuePendingBeforeCall: call === undefined,
      }))
      return {
        ...attachment,
        status: 'error' as const,
        progress: 0,
        stagedId: undefined,
        uploadId: undefined,
        promise: undefined,
        pool: undefined,
        stagedBytes: undefined,
        error: undefined,
      }
    })
    if (changed) {
      chatEntry.attachments = nextAttachments
      notify(chatKey)
    }
  }
  for (const [attachment, info] of [...inflightOutbox.entries()]) {
    if (info.hostId !== hostId) continue
    // Remove from inflightOutbox before handing the quota reservation to
    // inflightHostAborts/pendingHostAborts so the slot/bytes are never
    // double-counted while the abort is in flight or retained after confirmation.
    // Chat.tsx's outbox row and local cached files stay intact for retry.
    inflightOutbox.delete(attachment)
    const committedAt = info.committedAt ?? attachment.handle?.stagedAt
    const quota: PendingAbortQuota = {
      kind: info.kind,
      pool: info.pool,
      stagedBytes: info.stagedBytes,
      expiresAt: (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
    }
    aborts.push(abortAndCleanup(attachment, call ?? info.call, info.abortFn, false, hostId, {
      quota,
      reserveUntilConfirmed: true,
      enqueuePendingBeforeCall: call === undefined,
    }))
  }
  return awaitBounded(aborts, timeoutMs)
}

export function clearHostDraftAttachments(
  hostId: string,
  call?: AttachmentCall,
  timeoutMs = ABORT_FLUSH_TIMEOUT_MS,
): Promise<void> {
  hostTeardownGenerations.set(hostId, (hostTeardownGenerations.get(hostId) ?? 0) + 1)
  const aborts: Promise<void>[] = []
  for (const [key, entry] of [...entries.entries()]) {
    if (entry.hostId === hostId) aborts.push(...evictChatEntry(key, call))
  }
  for (const [attachment, info] of [...inflightOutbox.entries()]) {
    if (info.hostId !== hostId) continue
    inflightOutbox.delete(attachment)
    const committedAt = info.committedAt ?? attachment.handle?.stagedAt
    const quota: PendingAbortQuota = {
      kind: info.kind,
      pool: info.pool,
      stagedBytes: info.stagedBytes,
      expiresAt: (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
    }
    // Keep the local cached file alive for in-flight outbox entries on host switch so the
    // failed outbox bubble in Chat.tsx can be retried after switching back; Chat.tsx runs
    // `item.cleanup?.()` when the outbox row eventually settles, is discarded, or on sign-out.
    aborts.push(abortAndCleanup(attachment, call ?? info.call, info.abortFn, false, hostId, { quota, reserveUntilConfirmed: true }))
  }
  return awaitBounded(aborts, timeoutMs)
}

export function clearAllDraftAttachments(
  call?: AttachmentCall,
  timeoutMs = ABORT_FLUSH_TIMEOUT_MS,
  options?: ClearAllDraftAttachmentsOptions,
): Promise<void> {
  globalTeardownGeneration += 1
  const clearOutbox = options?.clearOutbox ?? false
  const callHostId = options?.callHostId
  const aborts: Promise<void>[] = []
  for (const [key, entry] of [...entries.entries()]) {
    const hostCall = call !== undefined && (callHostId === undefined || callHostId === entry.hostId)
      ? call
      : undefined
    aborts.push(...evictChatEntry(key, hostCall, { enqueuePendingBeforeCall: hostCall === undefined }))
  }
  for (const [attachment, info] of [...inflightOutbox.entries()]) {
    inflightOutbox.delete(attachment)
    const hostCall = call !== undefined && (callHostId === undefined || callHostId === info.hostId)
      ? call
      : undefined
    const committedAt = info.committedAt ?? attachment.handle?.stagedAt
    const quota: PendingAbortQuota = {
      kind: info.kind,
      pool: info.pool,
      stagedBytes: info.stagedBytes,
      expiresAt: (committedAt ?? Date.now()) + HOST_STAGED_TTL_MS,
    }
    aborts.push(abortAndCleanup(attachment, hostCall ?? info.call, info.abortFn, clearOutbox, info.hostId, {
      quota,
      reserveUntilConfirmed: true,
      enqueuePendingBeforeCall: hostCall === undefined,
    }))
  }
  if (clearOutbox) {
    for (const listener of [...clearAllListeners]) {
      try { listener() } catch {}
    }
  }
  return awaitBounded(aborts, timeoutMs)
}
