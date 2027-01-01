import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LEGACY_SINGLE_MAX_BYTES, uploadAttachment, type PickedAttachment, type UploadOptions, type UploadedStage } from '../../team/upload.ts'
import { MAX_DOCUMENTS } from './documents.ts'
import {
  HOST_STAGED_DISK_QUOTA_BYTES,
  HOST_STAGED_MEMORY_QUOTA_BYTES,
  HOST_STAGED_TTL_MS,
  PENDING_ABORT_RETRY_BASE_MS,
  abortHostStagedAttachment,
  abortHostStagedAttachments,
  abortOutboxAttachments,
  abortOutboxStagedTarget,
  clearAllDraftAttachments,
  clearHostDraftAttachments,
  clearPendingHostAborts,
  draftAttachmentsOf,
  enqueueDraftAttachments,
  flushAndAwaitHostAborts,
  flushPendingHostAborts,
  hasPendingOrInflightHostAborts,
  hostAttachmentBytes,
  hostAttachmentCount,
  hostOutboxAttachmentCount,
  hostTeardownGeneration,
  isOutboxAttachmentTracked,
  markOutboxAttachmentStaged,
  onClearAllDraftAttachments,
  pendingHostAbortCount,
  pruneExpiredOutbox,
  releaseOutboxAttachments,
  removeDraftAttachment,
  retryDraftAttachment,
  setHostAbortCall,
  subscribeDraftAttachments,
  takeDraftAttachments,
  trackOutboxAttachments,
  type AttachmentCall,
} from './draft-attachments.ts'

interface DeferredUpload {
  item: PickedAttachment
  options: UploadOptions
  resolve: (stage: UploadedStage) => void
  reject: (err: unknown) => void
}

function makeItem(
  id: string,
  overrides: Partial<PickedAttachment> = {},
): PickedAttachment & { cleaned: boolean } {
  const item: PickedAttachment & { cleaned: boolean } = {
    id,
    kind: 'file',
    name: `${id}.txt`,
    mediaType: 'text/plain',
    size: 1024,
    readSlice: async () => new Uint8Array([1, 2, 3]),
    cleaned: false,
    cleanup() {
      item.cleaned = true
    },
    ...overrides,
  }
  return item
}

function createHarness() {
  const uploads: DeferredUpload[] = []
  const aborted: { uploadId?: string; id?: string }[] = []
  const call: AttachmentCall = async () => ({})
  const uploadFn = (item: PickedAttachment, options: UploadOptions): Promise<UploadedStage> => {
    return new Promise<UploadedStage>((resolve, reject) => {
      uploads.push({ item, options, resolve, reject })
    })
  }
  const abortFn = async (_call: typeof call, target: { uploadId?: string; id?: string }) => {
    aborted.push(target)
  }
  const baseOptions = {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn,
    abortFn,
  }
  return { uploads, aborted, call, uploadFn, abortFn, baseOptions }
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

test('attachments and in-flight uploads survive switching away and returning to a chat', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, baseOptions } = createHarness()
  const chatA = 'host-a:bot:chief'
  const chatB = 'host-a:bot:coder'
  const fileA = makeItem('a-1')

  let notifications = 0
  const unsubA = subscribeDraftAttachments(chatA, () => { notifications += 1 })
  const res = enqueueDraftAttachments(chatA, [fileA], baseOptions)
  assert.equal(res.error, null)
  assert.equal(res.accepted.length, 1)

  await flush()
  assert.equal(uploads.length, 1)
  uploads[0].options.onUploadId?.('up-1')
  uploads[0].options.onProgress?.(512, 1024)
  assert.equal(draftAttachmentsOf(chatA)[0].status, 'uploading')
  assert.equal(draftAttachmentsOf(chatA)[0].progress, 0.5)

  // Simulate switching from chat A to chat B (Composer A unmounts and unsubscribes).
  unsubA()
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(fileA.cleaned, false)
  assert.equal(aborted.length, 0)

  // Upload finishes in the background while the user is on chat B.
  uploads[0].resolve({ id: 'staged-a1', kind: 'file', size: 1024 })
  await flush()

  // Returning to chat A restores the ready attachment with its stagedId intact.
  const restored = draftAttachmentsOf(chatA)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].status, 'ready')
  assert.equal(restored[0].stagedId, 'staged-a1')
  assert.equal(restored[0].handle.stagedId, 'staged-a1')
  assert.ok(notifications > 0)

  clearAllDraftAttachments()
})

test('explicit removal aborts in-flight upload, calls abortStagedAttachment, and runs cleanup', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, call, baseOptions } = createHarness()
  const chatA = 'host-a:bot:remove-test'
  const fileA = makeItem('rem-1')

  enqueueDraftAttachments(chatA, [fileA], baseOptions)
  await flush()
  assert.equal(uploads.length, 1)
  uploads[0].options.onUploadId?.('up-rem-1')

  removeDraftAttachment(chatA, 'rem-1', call)
  assert.equal(uploads[0].options.signal?.aborted, true)
  assert.deepEqual(aborted, [{ uploadId: 'up-rem-1', id: undefined }])
  assert.equal(fileA.cleaned, true)
  assert.equal(draftAttachmentsOf(chatA).length, 0)

  clearAllDraftAttachments()
})

test('retry resets an errored attachment and uploads it again', async () => {
  clearAllDraftAttachments()
  const { uploads, baseOptions } = createHarness()
  const chatA = 'host-a:bot:retry-test'
  const fileA = makeItem('ret-1')

  enqueueDraftAttachments(chatA, [fileA], baseOptions)
  await flush()
  uploads[0].reject(new Error('network blip'))
  await flush()

  assert.equal(draftAttachmentsOf(chatA)[0].status, 'error')
  assert.equal(draftAttachmentsOf(chatA)[0].error, 'network blip')

  retryDraftAttachment(chatA, 'ret-1')
  await flush()
  assert.equal(uploads.length, 2)
  assert.equal(draftAttachmentsOf(chatA)[0].status, 'uploading')

  uploads[1].resolve({ id: 'staged-ret-1', kind: 'file', size: 1024 })
  await flush()
  assert.equal(draftAttachmentsOf(chatA)[0].status, 'ready')
  assert.equal(draftAttachmentsOf(chatA)[0].stagedId, 'staged-ret-1')

  clearAllDraftAttachments()
})

test('takeDraftAttachments detaches for send without aborting or running cleanup', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, baseOptions } = createHarness()
  const chatA = 'host-a:bot:send-test'
  const fileA = makeItem('send-1')

  enqueueDraftAttachments(chatA, [fileA], baseOptions)
  await flush()
  assert.equal(uploads.length, 1)
  uploads[0].options.onUploadId?.('up-send-1')

  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 1)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(uploads[0].options.signal?.aborted, false)
  assert.equal(aborted.length, 0)
  assert.equal(fileA.cleaned, false)

  // In-flight upload completes after handoff and populates handle.stagedId for outbox without re-adding to store.
  uploads[0].resolve({ id: 'staged-send-1', kind: 'file', size: 1024 })
  await flush()
  assert.equal(taken[0].handle.stagedId, 'staged-send-1')
  assert.equal(draftAttachmentsOf(chatA).length, 0)

  clearAllDraftAttachments()
})

test('staging across multiple chats evicts oldest inactive chat attachments to stay within MAX_DOCUMENTS', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chat1 = `${hostA}:bot:c1`
  const chat2 = `${hostA}:bot:c2`
  const chat3 = `${hostA}:bot:c3`
  const otherHostChat = 'host-b:bot:c1'

  const items1 = Array.from({ length: 12 }, (_, i) => makeItem(`c1-${i}`))
  const items2 = Array.from({ length: 6 }, (_, i) => makeItem(`c2-${i}`))
  const itemsOther = Array.from({ length: 5 }, (_, i) => makeItem(`hb-${i}`))

  enqueueDraftAttachments(chat1, items1, baseOptions)
  enqueueDraftAttachments(chat2, items2, baseOptions)
  enqueueDraftAttachments(otherHostChat, itemsOther, baseOptions)
  await flush()

  // Resolve the first two active uploads so they have stagedIds to verify abortStagedAttachment is called on eviction.
  uploads[0].resolve({ id: 'staged-c1-0', kind: 'file', size: 1024 })
  uploads[1].resolve({ id: 'staged-c1-1', kind: 'file', size: 1024 })
  await flush()

  assert.equal(hostAttachmentCount(hostA), 18)
  assert.equal(hostAttachmentCount('host-b'), 5)

  // Staging 5 files in chat3 would reach 23 > MAX_DOCUMENTS (20), so oldest inactive chat1 (12 files) is evicted.
  const items3 = Array.from({ length: 5 }, (_, i) => makeItem(`c3-${i}`))
  const res = enqueueDraftAttachments(chat3, items3, baseOptions)
  assert.equal(res.error, null)
  assert.equal(draftAttachmentsOf(chat1).length, 0)
  assert.equal(draftAttachmentsOf(chat2).length, 6)
  assert.equal(draftAttachmentsOf(chat3).length, 5)
  assert.ok(hostAttachmentCount(hostA) <= MAX_DOCUMENTS)
  assert.equal(hostAttachmentCount('host-b'), 5)

  // Every evicted item in chat1 was cleaned up and staged ones were aborted on the host.
  assert.equal(items1.every(item => item.cleaned), true)
  assert.equal(aborted.some(a => a.id === 'staged-c1-0'), true)
  assert.equal(aborted.some(a => a.id === 'staged-c1-1'), true)

  clearAllDraftAttachments()
})

test('host switch clears and aborts only the previous host attachments; sign-out clears all', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, call, baseOptions } = createHarness()
  const chatA = 'host-a:bot:chief'
  const chatB = 'host-b:bot:chief'
  const fileA = makeItem('ha-1')
  const fileB = makeItem('hb-1')

  enqueueDraftAttachments(chatA, [fileA], baseOptions)
  enqueueDraftAttachments(chatB, [fileB], baseOptions)
  await flush()
  uploads[0].options.onUploadId?.('up-ha-1')
  uploads[1].options.onUploadId?.('up-hb-1')

  clearHostDraftAttachments('host-a', call)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(fileA.cleaned, true)
  assert.equal(uploads[0].options.signal?.aborted, true)
  assert.deepEqual(aborted, [{ uploadId: 'up-ha-1', id: undefined }])

  // Host B remains intact until sign-out clears all hosts.
  assert.equal(draftAttachmentsOf(chatB).length, 1)
  assert.equal(fileB.cleaned, false)
  assert.equal(uploads[1].options.signal?.aborted, false)

  clearAllDraftAttachments(call)
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(fileB.cleaned, true)
  assert.equal(uploads[1].options.signal?.aborted, true)
})

test('per-host 20-slot accounting and cross-chat eviction are separated by kind (image vs file)', async () => {
  clearAllDraftAttachments()
  const { uploads, aborted, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`

  const filesA = Array.from({ length: 12 }, (_, i) => makeItem(`fa-${i}`, { kind: 'file' }))
  const imagesA = Array.from({ length: 4 }, (_, i) => makeItem(`ia-${i}`, { kind: 'image', name: `ia-${i}.jpg`, mediaType: 'image/jpeg' }))
  enqueueDraftAttachments(chatA, [...filesA, ...imagesA], baseOptions)
  await flush()

  // Resolve the first two uploads (files) so they have stagedIds.
  uploads[0].resolve({ id: 'staged-fa-0', kind: 'file', size: 1024 })
  uploads[1].resolve({ id: 'staged-fa-1', kind: 'file', size: 1024 })
  await flush()

  // Staging 9 images in chat B makes 13 images + 12 files = 25 total, but each kind <= 20.
  // Neither chat A's files nor chat A's images should be evicted.
  const imagesB = Array.from({ length: 9 }, (_, i) => makeItem(`ib-${i}`, { kind: 'image', name: `ib-${i}.jpg`, mediaType: 'image/jpeg' }))
  const resImages = enqueueDraftAttachments(chatB, imagesB, baseOptions)
  assert.equal(resImages.error, null)
  assert.equal(resImages.accepted.length, 9)
  assert.equal(draftAttachmentsOf(chatA).length, 16)
  assert.equal(hostAttachmentCount(hostA, 'file'), 12)
  assert.equal(hostAttachmentCount(hostA, 'image'), 13)
  assert.equal(filesA.some(f => f.cleaned), false)
  assert.equal(imagesA.some(img => img.cleaned), false)
  assert.equal(aborted.length, 0)

  // Now staging 10 files in chat B exceeds the 20-file cap (12 + 10 = 22 > 20).
  // Only chat A's 12 files are evicted; chat A's 4 images remain untouched.
  const filesB = Array.from({ length: 10 }, (_, i) => makeItem(`fb-${i}`, { kind: 'file' }))
  const resFiles = enqueueDraftAttachments(chatB, filesB, baseOptions)
  assert.equal(resFiles.error, null)
  assert.equal(resFiles.accepted.length, 10)
  assert.equal(draftAttachmentsOf(chatA).length, 4)
  assert.equal(draftAttachmentsOf(chatA).every(a => a.item.kind === 'image'), true)
  assert.equal(filesA.every(f => f.cleaned), true)
  assert.equal(imagesA.some(img => img.cleaned), false)
  assert.equal(aborted.some(a => a.id === 'staged-fa-0'), true)
  assert.equal(aborted.some(a => a.id === 'staged-fa-1'), true)
  // Staged evicted items stay reserved in inflightHostAborts until abort RPC settles.
  assert.equal(hostAttachmentCount(hostA, 'file'), 12)
  await flush()
  assert.equal(hostAttachmentCount(hostA, 'file'), 10)
  assert.equal(hostAttachmentCount(hostA, 'image'), 13)

  clearAllDraftAttachments()
})

test('in-flight outbox attachments count toward per-host per-kind 20-slot budget and prevent host pruneStaged overflow', async () => {
  clearAllDraftAttachments()
  const { baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const chatC = `${hostA}:bot:c`

  // Chat A stages 12 files and sends them (moving them into in-flight outbox).
  const filesA = Array.from({ length: 12 }, (_, i) => makeItem(`oa-${i}`, { kind: 'file' }))
  enqueueDraftAttachments(chatA, filesA, baseOptions)
  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 12)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(hostOutboxAttachmentCount(hostA, 'file'), 12)
  assert.equal(hostAttachmentCount(hostA, 'file'), 12)

  // Inactive chat C stages 5 draft files (12 outbox + 5 draft = 17 <= 20).
  const filesC = Array.from({ length: 5 }, (_, i) => makeItem(`oc-${i}`, { kind: 'file' }))
  assert.equal(enqueueDraftAttachments(chatC, filesC, baseOptions).error, null)
  assert.equal(hostAttachmentCount(hostA, 'file'), 17)

  // While chat A's 12 files are in flight, chat B tries to stage 9 files (12 + 9 = 21 > 20).
  // Even evicting chat C wouldn't make room, so chat B's batch is rejected cleanly and chat C is NOT needlessly evicted.
  const filesBTooMany = Array.from({ length: 9 }, (_, i) => makeItem(`ob-big-${i}`, { kind: 'file' }))
  const rejected = enqueueDraftAttachments(chatB, filesBTooMany, baseOptions)
  assert.equal(rejected.accepted.length, 0)
  assert.notEqual(rejected.error, null)
  assert.equal(filesBTooMany.every(f => f.cleaned), true)
  assert.equal(draftAttachmentsOf(chatC).length, 5)
  assert.equal(filesC.some(f => f.cleaned), false)

  // Meanwhile, staging 9 images in chat B succeeds because images have their own 20-slot budget.
  const imagesB = Array.from({ length: 9 }, (_, i) => makeItem(`ob-img-${i}`, { kind: 'image', name: `ob-${i}.jpg`, mediaType: 'image/jpeg' }))
  const imgRes = enqueueDraftAttachments(chatB, imagesB, baseOptions)
  assert.equal(imgRes.error, null)
  assert.equal(imgRes.accepted.length, 9)

  // Staging 8 files in chat B fits (12 outbox + 8 = 20 <= 20) after evicting inactive chat C's 5 files.
  const filesBFit = Array.from({ length: 8 }, (_, i) => makeItem(`ob-fit-${i}`, { kind: 'file' }))
  const fitRes = enqueueDraftAttachments(chatB, filesBFit, baseOptions)
  assert.equal(fitRes.error, null)
  assert.equal(fitRes.accepted.length, 8)
  assert.equal(draftAttachmentsOf(chatC).length, 0)
  assert.equal(filesC.every(f => f.cleaned), true)
  assert.equal(hostAttachmentCount(hostA, 'file'), 20)

  // Once chat A's send settles and releases its outbox slots, chat C can stage 12 more files cleanly.
  releaseOutboxAttachments(taken)
  assert.equal(hostOutboxAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentCount(hostA, 'file'), 8)

  // Re-tracking on retry works and host clear wipes in-flight outbox entries for that host.
  trackOutboxAttachments(chatA, taken)
  assert.equal(hostOutboxAttachmentCount(hostA, 'file'), 12)
  await clearHostDraftAttachments(hostA)
  assert.equal(hostOutboxAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentCount(hostA), 0)
})

test('host disk byte quota (128 MiB) evicts oldest inactive chats across kinds and rejects non-evictable overflow', async () => {
  await clearAllDraftAttachments()
  const { aborted, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const chatC = `${hostA}:bot:c`
  const TEN_MIB = 10 * 1024 * 1024

  // Chat A stages 10 x 10 MiB chunked files (100 MiB disk <= 128 MiB, count 10 <= 20).
  const filesA = Array.from({ length: 10 }, (_, i) => makeItem(`da-${i}`, { kind: 'file', size: TEN_MIB }))
  const resA = enqueueDraftAttachments(chatA, filesA, baseOptions)
  assert.equal(resA.error, null)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 100 * 1024 * 1024)
  for (const att of draftAttachmentsOf(chatA)) {
    att.handle.stagedId = `staged-${att.item.id}`
    att.stagedId = `staged-${att.item.id}`
  }

  // Chat B stages 10 x 10 MiB chunked files (total 20 files <= 20, but 200 MiB > 128 MiB disk quota).
  // Chat A's disk attachments must be evicted cleanly so the host never silently evicts them.
  const filesB = Array.from({ length: 10 }, (_, i) => makeItem(`db-${i}`, { kind: 'file', size: TEN_MIB }))
  const resB = enqueueDraftAttachments(chatB, filesB, baseOptions)
  assert.equal(resB.error, null)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(filesA.every(f => f.cleaned), true)
  assert.equal(aborted.length, 10)
  assert.equal(draftAttachmentsOf(chatB).length, 10)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 200 * 1024 * 1024)
  await flush()
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 100 * 1024 * 1024)

  // Cross-kind disk eviction: Chat C staging 3 x 12 MiB chunked images (36 MiB) pushes
  // disk usage to 136 MiB > 128 MiB, evicting Chat B's disk files.
  const imagesC = Array.from({ length: 3 }, (_, i) => makeItem(`dc-img-${i}`, {
    kind: 'image',
    name: `dc-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: 12 * 1024 * 1024,
  }))
  const resC = enqueueDraftAttachments(chatC, imagesC, baseOptions)
  assert.equal(resC.error, null)
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(filesB.every(f => f.cleaned), true)
  await flush()
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 36 * 1024 * 1024)

  // Move Chat C's 36 MiB into in-flight outbox, then stage 10 x 10 MiB (100 MiB) in Chat B.
  // 36 MiB outbox + 100 MiB incoming = 136 MiB > 128 MiB -> rejected cleanly without mutating state.
  const takenC = takeDraftAttachments(chatC)
  assert.equal(takenC.length, 3)
  const filesBOverflow = Array.from({ length: 10 }, (_, i) => makeItem(`db-ov-${i}`, { kind: 'file', size: TEN_MIB }))
  const resOverflow = enqueueDraftAttachments(chatB, filesBOverflow, baseOptions)
  assert.equal(resOverflow.accepted.length, 0)
  assert.match(String(resOverflow.error), /currently sending/i)
  assert.equal(filesBOverflow.every(f => f.cleaned), true)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 36 * 1024 * 1024)
  assert.ok(HOST_STAGED_DISK_QUOTA_BYTES === 128 * 1024 * 1024)

  for (const att of takenC) att.handle.abort?.abort()
  releaseOutboxAttachments(takenC)
  await clearAllDraftAttachments()
})

test('host memory byte quota (64 MiB) enforces base64 image expansion and rejects active+incoming overflow', async () => {
  await clearAllDraftAttachments()
  const { baseOptions } = createHarness()
  const legacyOptions = { ...baseOptions, canChunkUpload: false }
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const IMG_BYTES = LEGACY_SINGLE_MAX_BYTES // ~3.73 MiB base64 in host RAM

  // Chat A stages 12 x 2.8 MiB non-chunked images (~44.8 MiB base64 <= 64 MiB).
  const imgsA = Array.from({ length: 12 }, (_, i) => makeItem(`ma-${i}`, {
    kind: 'image',
    name: `ma-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  }))
  assert.equal(enqueueDraftAttachments(chatA, imgsA, legacyOptions).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'memory'), 12 * Math.ceil(IMG_BYTES / 3) * 4)

  // Chat B stages 8 x 2.8 MiB non-chunked images (~29.9 MiB base64); ~74.7 MiB > 64 MiB -> evicts Chat A.
  const imgsB = Array.from({ length: 8 }, (_, i) => makeItem(`mb-${i}`, {
    kind: 'image',
    name: `mb-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  }))
  assert.equal(enqueueDraftAttachments(chatB, imgsB, legacyOptions).error, null)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(imgsA.every(img => img.cleaned), true)

  // Adding 10 more 2.8 MiB images to Chat B itself (18 total <= 20 limit, ~67.2 MiB > 64 MiB) is rejected cleanly.
  const imgsBOverflow = Array.from({ length: 10 }, (_, i) => makeItem(`mb-ov-${i}`, {
    kind: 'image',
    name: `mb-ov-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  }))
  const rejected = enqueueDraftAttachments(chatB, imgsBOverflow, legacyOptions)
  assert.equal(rejected.accepted.length, 0)
  assert.match(String(rejected.error), /staging limit/i)
  assert.equal(imgsBOverflow.every(img => img.cleaned), true)
  assert.ok(HOST_STAGED_MEMORY_QUOTA_BYTES === 64 * 1024 * 1024)

  await clearAllDraftAttachments()
})

test('clearHostDraftAttachments and clearAllDraftAttachments abort and clean up inflightOutbox entries and await abort RPCs', async () => {
  await clearAllDraftAttachments()
  const hostA = 'host-a'
  const hostB = 'host-b'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostB}:bot:b`
  const events: string[] = []
  let resolveAbortA: (() => void) | undefined
  const abortFn = async (call: AttachmentCall, target: { uploadId?: string; id?: string }) => {
    await call('stage-upload-abort', target)
  }
  const callA: AttachmentCall = async (endpoint, payload) => {
    events.push(`start:A:${endpoint}:${JSON.stringify(payload)}`)
    await new Promise<void>(resolve => { resolveAbortA = resolve })
    events.push(`done:A:${endpoint}`)
    return {}
  }
  const callB: AttachmentCall = async (endpoint, payload) => {
    events.push(`done:B:${endpoint}:${JSON.stringify(payload)}`)
    return {}
  }

  const itemA = makeItem('out-a')
  enqueueDraftAttachments(chatA, [itemA], {
    call: callA,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-out-a', kind: 'file', size: 1024 }),
    abortFn,
  })
  const itemB = makeItem('out-b')
  enqueueDraftAttachments(chatB, [itemB], {
    call: callB,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-out-b', kind: 'file', size: 1024 }),
    abortFn,
  })
  await flush()

  // Move both into inflightOutbox via takeDraftAttachments.
  const takenA = takeDraftAttachments(chatA)
  const takenB = takeDraftAttachments(chatB)
  assert.equal(takenA[0].handle.stagedId, 'staged-out-a')
  assert.equal(takenB[0].handle.stagedId, 'staged-out-b')
  assert.equal(hostOutboxAttachmentCount(hostA), 1)
  assert.equal(hostOutboxAttachmentCount(hostB), 1)

  // Clear host A: must abort staged-out-a, clear stagedId/promise, wait for abort RPC,
  // and defer itemA.cleanup() so the failed outbox row in Chat.tsx remains retryable.
  let clearADone = false
  const clearAPromise = clearHostDraftAttachments(hostA, undefined, 2000).then(() => { clearADone = true })
  assert.equal(itemA.cleaned, false, 'host switch must keep local cached file intact for outbox retry')
  assert.equal(takenA[0].handle.stagedId, undefined)
  assert.equal(takenA[0].stagedId, undefined)
  assert.equal(takenA[0].handle.promise, undefined)
  assert.equal(takenA[0].promise, undefined)
  assert.equal(itemB.cleaned, false)
  assert.equal(hostOutboxAttachmentCount(hostA), 0)
  assert.equal(hostOutboxAttachmentCount(hostB), 1)
  assert.equal(events.some(e => e.includes('staged-out-a')), true)
  await flush()
  assert.equal(clearADone, false, 'clearHostDraftAttachments should wait for in-flight abort RPC')
  resolveAbortA?.()
  await clearAPromise
  assert.equal(clearADone, true)
  assert.equal(events.includes('done:A:stage-upload-abort'), true)

  // Passive clearAll (e.g. 401 token expiry, default clearOutbox: false): must abort host B's
  // inflightOutbox entry without deleting local cached files or firing clearOutbox listeners.
  let clearAllNotified = 0
  const unsubClearAll = onClearAllDraftAttachments(() => { clearAllNotified += 1 })
  try {
    await clearAllDraftAttachments()
  } finally {
    unsubClearAll()
  }
  assert.equal(clearAllNotified, 0, 'passive clearAllDraftAttachments must not discard outbox rows')
  assert.equal(itemB.cleaned, false, 'passive clearAllDraftAttachments must keep outbox local file for retry')
  assert.equal(hostOutboxAttachmentCount(hostB), 0)
  assert.equal(events.some(e => e.includes('staged-out-b')), true)

  // Explicit sign-out (clearOutbox: true): must abort, delete local cached files, and notify listeners.
  const itemC = makeItem('out-c')
  enqueueDraftAttachments(chatB, [itemC], {
    call: callB,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-out-c', kind: 'file', size: 1024 }),
    abortFn,
  })
  await flush()
  takeDraftAttachments(chatB)
  const unsubExplicit = onClearAllDraftAttachments(() => { clearAllNotified += 1 })
  try {
    await clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })
  } finally {
    unsubExplicit()
  }
  assert.equal(clearAllNotified, 1, 'explicit sign-out must notify clearAll listeners to clear outbox')
  assert.equal(itemC.cleaned, true, 'explicit sign-out must clean up outbox local cached files')
  assert.equal(hostOutboxAttachmentCount(hostB), 0)
  assert.equal(events.some(e => e.includes('staged-out-c')), true)
})

test('updating transport.canChunkUpload does not reclassify already-staged legacy memory attachments to disk', async () => {
  await clearAllDraftAttachments()
  const { uploads, aborted, baseOptions } = createHarness()
  const legacyOptions = { ...baseOptions, canChunkUpload: false }
  const chunkOptions = { ...baseOptions, canChunkUpload: true }
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const IMG_BYTES = LEGACY_SINGLE_MAX_BYTES // ~3.73 MiB base64 in host RAM; > 256 KiB chunk threshold

  // 1. Legacy host (canChunkUpload: false): stage 17 x 2.8 MB images in Chat A (~63.5 MB RAM).
  const legacyImages = Array.from({ length: 17 }, (_, i) => makeItem(`leg-img-${i}`, {
    kind: 'image',
    name: `leg-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  }))
  assert.equal(enqueueDraftAttachments(chatA, legacyImages, legacyOptions).error, null)
  await flush()
  // Complete first two uploads so they have stagedIds; rest remain queued/ready in memory pool.
  uploads[0].resolve({ id: 'staged-leg-0', kind: 'image', size: IMG_BYTES })
  uploads[1].resolve({ id: 'staged-leg-1', kind: 'image', size: IMG_BYTES })
  await flush()

  const expectedLegacyMemBytes = 17 * Math.ceil(IMG_BYTES / 3) * 4
  assert.equal(hostAttachmentBytes(hostA, 'memory'), expectedLegacyMemBytes)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  // 2. Host upgrades and reconnects with canChunkUpload: true.
  // Enqueue a 1 MiB chunked file in Chat A (overwrites chatA's transport.canChunkUpload to true).
  const chunkFile = makeItem('chunk-file-1', { kind: 'file', size: 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [chunkFile], chunkOptions).error, null)

  // Existing legacy images MUST keep their 'memory' pool snapshot; only the new file is in 'disk'.
  assert.equal(hostAttachmentBytes(hostA, 'memory'), expectedLegacyMemBytes)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 1024 * 1024)

  // 3. Chat B stages 10 x 256 KiB files (2.5 MiB in 'memory' 1-RTT pool).
  // Total memory (~63.5 + 2.5 = ~66 MiB) exceeds 64 MiB -> Chat A's legacy memory images must be
  // evicted cleanly while Chat A's 1 MiB disk file stays intact.
  const smallFilesB = Array.from({ length: 10 }, (_, i) => makeItem(`small-b-${i}`, {
    kind: 'file',
    size: 256 * 1024,
  }))
  const resB = enqueueDraftAttachments(chatB, smallFilesB, chunkOptions)
  assert.equal(resB.error, null)
  assert.equal(legacyImages.every(img => img.cleaned), true)
  assert.equal(aborted.some(a => a.id === 'staged-leg-0'), true)
  assert.equal(aborted.some(a => a.id === 'staged-leg-1'), true)
  assert.equal(draftAttachmentsOf(chatA).length, 1)
  assert.equal(draftAttachmentsOf(chatA)[0].item.id, 'chunk-file-1')
  assert.equal(chunkFile.cleaned, false)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 1024 * 1024)
  await flush()
  assert.equal(hostAttachmentBytes(hostA, 'memory'), 10 * 256 * 1024)

  // 4. Outbox tracking locks pool/bytes for already-staged attachments (with stagedId/promise),
  //    while updating unstaged (queued) attachments to the actual upload capability.
  //    First resolve the in-flight uploads from steps 2-3 so chatC gets the 2 pre-upload slots.
  while (uploads.length > 0) {
    const batch = uploads.splice(0, uploads.length)
    for (const u of batch) {
      u.resolve({ id: `staged-${u.item.id}`, kind: u.item.kind, size: u.item.size })
    }
    await flush()
  }
  const chatC = `${hostA}:bot:c`
  const stagedLegImg = makeItem('leg-out-staged', {
    kind: 'image',
    name: 'leg-out-staged.jpg',
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  })
  const queuedLegImg = makeItem('leg-out-queued', {
    kind: 'image',
    name: 'leg-out-queued.jpg',
    mediaType: 'image/jpeg',
    size: IMG_BYTES,
  })
  const filler1 = makeItem('leg-out-filler-1', { kind: 'file', size: 1024 })
  assert.equal(
    enqueueDraftAttachments(chatC, [stagedLegImg, filler1, queuedLegImg], legacyOptions).error,
    null,
  )
  await flush()
  // Both slots are now occupied by filler1 (files enqueued first) and stagedLegImg; queuedLegImg stays queued.
  const stagedUpload = uploads.find(u => u.item.id === 'leg-out-staged')
  assert.ok(stagedUpload, 'expected stagedLegImg upload to start')
  stagedUpload.resolve({ id: 'staged-leg-out', kind: 'image', size: IMG_BYTES })
  // Take BEFORE next microtask starts queuedLegImg so queuedLegImg has no stagedId/promise.
  const taken = takeDraftAttachments(chatC)
  const takenStaged = taken.find(a => a.item.id === 'leg-out-staged')!
  const takenQueued = taken.find(a => a.item.id === 'leg-out-queued')!
  assert.ok(takenStaged.handle.promise, 'stagedLegImg has committed in-flight promise')
  assert.equal(takenQueued.handle.stagedId, undefined)
  assert.equal(takenQueued.handle.promise, undefined)

  trackOutboxAttachments(chatC, taken, { call: baseOptions.call, canChunkUpload: true })
  // stagedLegImg (committed in legacy memory) stays in 'memory'; queuedLegImg (unstaged) updates to 'disk'.
  assert.equal(takenStaged.pool, 'memory')
  assert.equal(takenQueued.pool, 'disk')
  assert.equal(takenQueued.stagedBytes, IMG_BYTES)
  assert.equal(
    hostAttachmentBytes(hostA, 'memory'),
    10 * 256 * 1024 + Math.ceil(IMG_BYTES / 3) * 4 + 1024,
  )
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 1024 * 1024 + IMG_BYTES)

  // Resolve remaining in-flight filler1 upload before releasing outbox so activeUploads resets cleanly.
  const fillerUpload = uploads.find(u => u.item.id === 'leg-out-filler-1')
  fillerUpload?.resolve({ id: 'staged-filler-1', kind: 'file', size: 1024 })
  await flush()

  releaseOutboxAttachments(taken)
  await clearAllDraftAttachments()
})

test('queued uploads re-evaluate upgraded canChunkUpload and retryDraftAttachment enforces cross-pool quotas', async () => {
  await clearAllDraftAttachments()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const FILE_BYTES = 2 * 1024 * 1024 // 2 MiB (<= 2.8 MiB legacy limit, > 256 KiB chunk threshold)
  const seenCanChunk = new Map<string, boolean>()
  const uploads: Array<{
    item: PickedAttachment
    canChunkUpload: boolean
    resolve: (s: UploadedStage) => void
    reject: (e: Error) => void
  }> = []

  const baseTransport = {
    call: async () => ({}),
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 64 * 1024 * 1024,
    maxFileBytes: 128 * 1024 * 1024,
    uploadFn: (item: PickedAttachment, opts: UploadOptions) => new Promise<UploadedStage>((resolve, reject) => {
      seenCanChunk.set(item.id, opts.canChunkUpload)
      uploads.push({ item, canChunkUpload: opts.canChunkUpload, resolve, reject })
    }),
    abortFn: async () => {},
  }

  // 1. Enqueue 3 x 2 MiB files under canChunkUpload: false (memory pool).
  //    First 2 start uploading; 3rd stays queued in pendingQueue.
  const f1 = makeItem('q-1', { kind: 'file', size: FILE_BYTES })
  const f2 = makeItem('q-2', { kind: 'file', size: FILE_BYTES })
  const f3 = makeItem('q-3', { kind: 'file', size: FILE_BYTES })
  assert.equal(enqueueDraftAttachments(chatA, [f1, f2, f3], { ...baseTransport, canChunkUpload: false }).error, null)
  await flush()
  assert.equal(uploads.length, 2)
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.status, 'queued')

  // 2. Host upgrades to canChunkUpload: true and a new 1 MiB file is enqueued in chatA.
  const f4 = makeItem('q-4', { kind: 'file', size: 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [f4], { ...baseTransport, canChunkUpload: true }).error, null)

  // Complete f1 and f2 -> f3 starts uploading. Since f3 has not started yet and the host now
  // supports chunked uploads, f3 upgrades to canChunkUpload: true (disk pool) alongside f4.
  uploads[0].resolve({ id: 's-1', kind: 'file', size: FILE_BYTES })
  uploads[1].resolve({ id: 's-2', kind: 'file', size: FILE_BYTES })
  await flush()
  await flush()
  assert.equal(seenCanChunk.get('q-3'), true, 'queued item upgrades to latest canChunkUpload=true')
  assert.equal(seenCanChunk.get('q-4'), true, 'newly enqueued item uses canChunkUpload=true')
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.pool, 'disk')
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-4')?.pool, 'disk')

  // 3. Fail q-3: error drafts must NOT occupy host quota (pool/stagedBytes cleared).
  const u3 = uploads.find(u => u.item.id === 'q-3')!
  const u4 = uploads.find(u => u.item.id === 'q-4')!
  u4.resolve({ id: 's-4', kind: 'file', size: 1024 * 1024 })
  u3.reject(new Error('network blip'))
  await flush()
  const errEntry = draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')!
  assert.equal(errEntry.status, 'error')
  assert.equal(errEntry.promise, undefined)
  assert.equal(errEntry.handle.promise, undefined)
  assert.equal(errEntry.pool, undefined)
  assert.equal(errEntry.stagedBytes, undefined)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 1024 * 1024)

  // Fill disk pool in chatB (126 MiB -> 127 MiB total) so retrying q-3 (2 MiB -> 129 MiB > 128 MiB) evicts chatB.
  const diskB = makeItem('disk-b', { kind: 'file', size: 126 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatB, [diskB], { ...baseTransport, canChunkUpload: true }).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 127 * 1024 * 1024)

  const retryOk = retryDraftAttachment(chatA, 'q-3', { ...baseTransport, canChunkUpload: true })
  assert.equal(retryOk.ok, true)
  assert.equal(retryOk.error, null)
  assert.equal(diskB.cleaned, true, 'retry must evict inactive chatB in target disk pool')
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.pool, 'disk')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 3 * 1024 * 1024)

  await flush()
  const u3Retry = uploads[uploads.length - 1]
  assert.equal(u3Retry.item.id, 'q-3')
  assert.equal(u3Retry.canChunkUpload, true)

  // 4. Reject retry when non-evictable active+outbox bytes exceed target pool quota.
  u3Retry.reject(new Error('failed again'))
  await flush()
  // Fill active chatA disk pool with 126 MiB (already has q-4 1 MiB -> 127 MiB total).
  const diskFiller = makeItem('disk-fill', { kind: 'file', size: 126 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [diskFiller], { ...baseTransport, canChunkUpload: true }).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 127 * 1024 * 1024)

  // Retrying q-3 (2 MiB) needs 127 + 2 = 129 MiB > 128 MiB -> rejected cleanly with error.
  const retryRejected = retryDraftAttachment(chatA, 'q-3', { ...baseTransport, canChunkUpload: true })
  assert.equal(retryRejected.ok, false)
  assert.match(retryRejected.error ?? '', /staging limit/i)
  const rejectedRetry = draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')!
  assert.equal(rejectedRetry.status, 'error', 'retry exceeding non-evictable quota must stay in error')
  assert.equal(rejectedRetry.pool, undefined)

  await clearAllDraftAttachments()
})

test('error drafts do not consume host count or byte quota and do not evict healthy drafts', async () => {
  await clearAllDraftAttachments()
  const { uploads, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`

  const bigOptions = { ...baseOptions, maxFileBytes: 128 * 1024 * 1024 }
  // Stage a healthy 100 MiB file in chatA.
  const healthyA = makeItem('healthy-a', { kind: 'file', size: 100 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [healthyA], bigOptions).error, null)
  await flush()
  uploads[0].resolve({ id: 'staged-healthy-a', kind: 'file', size: 100 * 1024 * 1024 })
  await flush()

  // Stage 20 MiB file in chatB and fail it -> it must release its 20 MiB and file count slot.
  const failB = makeItem('fail-b', { kind: 'file', size: 20 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatB, [failB], bigOptions).error, null)
  await flush()
  uploads[1].reject(new Error('upload failed'))
  await flush()
  assert.equal(draftAttachmentsOf(chatB)[0]?.status, 'error')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 100 * 1024 * 1024)

  // Adding another 25 MiB file in chatB (100 + 25 = 125 <= 128 MiB) must NOT evict chatA's healthy draft.
  const okB = makeItem('ok-b', { kind: 'file', size: 25 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatB, [okB], bigOptions).error, null)
  assert.equal(draftAttachmentsOf(chatA).length, 1, 'healthy draft in chatA must not be evicted by error draft bytes')
  assert.equal(healthyA.cleaned, false)

  await clearAllDraftAttachments()
})

test('canChunkUpload=false rejects > 2.8 MiB files on enqueue and retry', async () => {
  await clearAllDraftAttachments()
  const { uploads, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const oversize = makeItem('too-big', { kind: 'file', size: LEGACY_SINGLE_MAX_BYTES + 1 })

  const res = enqueueDraftAttachments(chatA, [oversize], { ...baseOptions, canChunkUpload: false })
  assert.equal(res.accepted.length, 0)
  assert.match(String(res.error), /2\.8 MB/)
  assert.equal(oversize.cleaned, true)

  // Enqueue under canChunkUpload=true, fail it, then retry under canChunkUpload=false -> rejected.
  const bigChunked = makeItem('big-chunked', { kind: 'file', size: 5 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [bigChunked], { ...baseOptions, canChunkUpload: true }).error, null)
  await flush()
  uploads[0].reject(new Error('dropped'))
  await flush()

  const retryRes = retryDraftAttachment(chatA, 'big-chunked', { ...baseOptions, canChunkUpload: false })
  assert.equal(retryRes.ok, false)
  assert.match(String(retryRes.error), /2\.8 MB/)
  assert.equal(draftAttachmentsOf(chatA)[0]?.status, 'error')

  await clearAllDraftAttachments()
})

test('trackOutboxAttachments evicts oldest inactive drafts when newly tracking or migrating pools', async () => {
  await clearAllDraftAttachments()
  const { uploads, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`

  // Chat A holds 100 MiB disk draft.
  const draftA = makeItem('draft-a', { kind: 'file', size: 100 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [draftA], { ...baseOptions, maxFileBytes: 128 * 1024 * 1024 }).error, null)
  await flush()
  uploads[0].resolve({ id: 'staged-a', kind: 'file', size: 100 * 1024 * 1024 })
  await flush()

  // Chat B retries an outbox attachment (40 MiB disk) via trackOutboxAttachments: 100 + 40 > 128 MiB -> evicts chatA.
  const outboxAtt = {
    item: makeItem('outbox-b', { kind: 'file', size: 40 * 1024 * 1024 }),
    status: 'uploading' as const,
    progress: 0,
    handle: {},
  }
  trackOutboxAttachments(chatB, [outboxAtt], { call: baseOptions.call, canChunkUpload: true })
  assert.equal(draftAttachmentsOf(chatA).length, 0, 'trackOutboxAttachments must evict inactive draft exceeding disk quota')
  assert.equal(draftA.cleaned, true)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 140 * 1024 * 1024)
  await flush()
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 40 * 1024 * 1024)

  releaseOutboxAttachments([outboxAtt])
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  await clearAllDraftAttachments()
})

test('uploadAttachment aborts late-resolving stage-upload-start for both 1-RTT and chunked uploads', async () => {
  // 1. 1-RTT upload aborted while stage-upload-start is still in flight.
  const singleAborted: Array<Record<string, unknown>> = []
  let resolveSingleStart!: (val: unknown) => void
  const singleAbort = new AbortController()
  const singleBytes = new Uint8Array(Buffer.from('hello world 1234'))
  const singleItem: PickedAttachment = {
    id: 'late-1rtt',
    kind: 'file',
    name: 'small.txt',
    mediaType: 'text/plain',
    size: singleBytes.length,
    readSlice: async (offset, length) => singleBytes.subarray(offset, offset + length),
  }
  const singlePromise = uploadAttachment(singleItem, {
    call: async (endpoint, payload) => {
      if (endpoint === 'stage-upload-start') {
        return new Promise(resolve => { resolveSingleStart = resolve })
      }
      if (endpoint === 'stage-upload-abort') {
        singleAborted.push(payload as Record<string, unknown>)
        return {}
      }
      return {}
    },
    canChunkUpload: true,
    signal: singleAbort.signal,
  })
  await flush()
  singleAbort.abort()
  await assert.rejects(() => singlePromise, /aborted/i)
  resolveSingleStart({ id: 'orphan-1rtt-id', kind: 'file', size: singleBytes.length })
  await flush()
  assert.deepEqual(singleAborted, [{ id: 'orphan-1rtt-id' }])

  // 2. Chunked upload aborted while stage-upload-start is still in flight.
  const chunkAborted: Array<Record<string, unknown>> = []
  let resolveChunkStart!: (val: unknown) => void
  const chunkAbort = new AbortController()
  const chunkBytes = new Uint8Array(300 * 1024)
  const chunkItem: PickedAttachment = {
    id: 'late-chunked',
    kind: 'file',
    name: 'big.bin',
    mediaType: 'application/octet-stream',
    size: chunkBytes.length,
    readSlice: async (offset, length) => chunkBytes.subarray(offset, offset + length),
  }
  const chunkPromise = uploadAttachment(chunkItem, {
    call: async (endpoint, payload) => {
      if (endpoint === 'stage-upload-start') {
        return new Promise(resolve => { resolveChunkStart = resolve })
      }
      if (endpoint === 'stage-upload-abort') {
        chunkAborted.push(payload as Record<string, unknown>)
        return {}
      }
      return {}
    },
    canChunkUpload: true,
    signal: chunkAbort.signal,
  })
  await flush()
  chunkAbort.abort()
  await assert.rejects(() => chunkPromise, /aborted/i)
  resolveChunkStart({ uploadId: 'orphan-upload-id', chunkSize: 256 * 1024 })
  await flush()
  assert.deepEqual(chunkAborted, [{ uploadId: 'orphan-upload-id' }])
})

test('hostTeardownGeneration increments per-host on clearHostDraftAttachments and globally on clearAllDraftAttachments', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const genA0 = hostTeardownGeneration('host-a')
  const genB0 = hostTeardownGeneration('host-b')

  await clearHostDraftAttachments('host-a')
  assert.equal(hostTeardownGeneration('host-a'), genA0 + 1)
  assert.equal(hostTeardownGeneration('host-b'), genB0)

  await clearAllDraftAttachments()
  assert.equal(hostTeardownGeneration('host-a'), genA0 + 2)
  assert.equal(hostTeardownGeneration('host-b'), genB0 + 1)
})

test('trackOutboxAttachments rejects when non-evictable occupancy exceeds count or byte quota without evicting inactive drafts', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const { uploads, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatInactive = `${hostA}:bot:inactive`
  const chatActive = `${hostA}:bot:active`

  // Inactive chat has a 20 MiB draft that must NOT be evicted if admission fails.
  const inactiveItem = makeItem('inactive-1', { kind: 'file', size: 20 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatInactive, [inactiveItem], { ...baseOptions, maxFileBytes: 128 * 1024 * 1024 }).error, null)
  await flush()
  uploads[0].resolve({ id: 'staged-inactive', kind: 'file', size: 20 * 1024 * 1024 })
  await flush()

  // Active chat holds 100 MiB disk draft (non-evictable).
  const activeItem = makeItem('active-1', { kind: 'file', size: 100 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatActive, [activeItem], { ...baseOptions, maxFileBytes: 128 * 1024 * 1024 }).error, null)
  await flush()
  uploads[1].resolve({ id: 'staged-active', kind: 'file', size: 100 * 1024 * 1024 })
  await flush()

  // Retrying an outbox attachment of 40 MiB on chatActive: active (100) + incoming (40) > 128 MiB -> must reject.
  const outboxAtt = {
    item: makeItem('outbox-over', { kind: 'file', size: 40 * 1024 * 1024 }),
    status: 'uploading' as const,
    progress: 0,
    handle: {},
  }
  const rejected = trackOutboxAttachments(chatActive, [outboxAtt], { call: baseOptions.call, canChunkUpload: true })
  assert.equal(rejected.ok, false)
  assert.ok(rejected.error !== null)
  assert.equal(draftAttachmentsOf(chatInactive).length, 1, 'rejected trackOutboxAttachments must not evict inactive drafts')
  assert.equal(hostOutboxAttachmentCount(hostA), 0)

  // Legacy oversized uncommitted outbox attachment is also rejected.
  const legacyRes = trackOutboxAttachments(chatActive, [outboxAtt], { call: baseOptions.call, canChunkUpload: false })
  assert.equal(legacyRes.ok, false)
  assert.match(String(legacyRes.error), /2\.8 MB/)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('failed or offline stage-upload-abort is queued per host and flushed on reconnect', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`

  // Stage an attachment with a default transport call that rejects when offline.
  let online = true
  const sentAborts: Array<Record<string, unknown>> = []
  const call: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      if (!online) throw new Error('offline')
      sentAborts.push(payload as Record<string, unknown>)
      return {}
    }
    return {}
  }

  const item = makeItem('offline-abort', { kind: 'file', size: 1024 })
  const res = enqueueDraftAttachments(chatA, [item], {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-offline-1', kind: 'file', size: 1024 }),
  })
  assert.equal(res.error, null)
  await flush()

  // Go offline before clearing host: abort fails and must be queued for reconnect.
  online = false
  await clearHostDraftAttachments(hostA, call)
  assert.equal(sentAborts.length, 0)
  assert.equal(pendingHostAbortCount(hostA), 1)

  // Flush while still offline: stays queued.
  await flushPendingHostAborts(hostA, call)
  assert.equal(pendingHostAbortCount(hostA), 1)

  // Reconnect and flush: abort succeeds and queue empties.
  online = true
  await flushPendingHostAborts(hostA, call)
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.deepEqual(sentAborts, [{ uploadId: undefined, id: 'staged-offline-1' }])

  clearPendingHostAborts()
})

test('pruneExpiredOutbox releases entries past 30-min TTL and abortOutboxAttachments frees quota while keeping local files', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const { uploads, baseOptions } = createHarness()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`

  const item1 = makeItem('ttl-1', { kind: 'file', size: 2 * 1024 * 1024 })
  enqueueDraftAttachments(chatA, [item1], baseOptions)
  await flush()
  uploads[0].resolve({ id: 'staged-ttl-1', kind: 'file', size: 2 * 1024 * 1024 })
  await flush()

  const taken1 = takeDraftAttachments(chatA)
  assert.equal(hostOutboxAttachmentCount(hostA), 1)
  assert.equal(taken1[0]?.stagedId, 'staged-ttl-1')

  // Before 30 minutes, still tracked.
  pruneExpiredOutbox(Date.now() + HOST_STAGED_TTL_MS - 1000)
  assert.equal(hostOutboxAttachmentCount(hostA), 1)

  // Past 30 minutes, pruned and stale stagedId cleared.
  pruneExpiredOutbox(Date.now() + HOST_STAGED_TTL_MS + 1000)
  assert.equal(hostOutboxAttachmentCount(hostA), 0)
  assert.equal(taken1[0]?.stagedId, undefined)
  assert.equal(item1.cleaned, false)

  // abortOutboxAttachments with cleanupLocal=false releases quota, aborts host, and preserves local file.
  const item2 = makeItem('fail-2', { kind: 'file', size: 2 * 1024 * 1024 })
  enqueueDraftAttachments(chatA, [item2], baseOptions)
  await flush()
  uploads[1].resolve({ id: 'staged-fail-2', kind: 'file', size: 2 * 1024 * 1024 })
  await flush()
  const taken2 = takeDraftAttachments(chatA)
  assert.equal(hostOutboxAttachmentCount(hostA), 1)

  const abortedOnCall: Array<Record<string, unknown>> = []
  await abortOutboxAttachments(hostA, taken2, async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') abortedOnCall.push(payload as Record<string, unknown>)
    return {}
  }, false)
  assert.equal(hostOutboxAttachmentCount(hostA), 0)
  assert.equal(taken2[0]?.stagedId, undefined)
  assert.equal(item2.cleaned, false, 'non-discard send failure must keep local cached file for retry')
  assert.deepEqual(abortedOnCall, [{ uploadId: undefined, id: 'staged-fail-2' }])

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('Chat.tsx deliver guards teardown generation, outbox quota rejection, failure abort, bot/stale retry, and post-send cleanup', () => {
  const src = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  assert.match(src, /const startGen = hostTeardownGeneration\(hostId\)/)
  assert.match(src, /const isDeterministicRejection = errCode === 'bot\/refused' \|\| errCode === 'bot\/invalid' \|\| errCode === 'bot\/forbidden'/)
  assert.match(src, /if \(isDeterministicRejection \|\| inflightAbort\?\.signal\.aborted \|\| tornDown\(\) \|\| !isOutboxAttachmentTracked\(att\)\)/)
  assert.match(src, /let tracked = trackOutboxAttachments\([\s\S]*?if \(!tracked\.ok && hasPendingOrInflightHostAborts\(hostId\)\)[\s\S]*?await flushAndAwaitHostAborts\(hostId, call\)[\s\S]*?if \(!tracked\.ok\)/)
  assert.match(src, /abortStaged: \(target\) => abortOutboxStagedTarget\(hostId, att, target, call, canChunkUpload\)/)
  assert.match(src, /if \(tornDown\(\) \|\| !isOutboxAttachmentTracked\(att\)\) \{\s*if \(stagedId\) void abortOutboxStagedTarget\(hostId, att, \{ id: stagedId \}, call, canChunkUpload\)/)
  assert.match(src, /if \(abort\.signal\.aborted \|\| tornDown\(\) \|\| !isOutboxAttachmentTracked\(att\)\) \{\s*if \(stagedId\) void abortOutboxStagedTarget\(hostId, att, \{ id: stagedId \}, call, canChunkUpload\)/)
  assert.match(src, /markOutboxAttachmentStaged\(att, stagedId\)/)
  assert.match(src, /await readChat\(call, kind, id\)[\s\S]*?if \(!outboxOf\(key\)\.some\(o => o\.item\.localId === localId\)\)/)
  assert.match(src, /if \(isRetryAttempt\)[\s\S]*?void abortOutboxStagedTarget\(hostId, att, \{ id: stagedId \}, call, canChunkUpload\)[\s\S]*?releaseOutboxAttachments\(entry\.attachments\)/)
  assert.match(src, /if \(entry\.item\.local === 'sending'\) return/)
  assert.match(src, /const helloReady = hello != null/)
  assert.match(src, /if \(!helloReady && attachments\.some\(/)
  assert.match(src, /throw offline\(\)/)
  assert.match(src, /const teamReady = team !== null\s*const pageReady = page !== null\s*useEffect\(\(\) => \{\s*if \(!teamReady \|\| archived\) return\s*keepDrafts\(drafts, 'question:'/)
  assert.match(src, /code === 'bot\/stale'/)
  assert.match(src, /void abortOutboxAttachments\(hostId, entry\.attachments, call, false\)/)

  const pairSrc = readFileSync(new URL('../Pair.tsx', import.meta.url), 'utf8')
  assert.match(pairSrc, /await signOutCloudAuth\(\)[\s\S]*?await clearAllDraftAttachments\(undefined, undefined, \{ clearOutbox: true \}\)/)
  assert.match(pairSrc, /await signOutDshAuth\(dshServerRef\.current\)[\s\S]*?clearAllChatDrafts\(\)[\s\S]*?clearAllDraftText\(\)[\s\S]*?await clearAllDraftAttachments\(undefined, undefined, \{ clearOutbox: true \}\)/)
  assert.match(pairSrc, /clearAllDraftText\(\)/)
  assert.match(pairSrc, /if \(busyRef\.current\) return[\s\S]*?await signOutCloudAuth\(\)[\s\S]*?catch \(failure\)/)
  assert.match(pairSrc, /disabled=\{busy\}\s*onPress=\{\(\) => void handleSignOut\(\)\}/)
  assert.match(pairSrc, /disabled=\{busy\}\s*onPress=\{\(\) => void handleDshSignOut\(\)\}/)

  const accountSrc = readFileSync(new URL('../Account.tsx', import.meta.url), 'utf8')
  assert.match(accountSrc, /await signOutCloudAuth\(\)[\s\S]*?await clearAllDraftAttachments\(undefined, undefined, \{ clearOutbox: true \}\)/)
  assert.match(accountSrc, /await signOutDshAuth\(dshServer\)[\s\S]*?clearAllChatDrafts\(\)[\s\S]*?clearAllDraftText\(\)[\s\S]*?await clearAllDraftAttachments\(undefined, undefined, \{ clearOutbox: true \}\)/)
  assert.match(accountSrc, /clearAllDraftText\(\)/)
})

test('pruneExpiredOutbox does not expire uncommitted in-flight uploads, anchors TTL to commit time, and aborts host on expiry', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`

  let online = false
  const sentAborts: Array<Record<string, unknown>> = []
  const call: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      if (!online) throw new Error('offline')
      sentAborts.push(payload as Record<string, unknown>)
    }
    return {}
  }

  const { uploads, baseOptions } = createHarness()
  const opts = { ...baseOptions, call, abortFn: undefined }

  const item = makeItem('slow-50m', { kind: 'file', size: 50 * 1024 * 1024 })
  enqueueDraftAttachments(chatA, [item], opts)
  await flush()
  assert.equal(uploads.length, 1)

  // Send while pre-upload is still in flight (not yet committed on host).
  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 1)
  assert.equal(isOutboxAttachmentTracked(taken[0]!), true)

  // Even 31 minutes after takeDraftAttachments, an uncommitted in-flight upload must NOT be pruned.
  const t0 = Date.now()
  pruneExpiredOutbox(t0 + HOST_STAGED_TTL_MS + 60_000)
  assert.equal(hostOutboxAttachmentCount(hostA), 1)
  assert.equal(isOutboxAttachmentTracked(taken[0]!), true)

  // Upload commits at t0 + 29 minutes: TTL is anchored to commit time (t0 + 29m -> t0 + 59m).
  const commitAt = t0 + 29 * 60 * 1000
  markOutboxAttachmentStaged(taken[0]!, 'staged-slow-50m', commitAt)

  // At t0 + 31m (only 2m after commit), must still be tracked and occupy quota.
  pruneExpiredOutbox(t0 + 31 * 60 * 1000)
  assert.equal(hostOutboxAttachmentCount(hostA), 1)
  assert.equal(isOutboxAttachmentTracked(taken[0]!), true)

  // At commitAt + 30m + 1s, entry expires: removed from inflightOutbox, local file preserved,
  // and abort is queued for reconnect because the host link is currently offline.
  pruneExpiredOutbox(commitAt + HOST_STAGED_TTL_MS + 1_000)
  await flush()
  assert.equal(hostOutboxAttachmentCount(hostA), 0)
  assert.equal(isOutboxAttachmentTracked(taken[0]!), false)
  assert.equal(taken[0]!.stagedId, undefined)
  assert.equal(item.cleaned, false)
  assert.equal(pendingHostAbortCount(hostA), 1)

  // Reconnect flushes the expired outbox abort to the host.
  online = true
  await flushPendingHostAborts(hostA, call)
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.deepEqual(sentAborts, [{ uploadId: undefined, id: 'staged-slow-50m' }])

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('uploadAttachment routes late-resolving aborts through abortStaged into pendingHostAborts when offline', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'

  let online = false
  const sentAborts: Array<Record<string, unknown>> = []
  let resolveChunkStart!: (v: { uploadId: string; offset: number }) => void
  let resolveFastStart!: (v: { id: string; size: number }) => void

  const call: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-start') {
      const p = payload as { final?: boolean }
      if (p.final) return await new Promise(r => { resolveFastStart = r })
      return await new Promise(r => { resolveChunkStart = r })
    }
    if (endpoint === 'stage-upload-abort') {
      if (!online) throw new Error('link/offline')
      sentAborts.push(payload as Record<string, unknown>)
    }
    return {}
  }

  // 1. Chunked upload aborted before stage-upload-start returns while link is offline.
  const chunkAbort = new AbortController()
  const chunkItem = makeItem('late-chunk', {
    kind: 'file',
    size: 512 * 1024,
    readSlice: async (_o, len) => new Uint8Array(len),
  })
  const chunkPromise = uploadAttachment(chunkItem, {
    call,
    canChunkUpload: true,
    signal: chunkAbort.signal,
    abortStaged: (target) => abortHostStagedAttachment(hostA, target, call),
  })
  await flush()
  chunkAbort.abort()
  await assert.rejects(chunkPromise, /Upload aborted/)
  resolveChunkStart({ uploadId: 'late-up-offline', offset: 256 * 1024 })
  await flush()
  assert.equal(sentAborts.length, 0)
  assert.equal(pendingHostAbortCount(hostA), 1)

  // 2. 1-RTT fast upload aborted before stage-upload-start returns while link is offline.
  const fastAbort = new AbortController()
  const fastItem = makeItem('late-fast', {
    kind: 'image',
    size: 1024,
    readSlice: async (_o, len) => new Uint8Array(len),
  })
  const fastPromise = uploadAttachment(fastItem, {
    call,
    canChunkUpload: true,
    signal: fastAbort.signal,
    abortStaged: (target) => abortHostStagedAttachment(hostA, target, call),
  })
  await flush()
  fastAbort.abort()
  await assert.rejects(fastPromise, /Upload aborted/)
  resolveFastStart({ id: 'late-staged-offline', size: 1024 })
  await flush()
  assert.equal(pendingHostAbortCount(hostA), 2)

  // 3. Reconnect flushes both late aborts to the host.
  online = true
  await flushPendingHostAborts(hostA, call)
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.deepEqual(sentAborts, [
    { uploadId: 'late-up-offline', id: undefined },
    { uploadId: undefined, id: 'late-staged-offline' },
  ])

  clearPendingHostAborts()
})

test('pruneExpiredOutbox also expires staged draft entries past 30-min TTL while preserving local files', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const sentAborts: Array<Record<string, unknown>> = []
  const call: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') sentAborts.push(payload as Record<string, unknown>)
    return {}
  }

  const item = makeItem('draft-ttl-1', { kind: 'file', size: 10 * 1024 * 1024 })
  enqueueDraftAttachments(chatA, [item], {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-draft-ttl-1', kind: 'file', size: 10 * 1024 * 1024 }),
  })
  await flush()
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 10 * 1024 * 1024)
  const stagedAt = draftAttachmentsOf(chatA)[0]!.handle.stagedAt!
  assert.equal(typeof stagedAt, 'number')

  // Before 30 minutes, draft remains ready and counted.
  pruneExpiredOutbox(stagedAt + HOST_STAGED_TTL_MS - 1_000)
  assert.equal(draftAttachmentsOf(chatA)[0]!.status, 'ready')
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)

  // Past 30 minutes, draft transitions to error, releases local quota, aborts host, and keeps local file.
  pruneExpiredOutbox(stagedAt + HOST_STAGED_TTL_MS + 1_000)
  await flush()
  const expired = draftAttachmentsOf(chatA)[0]!
  assert.equal(expired.status, 'error')
  assert.equal(expired.stagedId, undefined)
  assert.equal(item.cleaned, false)
  assert.equal(hostAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)
  assert.deepEqual(sentAborts, [{ uploadId: undefined, id: 'staged-draft-ttl-1' }])

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('abortOutboxAttachments keeps local quota reserved until host confirms stage-upload-abort', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const { uploads, baseOptions } = createHarness()

  const size = 60 * 1024 * 1024
  const item = makeItem('abort-quota-1', { kind: 'file', size })
  enqueueDraftAttachments(chatA, [item], baseOptions)
  await flush()
  uploads[0]!.resolve({ id: 'staged-quota-1', kind: 'file', size })
  await flush()

  const taken = takeDraftAttachments(chatA)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size)

  // 1. While stage-upload-abort is still in flight, quota stays reserved.
  let resolveAbort!: () => void
  let rejectAbort!: (err: Error) => void
  const inflightAbortPromise = abortOutboxAttachments(hostA, taken, async (endpoint) => {
    if (endpoint === 'stage-upload-abort') {
      await new Promise<void>((resolve, reject) => {
        resolveAbort = resolve
        rejectAbort = reject
      })
    }
    return {}
  }, false)
  await flush()
  assert.equal(hostOutboxAttachmentCount(hostA), 0)
  assert.equal(isOutboxAttachmentTracked(taken[0]!), false)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1, 'slot stays reserved while abort RPC is in flight')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size, 'bytes stay reserved while abort RPC is in flight')

  // 2. If stage-upload-abort fails (offline), quota transfers to pendingHostAborts until reconnect confirms it.
  rejectAbort(new Error('offline'))
  await inflightAbortPromise
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1, 'slot stays reserved while abort is queued offline')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size, 'bytes stay reserved while abort is queued offline')

  // 3. Reconnect confirms stage-upload-abort and releases quota.
  const flushedAborts: Array<Record<string, unknown>> = []
  await flushPendingHostAborts(hostA, async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') flushedAborts.push(payload as Record<string, unknown>)
    return {}
  })
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)
  assert.deepEqual(flushedAborts, [{ uploadId: undefined, id: 'staged-quota-1' }])
  void resolveAbort

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('abortOutboxStagedTarget reserves quota, anchors quota TTL to original stagedAt, and deduplicates pending aborts', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const { uploads, baseOptions } = createHarness()

  const size = 20 * 1024 * 1024
  const item = makeItem('comp-abort-1', { kind: 'file', size })
  enqueueDraftAttachments(chatA, [item], baseOptions)
  await flush()
  uploads[0]!.resolve({ id: 'staged-comp-1', kind: 'file', size })
  await flush()

  const taken = takeDraftAttachments(chatA)
  const att = taken[0]!
  // Simulate an offline failure during compensation abort after releaseOutboxAttachments.
  releaseOutboxAttachments(taken)
  const offlineCall: AttachmentCall = async () => { throw new Error('link/offline') }
  await abortOutboxStagedTarget(hostA, att, { id: 'staged-comp-1' }, offlineCall, true)
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size)

  // Calling again with overlapping id + uploadId merges instead of double-counting.
  await abortOutboxStagedTarget(hostA, att, { uploadId: 'up-comp-1', id: 'staged-comp-1' }, offlineCall, true)
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size)

  // Anchoring quota TTL to original stagedAt: if an attachment was staged >30m ago,
  // its failed abort stays in pendingHostAborts for best-effort retry but does NOT pin quota.
  clearPendingHostAborts()
  att.handle.stagedAt = Date.now() - HOST_STAGED_TTL_MS - 1_000
  await abortOutboxStagedTarget(hostA, att, { id: 'staged-expired-1' }, offlineCall, true)
  assert.equal(pendingHostAbortCount(hostA), 1, 'best-effort retry target is still queued')
  assert.equal(hostAttachmentCount(hostA, 'file'), 0, 'expired staged item must not pin slot quota')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0, 'expired staged item must not pin byte quota')

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('removeDraftAttachment and cross-chat eviction preserve quota when offline abort fails, and clearAllDraftAttachments scopes callHostId', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-a'
  const hostB = 'host-b'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostB}:bot:b`

  const hostAAborts: Array<Record<string, unknown>> = []
  const hostBAborts: Array<Record<string, unknown>> = []
  let hostAOnline = true
  const callA: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      if (!hostAOnline) throw new Error('offline')
      hostAAborts.push(payload as Record<string, unknown>)
    }
    return {}
  }
  const callB: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      hostBAborts.push(payload as Record<string, unknown>)
    }
    return {}
  }

  const size = 12 * 1024 * 1024
  enqueueDraftAttachments(chatA, [makeItem('rem-off', { kind: 'file', size })], {
    call: callA,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-rem-off', kind: 'file', size }),
  })
  await flush()

  // Manual removal while offline keeps quota reserved in pendingHostAborts until reconnect.
  hostAOnline = false
  removeDraftAttachment(chatA, 'rem-off', callA)
  await flush()
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), size)

  hostAOnline = true
  await flushPendingHostAborts(hostA, callA)
  assert.equal(hostAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)
  assert.deepEqual(hostAAborts, [{ uploadId: undefined, id: 'staged-rem-off' }])

  // Multi-host clearAllDraftAttachments with callHostId only routes override call to matching host.
  hostAAborts.length = 0
  hostBAborts.length = 0
  enqueueDraftAttachments(chatA, [makeItem('multi-a', { kind: 'file', size: 1024 })], {
    call: callA,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-multi-a', kind: 'file', size: 1024 }),
  })
  enqueueDraftAttachments(chatB, [makeItem('multi-b', { kind: 'file', size: 1024 })], {
    call: callB,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: async () => ({ id: 'staged-multi-b', kind: 'file', size: 1024 }),
  })
  await flush()

  const overrideHostBAborts: Array<Record<string, unknown>> = []
  const overrideCallB: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') overrideHostBAborts.push(payload as Record<string, unknown>)
    return {}
  }
  await clearAllDraftAttachments(overrideCallB, undefined, { clearOutbox: true, callHostId: hostB })
  assert.deepEqual(overrideHostBAborts, [{ uploadId: undefined, id: 'staged-multi-b' }])
  assert.deepEqual(hostAAborts, [{ uploadId: undefined, id: 'staged-multi-a' }])
  assert.deepEqual(hostBAborts, [])

  clearPendingHostAborts()
})

test('evictChatKind and evictChatPool reserve quota until abort confirms without over-evicting another inactive chat', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-evict-res'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const chatC = `${hostA}:bot:c`

  const pendingAborts: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
  const call: AttachmentCall = (endpoint) => {
    if (endpoint === 'stage-upload-abort') {
      return new Promise((resolve, reject) => {
        pendingAborts.push({ resolve: () => resolve({}), reject })
      })
    }
    return Promise.resolve({})
  }
  const baseOptions = {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 128 * 1024 * 1024,
    uploadFn: async (item: PickedAttachment) => ({ id: `staged-${item.id}`, kind: item.kind, size: item.size }),
  }

  // Chat A has 6 staged files, Chat B has 8 staged files (total 14 <= 20).
  enqueueDraftAttachments(chatA, Array.from({ length: 6 }, (_, i) => makeItem(`ea-${i}`, { size: 1024 })), baseOptions)
  enqueueDraftAttachments(chatB, Array.from({ length: 8 }, (_, i) => makeItem(`eb-${i}`, { size: 1024 })), baseOptions)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(hostAttachmentCount(hostA, 'file'), 14)

  // Chat C enqueues 10 files (14 + 10 = 24 > 20): evicting Chat A (6 files) suffices (8 + 10 = 18 <= 20).
  // Chat B must NOT be over-evicted even though Chat A's 6 aborts stay reserved in inflightHostAborts!
  const res = enqueueDraftAttachments(chatC, Array.from({ length: 10 }, (_, i) => makeItem(`ec-${i}`, { size: 1024 })), baseOptions)
  assert.equal(res.error, null)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(draftAttachmentsOf(chatB).length, 8, 'Chat B must not be over-evicted while Chat A aborts are in flight')
  assert.equal(draftAttachmentsOf(chatC).length, 10)
  assert.equal(pendingAborts.length, 6)
  // Quota stays reserved while abort RPCs are in flight: 8 (chatB) + 10 (chatC) + 6 (inflightHostAborts) = 24.
  assert.equal(hostAttachmentCount(hostA, 'file'), 24)

  // Rejecting Chat A's aborts moves them into pendingHostAborts (still reserved until reconnect).
  for (const p of pendingAborts.splice(0)) p.reject(new Error('offline'))
  await flush()
  assert.equal(pendingHostAbortCount(hostA), 6)
  assert.equal(hostAttachmentCount(hostA, 'file'), 24)

  // Reconnect flushes pendingHostAborts and releases quota back to 18.
  await flushPendingHostAborts(hostA, async () => ({}))
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentCount(hostA, 'file'), 18)

  await clearAllDraftAttachments(async () => ({}))
  clearPendingHostAborts()
})

test('in-flight chunked upload abort merges uploadId and late stagedId without double-counting quota', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-merge-abort'
  const chatA = `${hostA}:bot:a`
  const fileBytes = 40 * 1024 * 1024

  const abortResolvers: Array<{ target: { uploadId?: string; id?: string }; resolve: () => void; reject: (err: Error) => void }> = []
  let resolveUpload!: (staged: UploadedStage) => void
  let capturedAbortStaged: ((target: { uploadId?: string; id?: string }) => Promise<void> | void) | undefined

  const call: AttachmentCall = async (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      return await new Promise<unknown>((resolve, reject) => {
        abortResolvers.push({
          target: payload as { uploadId?: string; id?: string },
          resolve: () => resolve({}),
          reject,
        })
      })
    }
    return {}
  }

  const item = makeItem('big-chunked', { kind: 'file', size: fileBytes })
  enqueueDraftAttachments(chatA, [item], {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
    uploadFn: (_picked, options) => {
      capturedAbortStaged = options.abortStaged
      options.onUploadId?.('u-merge-1')
      return new Promise<UploadedStage>((resolve) => { resolveUpload = resolve })
    },
  })
  await flush()

  // 1. Remove while upload is in flight: fires abort #1 with { uploadId: 'u-merge-1' } and reserves 1 slot + 40 MiB.
  removeDraftAttachment(chatA, item.id, call)
  assert.equal(abortResolvers.length, 1)
  assert.deepEqual(abortResolvers[0].target, { uploadId: 'u-merge-1', id: undefined })
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileBytes)

  // 2. Late chunked commit arrives while abort #1 is still in flight: fires abort #2 with { uploadId: 'u-merge-1', id: 's-merge-1' }.
  void capturedAbortStaged?.({ uploadId: 'u-merge-1', id: 's-merge-1' })
  assert.equal(abortResolvers.length, 2)
  assert.deepEqual(abortResolvers[1].target, { uploadId: 'u-merge-1', id: 's-merge-1' })
  assert.equal(hostAttachmentCount(hostA, 'file'), 1, 'inflight abort reservations with matching uploadId must merge')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileBytes, 'inflight abort byte quota must not double-count')

  // 3. Even if upload promise also resolves late while aborted, passing { uploadId, id } still stays at 1.
  resolveUpload({ id: 's-merge-1', kind: 'file', size: fileBytes })
  await flush()
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileBytes)

  // 4. First abort fails offline -> moves to pendingHostAborts; quota must STILL stay at 1 (deduped across pending + inflight).
  abortResolvers[0].reject(new Error('offline'))
  await flush()
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1, 'pending + inflight for same uploadId must not double-count')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileBytes)

  // 5. Remaining aborts also fail offline -> merge into the single pendingHostAborts entry with both uploadId and id.
  for (let i = 1; i < abortResolvers.length; i += 1) abortResolvers[i].reject(new Error('offline'))
  await flush()
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileBytes)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('count eviction shares newly reserved abort bytes with byte eviction without over-evicting another chat', async () => {
  const hostA = 'host-evict-share'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const chatC = `${hostA}:bot:c`
  const sixMiB = 6 * 1024 * 1024
  const abortResolvers: Array<() => void> = []
  let holdAborts = true

  const makeTransport = () => ({
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item: PickedAttachment) => ({ id: `staged-${item.id}`, kind: item.kind, size: item.size }),
    abortFn: async () => (holdAborts ? new Promise<void>(resolve => { abortResolvers.push(resolve) }) : undefined),
  })

  const itemsA = Array.from({ length: 10 }, (_, i) => makeItem(`a-${i}`, { kind: 'file', size: sixMiB }))
  const itemsB = Array.from({ length: 10 }, (_, i) => makeItem(`b-${i}`, { kind: 'file', size: sixMiB }))
  const itemsC = Array.from({ length: 10 }, (_, i) => makeItem(`c-${i}`, { kind: 'file', size: sixMiB }))

  assert.equal(enqueueDraftAttachments(chatA, itemsA, makeTransport()).error, null)
  assert.equal(enqueueDraftAttachments(chatB, itemsB, makeTransport()).error, null)
  for (let i = 0; i < 15; i += 1) await flush()
  assert.equal(draftAttachmentsOf(chatA).every(a => a.status === 'ready'), true)
  assert.equal(draftAttachmentsOf(chatB).every(a => a.status === 'ready'), true)
  assert.equal(hostAttachmentCount(hostA, 'file'), 20)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 120 * 1024 * 1024)

  // Chat C enqueues 10 x 6 MiB files (60 MiB):
  // Count eviction evicts Chat A (10 files, 60 MiB) with in-flight abort reservations.
  // Byte eviction must account for A's 60 MiB pending abort reservation so Chat B (60 MiB)
  // + Chat C (60 MiB) = 120 MiB <= 128 MiB does NOT unnecessarily evict Chat B.
  const res = enqueueDraftAttachments(chatC, itemsC, makeTransport())
  assert.equal(res.error, null)
  assert.equal(res.accepted.length, 10)
  assert.equal(draftAttachmentsOf(chatA).length, 0, 'oldest inactive chat A should be evicted')
  assert.equal(draftAttachmentsOf(chatB).length, 10, 'chat B must not be over-evicted while chat A aborts are in flight')
  assert.equal(itemsB.every(item => !item.cleaned), true, 'chat B local files must stay intact')
  assert.equal(abortResolvers.length, 10, 'only chat A aborts should have fired')

  holdAborts = false
  for (const resolve of abortResolvers) resolve()
  await flush()
  assert.equal(hostAttachmentCount(hostA, 'file'), 20)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 120 * 1024 * 1024)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('trackOutboxAttachments shares count-eviction reserved bytes with byte eviction', async () => {
  const hostA = 'host-outbox-evict-share'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const chatC = `${hostA}:bot:c`
  const sixMiB = 6 * 1024 * 1024
  const abortResolvers: Array<() => void> = []
  let holdAborts = true

  const makeTransport = () => ({
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item: PickedAttachment) => ({ id: `staged-${item.id}`, kind: item.kind, size: item.size }),
    abortFn: async () => (holdAborts ? new Promise<void>(resolve => { abortResolvers.push(resolve) }) : undefined),
  })

  const itemsA = Array.from({ length: 10 }, (_, i) => makeItem(`oa-${i}`, { kind: 'file', size: sixMiB }))
  const itemsB = Array.from({ length: 10 }, (_, i) => makeItem(`ob-${i}`, { kind: 'file', size: sixMiB }))
  assert.equal(enqueueDraftAttachments(chatA, itemsA, makeTransport()).error, null)
  assert.equal(enqueueDraftAttachments(chatB, itemsB, makeTransport()).error, null)
  for (let i = 0; i < 15; i += 1) await flush()

  const retryOutbox = Array.from({ length: 10 }, (_, i) => ({
    item: makeItem(`oc-${i}`, { kind: 'file', size: sixMiB }),
    status: 'queued' as const,
    progress: 0,
    handle: {},
  }))
  const tracked = trackOutboxAttachments(chatC, retryOutbox, { call: async () => ({}), canChunkUpload: true })
  assert.equal(tracked.ok, true)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(draftAttachmentsOf(chatB).length, 10, 'chat B must not be over-evicted during outbox re-track')
  assert.equal(itemsB.every(item => !item.cleaned), true)

  holdAborts = false
  for (const resolve of abortResolvers) resolve()
  await flush()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('confirmed stage-upload-abort prevents subsequent failed duplicate aborts from creating phantom quota reservations', async () => {
  const hostA = 'host-confirmed-abort'
  const chatA = `${hostA}:bot:a`
  const fortyMiB = 40 * 1024 * 1024
  const item = makeItem('confirmed-file', { kind: 'file', size: fortyMiB })

  const liveAborts: Array<{ uploadId?: string; id?: string }> = []
  const liveCall = async (endpoint: string, payload?: unknown) => {
    if (endpoint === 'stage-upload-abort') {
      liveAborts.push(payload as { uploadId?: string; id?: string })
      return { ok: true, aborted: true }
    }
    return {}
  }

  let closedCalls = 0
  const closedCall = async () => {
    closedCalls += 1
    throw new Error('TRANSPORT_CLOSED')
  }

  enqueueDraftAttachments(chatA, [item], {
    call: liveCall,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async () => ({ id: 's-confirmed-1', kind: 'file', size: fortyMiB }),
  })
  await flush()
  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 1)
  assert.equal(taken[0].handle.stagedId, 's-confirmed-1')

  // 1. Host switch onBeforeClose confirms stage-upload-abort via liveCall.
  await clearHostDraftAttachments(hostA, liveCall)
  assert.equal(liveAborts.length, 1)
  assert.equal(liveAborts[0].id, 's-confirmed-1')
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  // 2. Late deliver() compensation abort using the now-closed old call must not create a phantom reservation.
  await abortOutboxStagedTarget(hostA, taken[0], { id: 's-confirmed-1' }, closedCall, true)
  assert.equal(closedCalls, 0, 'already-confirmed staged id should skip duplicate abort RPC')
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentCount(hostA, 'file'), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  // 3. Concurrent race: duplicate abort starts before live abort confirms, then fails after live abort confirms.
  let resolveLive!: () => void
  let rejectStale!: (err: Error) => void
  const racingLiveCall = () => new Promise<void>(resolve => { resolveLive = resolve })
  const racingStaleCall = () => new Promise<void>((_resolve, reject) => { rejectStale = reject })
  const pLive = abortOutboxStagedTarget(hostA, taken[0], { id: 's-race-confirmed' }, racingLiveCall, true)
  const pStale = abortOutboxStagedTarget(hostA, taken[0], { id: 's-race-confirmed' }, racingStaleCall, true)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fortyMiB)

  resolveLive()
  await pLive
  rejectStale(new Error('TRANSPORT_CLOSED'))
  await pStale
  assert.equal(pendingHostAbortCount(hostA), 0, 'stale rejection after live confirmation must not enqueue pending abort')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  // 4. Safety check: confirming { uploadId } alone must NOT suppress aborting a subsequently committed { uploadId, id }.
  await abortHostStagedAttachment(hostA, { uploadId: 'u-only-1' }, liveCall)
  await abortOutboxStagedTarget(hostA, taken[0], { uploadId: 'u-only-1', id: 's-committed-after-upload-abort' }, closedCall, true)
  assert.equal(closedCalls, 1, 'committed staged id must still be aborted even if uploadId-only abort succeeded earlier')
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fortyMiB)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('uploadId-only abort confirmation must not drop a queued { uploadId, id } pending abort', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-asym-pending'
  const fileSize = 512 * 1024
  const item = makeItem('f-asym', { kind: 'file', size: fileSize })

  let resolveUploadOnly!: () => void
  const slowUploadOnlyCall = () => new Promise<void>(resolve => { resolveUploadOnly = resolve })
  const failingCall = async () => { throw new Error('TRANSPORT_CLOSED') }

  // 1. Start an uploadId-only abort while final chunk is in flight.
  const uploadOnlyPromise = abortHostStagedAttachment(hostA, { uploadId: 'u-asym-1' }, slowUploadOnlyCall)

  // 2. Final chunk reply arrives with committed stagedId; its abort fails and queues { uploadId, id }.
  await abortOutboxStagedTarget(hostA, { item, status: 'ready', progress: 1, handle: {} }, { uploadId: 'u-asym-1', id: 's-asym-1' }, failingCall, true)
  assert.equal(pendingHostAbortCount(hostA), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileSize)

  // 3. The earlier uploadId-only abort resolves (e.g. host returned aborted: false after finalizeUpload).
  resolveUploadOnly()
  await uploadOnlyPromise
  assert.equal(pendingHostAbortCount(hostA), 1, 'resolving { uploadId } must not drop queued { uploadId, id }')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), fileSize)

  // 4. A duplicate uploadId-only abort hitting isAbortConfirmed must also not drop queued { uploadId, id }.
  await abortHostStagedAttachment(hostA, { uploadId: 'u-asym-1' }, async () => ({}))
  assert.equal(pendingHostAbortCount(hostA), 1, 'isAbortConfirmed({ uploadId }) must not drop queued { uploadId, id }')

  // 5. Reconnect flush must still abort the committed stagedId and release quota.
  const flushed: Array<{ uploadId?: string; id?: string }> = []
  await flushPendingHostAborts(hostA, async (ep, payload) => {
    if (ep === 'stage-upload-abort') flushed.push(payload as { uploadId?: string; id?: string })
    return {}
  })
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].id, 's-asym-1')
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 0)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('clearAllDraftAttachments offline fallback synchronously queues pending aborts for concurrent onBeforeClose flush', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-signout-race'
  const chatDraft = `${hostA}:bot:draft`
  const chatOutbox = `${hostA}:bot:outbox`
  const itemDraft = makeItem('f-so-draft', { kind: 'file', size: 1024 })
  const itemOutbox = makeItem('f-so-outbox', { kind: 'file', size: 2048 })

  let rejectOfflineDraft!: (err: Error) => void
  let rejectOfflineOutbox!: (err: Error) => void
  const detachedCall = (ep: string, payload?: unknown) => {
    if (ep === 'stage-upload-abort') {
      const target = payload as { id?: string }
      return new Promise((_, reject) => {
        if (target.id === 's-so-draft') rejectOfflineDraft = reject
        else rejectOfflineOutbox = reject
      })
    }
    return Promise.resolve({})
  }

  enqueueDraftAttachments(chatDraft, [itemDraft], {
    call: detachedCall,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async () => ({ id: 's-so-draft', kind: 'file', size: 1024 }),
  })
  enqueueDraftAttachments(chatOutbox, [itemOutbox], {
    call: detachedCall,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async () => ({ id: 's-so-outbox', kind: 'file', size: 2048 }),
  })
  await flush()
  const taken = takeDraftAttachments(chatOutbox)
  assert.equal(taken.length, 1)

  // Explicit sign-out calls clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })
  // before onBeforeClose('cloud-auth') resolves loadCloudSession().
  const clearPromise = clearAllDraftAttachments(undefined, undefined, { clearOutbox: true })

  // Synchronously (before detachedCall rejects), pendingHostAborts must already contain both staged IDs.
  assert.equal(pendingHostAbortCount(hostA), 2, 'offline fallback must enqueue pending aborts synchronously')

  // Concurrent onBeforeClose('cloud-auth') flushes via live rawCall BEFORE detachedCall rejects.
  const flushedIds: string[] = []
  await flushPendingHostAborts(hostA, async (ep, payload) => {
    if (ep === 'stage-upload-abort') flushedIds.push((payload as { id: string }).id)
    return {}
  })
  assert.deepEqual(flushedIds.sort(), ['s-so-draft', 's-so-outbox'])
  assert.equal(pendingHostAbortCount(hostA), 0)

  // Now the detached fallback calls reject with offline(); they must not re-enqueue already-confirmed aborts.
  rejectOfflineDraft(new Error('offline'))
  rejectOfflineOutbox(new Error('offline'))
  await clearPromise
  assert.equal(pendingHostAbortCount(hostA), 0, 'late offline rejections must not re-enqueue confirmed aborts')

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('live-link pendingHostAborts retries with bounded exponential backoff and frees host quota', async (t) => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-live-backoff'
  const chatA = `${hostA}:bot:a`

  let phase: 'fail-initial' | 'fail-first-retry' | 'succeed' = 'fail-initial'
  let abortCalls = 0
  const liveCall: AttachmentCall = async (endpoint) => {
    if (endpoint === 'stage-upload-abort') {
      abortCalls += 1
      if (phase !== 'succeed') throw new Error('transient rpc timeout')
    }
    return {}
  }

  const items = Array.from({ length: 11 }, (_, i) => makeItem(`img-${i}`, { kind: 'image', size: 1024 }))
  enqueueDraftAttachments(chatA, items, {
    call: liveCall,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item) => ({ id: `staged-${item.id}`, kind: 'image', size: item.size }),
  })
  await flush()
  const taken = takeDraftAttachments(chatA)
  assert.equal(taken.length, 11)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  setHostAbortCall(hostA, liveCall)

  // Initial abort fails transiently while link stays connected -> 11 pending aborts reserve quota.
  await abortOutboxAttachments(hostA, taken, liveCall, false)
  assert.equal(pendingHostAbortCount(hostA), 11)
  assert.equal(hostAttachmentCount(hostA, 'image'), 11)
  const initialCalls = abortCalls

  // First retry fires at PENDING_ABORT_RETRY_BASE_MS (1s) and still fails.
  phase = 'fail-first-retry'
  t.mock.timers.tick(PENDING_ABORT_RETRY_BASE_MS)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(abortCalls, initialCalls + 11, 'first retry should fire after base backoff')
  assert.equal(pendingHostAbortCount(hostA), 11)

  // Second retry uses doubled backoff (2s): ticking 1s must not fire yet.
  phase = 'succeed'
  const afterFirstRetry = abortCalls
  t.mock.timers.tick(PENDING_ABORT_RETRY_BASE_MS)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(abortCalls, afterFirstRetry, 'second retry must respect doubled backoff')

  // Ticking the remaining 1s fires the second retry, clearing all 11 pending aborts and freeing quota.
  t.mock.timers.tick(PENDING_ABORT_RETRY_BASE_MS)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(abortCalls, afterFirstRetry + 11)
  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hostAttachmentCount(hostA, 'image'), 0)

  // Retrying the 11-photo outbox entry now succeeds cleanly.
  const tracked = trackOutboxAttachments(chatA, taken, { call: liveCall, canChunkUpload: true })
  assert.equal(tracked.ok, true)

  setHostAbortCall(hostA, undefined)
  t.mock.timers.reset()
  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('quota rejection in enqueueDraftAttachments, retryDraftAttachment, and trackOutboxAttachments triggers immediate pending abort flush', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-quota-flush'
  const chatA = `${hostA}:bot:a`

  let shouldFailAbort = true
  let flushedCount = 0
  const call: AttachmentCall = async (endpoint) => {
    if (endpoint === 'stage-upload-abort') {
      if (shouldFailAbort) throw new Error('transient failure')
      flushedCount += 1
    }
    return {}
  }

  // Queue 11 pending image aborts via failed abortOutboxAttachments.
  const firstBatch = Array.from({ length: 11 }, (_, i) => makeItem(`p-${i}`, { kind: 'image', size: 1024 }))
  enqueueDraftAttachments(chatA, firstBatch, {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item) => ({ id: `s-${item.id}`, kind: 'image', size: item.size }),
  })
  await flush()
  const taken = takeDraftAttachments(chatA)
  await abortOutboxAttachments(hostA, taken, call, false)
  assert.equal(pendingHostAbortCount(hostA), 11)

  // Link is healthy again; rejecting enqueueDraftAttachments on quota must immediately flush pendingHostAborts.
  shouldFailAbort = false
  const secondBatch = Array.from({ length: 10 }, (_, i) => makeItem(`p2-${i}`, { kind: 'image', size: 1024 }))
  const res = enqueueDraftAttachments(chatA, secondBatch, {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
  })
  assert.equal(res.accepted.length, 0)
  assert.match(res.error ?? '', /Too many photos/)
  await flush()
  assert.equal(flushedCount, 11, 'quota rejection must immediately flush pendingHostAborts')
  assert.equal(pendingHostAbortCount(hostA), 0)

  // Now enqueuing 10 photos succeeds.
  const thirdBatch = Array.from({ length: 10 }, (_, i) => makeItem(`p3-${i}`, { kind: 'image', size: 1024 }))
  const res2 = enqueueDraftAttachments(chatA, thirdBatch, {
    call,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item) => ({ id: `s-${item.id}`, kind: 'image', size: item.size }),
  })
  assert.equal(res2.accepted.length, 10)
  assert.equal(res2.error, null)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('flushAndAwaitHostAborts waits for slow unawaited abortOutboxAttachments and retries a transient failure before manual Retry re-checks quota', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-slow-retry'
  const chatA = `${hostA}:bot:a`

  const resolvers: Array<() => void> = []
  let failedOnce = false
  const slowCall: AttachmentCall = (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      const id = (payload as { id?: string }).id
      if (id === 's-slow-0' && !failedOnce) {
        failedOnce = true
        return Promise.reject(new Error('transient abort error'))
      }
      return new Promise(resolve => {
        resolvers.push(() => resolve({}))
      })
    }
    return Promise.resolve({})
  }

  const items = Array.from({ length: 11 }, (_, i) => makeItem(`slow-${i}`, { kind: 'image', size: 1024 }))
  enqueueDraftAttachments(chatA, items, {
    call: slowCall,
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 25 * 1024 * 1024,
    maxFileBytes: 50 * 1024 * 1024,
    uploadFn: async (item) => ({ id: `s-${item.id}`, kind: 'image', size: item.size }),
  })
  await flush()
  const taken = takeDraftAttachments(chatA)

  // Simulate Chat.tsx catch block: fire unawaited abortOutboxAttachments over a slow relay.
  void abortOutboxAttachments(hostA, taken, slowCall, false)

  // Immediate manual Retry hits inflightHostAborts / pendingHostAborts on the first check.
  const firstCheck = trackOutboxAttachments(chatA, taken, { call: slowCall, canChunkUpload: true })
  assert.equal(firstCheck.ok, false)
  assert.equal(hasPendingOrInflightHostAborts(hostA), true)

  // Chat.tsx calls flushAndAwaitHostAborts(hostA, slowCall); resolve slow RPCs while it awaits.
  const waitPromise = flushAndAwaitHostAborts(hostA, slowCall)
  await flush()
  while (resolvers.length > 0) {
    const next = resolvers.shift()!
    next()
    await flush()
  }
  await waitPromise

  assert.equal(pendingHostAbortCount(hostA), 0)
  assert.equal(hasPendingOrInflightHostAborts(hostA), false)

  // Re-checking quota after flushAndAwaitHostAborts succeeds cleanly.
  const retryCheck = trackOutboxAttachments(chatA, taken, { call: slowCall, canChunkUpload: true })
  assert.equal(retryCheck.ok, true)
  assert.equal(retryCheck.error, null)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('pendingHostAborts protects active quota-bearing entries from eviction by quota-less aborts and preserves quota.expiresAt', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()
  const hostA = 'host-pending-priority'
  const offlineCall: AttachmentCall = async () => { throw new Error('link/offline') }
  const now = Date.now()

  // Queue a real quota-bearing abort with a short remaining TTL (50ms).
  await abortHostStagedAttachment(hostA, { id: 'quota-short-ttl' }, offlineCall, undefined, {
    quota: {
      kind: 'file',
      pool: 'disk',
      stagedBytes: 10 * 1024 * 1024,
      expiresAt: now + 50,
    },
  })
  // Queue a real quota-bearing abort with normal 30-min TTL.
  await abortHostStagedAttachment(hostA, { id: 'quota-real-1' }, offlineCall, undefined, {
    quota: {
      kind: 'file',
      pool: 'disk',
      stagedBytes: 12 * 1024 * 1024,
      expiresAt: now + HOST_STAGED_TTL_MS,
    },
  })
  assert.equal(pendingHostAbortCount(hostA), 2)

  // Flood 80 quota-less best-effort aborts (> MAX_PENDING_HOST_ABORTS = 64).
  for (let i = 0; i < 80; i += 1) {
    await abortHostStagedAttachment(hostA, { id: `best-effort-${i}` }, offlineCall)
  }
  assert.equal(pendingHostAbortCount(hostA), 64)
  // Real quota-bearing entries MUST NOT have been evicted by quota-less entries.
  assert.equal(hostAttachmentCount(hostA, 'file'), 2)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 22 * 1024 * 1024)

  // After 70ms, quota-short-ttl expires at its original quota.expiresAt (not extended by 30m).
  await new Promise<void>(resolve => setTimeout(resolve, 70))
  assert.equal(hostAttachmentCount(hostA, 'file'), 1)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 12 * 1024 * 1024)

  // Flushing on reconnect delivers quota-real-1.
  const flushed: string[] = []
  await flushPendingHostAborts(hostA, async (_ep, payload) => {
    const id = (payload as { id?: string } | undefined)?.id
    if (id) flushed.push(id)
    return { ok: true }
  })
  assert.equal(flushed.includes('quota-real-1'), true, 'real quota-bearing abort must survive quota-less flood')
  assert.equal(flushed.includes('quota-short-ttl'), false, 'expired quota entry must not linger past its quota.expiresAt')
  assert.equal(pendingHostAbortCount(hostA), 0)

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('abortHostStagedAttachments aborts remote staged entries without double-counting quota or deleting local cached files', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()

  const hostA = 'host-abort-only-a'
  const hostB = 'host-abort-only-b'
  const chatA = `${hostA}:bot:b1`
  const chatAOutbox = `${hostA}:bot:b2`
  const chatB = `${hostB}:bot:b1`
  const draftFileA = makeItem('ao-a-1')
  const outboxFileA = makeItem('ao-out-1')
  const draftFileB = makeItem('ao-b-1')

  let uploadCount = 0
  const baseOpts = {
    call: async () => ({}),
    canChunkUpload: true,
    canAttachImages: true,
    canAttachFiles: true,
    maxImageBytes: 16 * 1024 * 1024,
    maxFileBytes: 64 * 1024 * 1024,
  }
  enqueueDraftAttachments(chatA, [draftFileA], {
    ...baseOpts,
    uploadFn: async () => ({ id: `staged-ao-a-${++uploadCount}`, kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatAOutbox, [outboxFileA], {
    ...baseOpts,
    uploadFn: async () => ({ id: 'staged-ao-out-1', kind: 'file', size: 512 }),
  })
  enqueueDraftAttachments(chatB, [draftFileB], {
    ...baseOpts,
    uploadFn: async () => ({ id: 'staged-ao-b-1', kind: 'file', size: 512 }),
  })
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  const takenOutbox = takeDraftAttachments(chatAOutbox)
  assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, 'staged-ao-a-1')
  assert.equal(takenOutbox[0]?.stagedId, 'staged-ao-out-1')
  assert.equal(draftAttachmentsOf(chatB)[0]?.stagedId, 'staged-ao-b-1')
  assert.equal(hostAttachmentCount(hostA), 2)
  assert.equal(hostAttachmentBytes(hostA), 2048)

  const aborted: string[] = []
  const abortResolvers: Array<() => void> = []
  const genBefore = hostTeardownGeneration(hostA)
  const abortPromise = abortHostStagedAttachments(hostA, (endpoint, payload) => {
    if (endpoint === 'stage-upload-abort') {
      const id = (payload as { id?: string } | undefined)?.id
      if (id) aborted.push(id)
    }
    return new Promise(resolve => {
      abortResolvers.push(() => resolve({ ok: true }))
    })
  })

  // While abort RPCs are in flight, quota transfers cleanly from draft/inflightOutbox to
  // inflightHostAborts without double-counting slots or bytes.
  assert.equal(hostOutboxAttachmentCount(hostA), 0, 'must release inflightOutbox entry immediately to avoid double-counting')
  assert.equal(isOutboxAttachmentTracked(takenOutbox[0]!), false)
  assert.equal(hostAttachmentCount(hostA), 2, 'must not double-count slots while abort RPCs are in flight')
  assert.equal(hostAttachmentBytes(hostA), 2048, 'must not double-count bytes while abort RPCs are in flight')

  for (const resolve of abortResolvers) resolve()
  await abortPromise

  assert.equal(aborted.includes('staged-ao-a-1'), true)
  assert.equal(aborted.includes('staged-ao-out-1'), true)
  assert.equal(aborted.includes('staged-ao-b-1'), false, 'must not abort unrelated host staged entries')
  assert.equal(hostTeardownGeneration(hostA), genBefore, 'must not bump hostTeardownGeneration')
  assert.equal(hostAttachmentCount(hostA), 0, 'host slot quota must drop to 0 once aborts confirm')
  assert.equal(hostAttachmentBytes(hostA), 0, 'host byte quota must drop to 0 once aborts confirm')
  assert.equal(draftAttachmentsOf(chatA).length, 1, 'must keep draft entry in store')
  assert.equal(draftAttachmentsOf(chatA)[0]?.status, 'error')
  assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, undefined)
  assert.equal(draftFileA.cleaned, false, 'must keep local cached file intact')
  assert.equal(takenOutbox[0]?.stagedId, undefined)
  assert.equal(outboxFileA.cleaned, false, 'must keep outbox local cached file intact')
  assert.equal(draftAttachmentsOf(chatB)[0]?.status, 'ready')
  assert.equal(draftAttachmentsOf(chatB)[0]?.stagedId, 'staged-ao-b-1')

  // Because the local file and entry are preserved, retrying re-uploads cleanly.
  const retry = retryDraftAttachment(chatA, draftFileA.id)
  assert.equal(retry.ok, true)
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  assert.equal(draftAttachmentsOf(chatA)[0]?.status, 'ready')
  assert.equal(draftAttachmentsOf(chatA)[0]?.stagedId, 'staged-ao-a-2')

  await clearAllDraftAttachments()
  clearPendingHostAborts()
})

test('Composer.enqueueItems checks hostTeardownGeneration instead of mountedRef after awaiting host abort flush', () => {
  const composerSrc = readFileSync(new URL('./composer.tsx', import.meta.url), 'utf8')
  assert.match(
    composerSrc,
    /const teardownGen = hostTeardownGeneration\(hostId\)\s*if \(hasPendingOrInflightHostAborts\(hostId\)\) \{\s*await flushAndAwaitHostAborts\(hostId, transportRef\.current\.call\)\s*if \(hostTeardownGeneration\(hostId\) !== teardownGen\) \{/,
    'enqueueItems must guard post-flush admission with hostTeardownGeneration(hostId) so switching chats on the same host does not drop picked attachments',
  )
  assert.match(
    composerSrc,
    /if \(error !== null && mountedRef\.current\) setPickError\(error\)/,
    'enqueueItems must guard setPickError with mountedRef.current when Composer unmounted during abort flush',
  )
})

test('pendingHostAborts overflowing 64 quota-bearing entries conservatively blocks new uploads until drained', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()

  const hostId = 'host-overflow-degraded'
  const chatKey = `${hostId}:bot:chief`
  const unsub = subscribeDraftAttachments(chatKey, () => {})
  try {
    // Seed 1 image + 64 files (65 total quota-bearing pending aborts) so the oldest image entry is shifted out.
    const firstImg = makeItem('ov-img-0', { kind: 'image', size: 1024 })
    await abortOutboxStagedTarget(hostId, { item: firstImg, status: 'ready', progress: 1, handle: { stagedId: 'st-ov-img-0' } }, { id: 'st-ov-img-0' }, undefined, true)
    for (let i = 0; i < 64; i += 1) {
      const f = makeItem(`ov-file-${i}`, { kind: 'file', size: 1024 })
      await abortOutboxStagedTarget(hostId, { item: f, status: 'ready', progress: 1, handle: { stagedId: `st-ov-file-${i}` } }, { id: `st-ov-file-${i}` }, undefined, true)
    }
    assert.equal(pendingHostAbortCount(hostId), 64)

    // Even though the shifted-out entry was the only image, host quota is degraded so new image uploads are blocked.
    const blockedImg = makeItem('ov-img-blocked', { kind: 'image', size: 1024 })
    const blocked = enqueueDraftAttachments(chatKey, [blockedImg], {
      call: async () => { throw new Error('offline') },
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      uploadFn: async () => ({ id: 'should-not-upload', kind: 'image', size: 1024 }),
      abortFn: async () => {},
    })
    assert.equal(blocked.accepted.length, 0)
    assert.ok(blocked.error !== null)
    assert.equal(blockedImg.cleaned, true)

    // Once pendingHostAborts flushes and drains, degraded state clears and uploads succeed again.
    await flushPendingHostAborts(hostId, async () => ({}))
    assert.equal(pendingHostAbortCount(hostId), 0)

    const allowedImg = makeItem('ov-img-ok', { kind: 'image', size: 1024 })
    const allowed = enqueueDraftAttachments(chatKey, [allowedImg], {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      uploadFn: async () => ({ id: 'st-ov-recovered', kind: 'image', size: 1024 }),
      abortFn: async () => {},
    })
    assert.equal(allowed.accepted.length, 1)
    assert.equal(allowed.error, null)
    await new Promise<void>(resolve => setTimeout(resolve, 15))
    assert.equal(draftAttachmentsOf(chatKey)[0]?.stagedId, 'st-ov-recovered')
  } finally {
    unsub()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
  }
})

test('isHostQuotaDegraded stays active while flushPendingHostAborts is in flight and after a failed flush', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()

  const hostId = 'host-overflow-inflight'
  const chatKey = `${hostId}:bot:chief`
  const unsub = subscribeDraftAttachments(chatKey, () => {})
  try {
    const firstImg = makeItem('ov-if-img-0', { kind: 'image', size: 1024 })
    await abortOutboxStagedTarget(hostId, { item: firstImg, status: 'ready', progress: 1, handle: { stagedId: 'st-ov-if-img-0' } }, { id: 'st-ov-if-img-0' }, undefined, true)
    for (let i = 0; i < 64; i += 1) {
      const f = makeItem(`ov-if-file-${i}`, { kind: 'file', size: 1024 })
      await abortOutboxStagedTarget(hostId, { item: f, status: 'ready', progress: 1, handle: { stagedId: `st-ov-if-file-${i}` } }, { id: `st-ov-if-file-${i}` }, undefined, true)
    }
    assert.equal(pendingHostAbortCount(hostId), 64)

    // Start a flush whose abort RPCs hang in flight; pendingHostAborts is synchronously
    // emptied, but hostQuotaDegradedUntil must NOT clear while aborts are in flight.
    const resolvers: Array<() => void> = []
    const rejecters: Array<(err: Error) => void> = []
    const flush1 = flushPendingHostAborts(hostId, () => new Promise<unknown>((resolve, reject) => {
      resolvers.push(() => resolve({}))
      rejecters.push(reject)
    }))
    assert.equal(pendingHostAbortCount(hostId), 0)
    assert.equal(hasPendingOrInflightHostAborts(hostId), true)

    const midFlushImg = makeItem('ov-if-mid', { kind: 'image', size: 1024 })
    const midFlush = enqueueDraftAttachments(chatKey, [midFlushImg], {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      uploadFn: async () => ({ id: 'should-not-upload-mid', kind: 'image', size: 1024 }),
    })
    assert.equal(midFlush.accepted.length, 0)
    assert.ok(midFlush.error !== null)

    // Reject all in-flight aborts: they re-enqueue and degraded state must stay active.
    for (const reject of rejecters) reject(new Error('offline'))
    await flush1
    assert.equal(pendingHostAbortCount(hostId), 64)

    // Now flush with a succeeding call: once all settle with 0 pending/in-flight, uploads resume.
    await flushPendingHostAborts(hostId, async () => ({}))
    assert.equal(hasPendingOrInflightHostAborts(hostId), false)

    const recoveredImg = makeItem('ov-if-ok', { kind: 'image', size: 1024 })
    const recovered = enqueueDraftAttachments(chatKey, [recoveredImg], {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      uploadFn: async () => ({ id: 'st-ov-if-recovered', kind: 'image', size: 1024 }),
    })
    assert.equal(recovered.accepted.length, 1)
    assert.equal(recovered.error, null)
  } finally {
    unsub()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
  }
})

test('stale aborted upload settlement does not wipe handle.uploadId or handle.promise of a retried upload', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()

  const hostId = 'host-stale-handle'
  const chatKey = `${hostId}:bot:chief`
  const unsub = subscribeDraftAttachments(chatKey, () => {})
  try {
    const uploads: Array<{
      resolve: (stage: UploadedStage) => void
      reject: (err: Error) => void
      options: UploadOptions
    }> = []
    const transport = {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 10 * 1024 * 1024,
      maxFileBytes: 10 * 1024 * 1024,
      uploadFn: (_item: PickedAttachment, options: UploadOptions) => new Promise<UploadedStage>((resolve, reject) => {
        uploads.push({ resolve, reject, options })
      }),
    }

    const item = makeItem('retry-handle-1', { kind: 'file', size: 1024 * 1024 })
    enqueueDraftAttachments(chatKey, [item], transport)
    await flush()
    assert.equal(uploads.length, 1)
    uploads[0].options.onUploadId?.('U1')
    const handle = draftAttachmentsOf(chatKey)[0].handle
    assert.equal(handle.uploadId, 'U1')

    // Passive auth expiry aborts upload #1 while keeping the DraftAttachment (and handle) for retry.
    await abortHostStagedAttachments(hostId, async () => ({}))
    assert.equal(draftAttachmentsOf(chatKey)[0].status, 'error')
    assert.equal(handle.uploadId, undefined)

    // User retries before upload #1's network promise settles: upload #2 reuses `handle`.
    const retried = retryDraftAttachment(chatKey, item.id, transport)
    assert.equal(retried.ok, true)
    await flush()
    assert.equal(uploads.length, 2)
    uploads[1].options.onUploadId?.('U2')
    const promise2 = handle.promise
    assert.equal(handle.uploadId, 'U2')
    assert.ok(promise2 !== undefined)

    // Upload #1's stale callbacks and rejection arrive late: must NOT clobber U2 / promise2.
    uploads[0].options.onUploadId?.('U1-late')
    uploads[0].options.onProgress?.(500, 1000)
    uploads[0].reject(new Error('aborted #1'))
    await flush()

    assert.equal(handle.uploadId, 'U2', 'stale upload #1 rejection must not wipe retry handle.uploadId')
    assert.equal(handle.promise, promise2, 'stale upload #1 rejection must not wipe retry handle.promise')
    assert.equal(draftAttachmentsOf(chatKey)[0].status, 'uploading')

    // Upload #2 completes cleanly.
    uploads[1].resolve({ id: 'staged-u2', kind: 'file', size: 1024 * 1024 })
    await flush()
    assert.equal(handle.stagedId, 'staged-u2')
    assert.equal(draftAttachmentsOf(chatKey)[0].status, 'ready')
  } finally {
    unsub()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
  }
})

test('retry-send success transfers outbox quota reservation to abortOutboxStagedTarget before releaseOutboxAttachments', async () => {
  await clearAllDraftAttachments()
  clearPendingHostAborts()

  const hostId = 'host-retry-send-quota'
  const chatA = `${hostId}:bot:chief`
  const chatB = `${hostId}:bot:other`
  const filesA = Array.from({ length: 10 }, (_, idx) => makeItem(`retry-a-${idx}`, { size: 512 * 1024 }))
  const unsubA = subscribeDraftAttachments(chatA, () => {})
  try {
    let stageSeq = 0
    enqueueDraftAttachments(chatA, filesA, {
      call: async () => ({}),
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 16 * 1024 * 1024,
      maxFileBytes: 64 * 1024 * 1024,
      uploadFn: async (item) => ({ id: `staged-retry-${++stageSeq}`, kind: item.kind, size: item.size }),
    })
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    const taken = takeDraftAttachments(chatA)
    assert.equal(taken.length, 10)
    assert.equal(hostAttachmentCount(hostId, 'file'), 10)
    assert.equal(hostAttachmentBytes(hostId, 'disk'), 10 * 512 * 1024)

    // Simulate Chat.tsx `isRetryAttempt` success path when the link drops right as
    // `stage-upload-abort` is issued: abortOutboxStagedTarget runs BEFORE
    // releaseOutboxAttachments so host quota stays reserved in pendingHostAborts.
    const failingCall: AttachmentCall = async () => { throw new Error('link/offline') }
    const aborts = taken.map(att => abortOutboxStagedTarget(hostId, att, { id: att.stagedId! }, failingCall, true))
    releaseOutboxAttachments(taken)
    assert.equal(hostOutboxAttachmentCount(hostId), 0)
    // While in-flight, quota is seamlessly held without double-counting.
    assert.equal(hostAttachmentCount(hostId, 'file'), 10)
    assert.equal(hostAttachmentBytes(hostId, 'disk'), 10 * 512 * 1024)

    await Promise.all(aborts)
    // After the offline failure, pendingHostAborts still holds all 10 slots & bytes.
    assert.equal(pendingHostAbortCount(hostId), 10)
    assert.equal(hostAttachmentCount(hostId, 'file'), 10)
    assert.equal(hostAttachmentBytes(hostId, 'disk'), 10 * 512 * 1024)

    // Another chat trying to enqueue 15 files must be rejected instead of overflowing host's 20-slot cap.
    const filesB = Array.from({ length: 15 }, (_, idx) => makeItem(`retry-b-${idx}`, { size: 512 * 1024 }))
    const rejected = enqueueDraftAttachments(chatB, filesB, {
      call: failingCall,
      canAttachImages: true,
      canAttachFiles: true,
      canChunkUpload: true,
      maxImageBytes: 16 * 1024 * 1024,
      maxFileBytes: 64 * 1024 * 1024,
      uploadFn: async (item) => ({ id: `staged-b-${item.id}`, kind: item.kind, size: item.size }),
    })
    assert.equal(rejected.accepted.length, 0)
    assert.ok(rejected.error !== null)

    // Once reconnect flushes the pending aborts (including any in-flight flush triggered on rejection), quota drops to 0.
    await flushAndAwaitHostAborts(hostId, async () => ({}))
    assert.equal(pendingHostAbortCount(hostId), 0)
    assert.equal(hostAttachmentCount(hostId, 'file'), 0)
    assert.equal(hostAttachmentBytes(hostId, 'disk'), 0)

    // Structural guard: Chat.tsx must call abortOutboxStagedTarget before releaseOutboxAttachments on retry.
    const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
    const retryBlockIdx = chatSrc.indexOf('if (isRetryAttempt)')
    const abortCallIdx = chatSrc.indexOf('abortOutboxStagedTarget(hostId, att, { id: stagedId }, call, canChunkUpload)', retryBlockIdx)
    const releaseCallIdx = chatSrc.indexOf('releaseOutboxAttachments(entry.attachments)', retryBlockIdx)
    assert.ok(retryBlockIdx > 0 && abortCallIdx > retryBlockIdx && releaseCallIdx > abortCallIdx)
  } finally {
    unsubA()
    await clearAllDraftAttachments()
    clearPendingHostAborts()
  }
})



