import assert from 'node:assert/strict'
import test from 'node:test'
import type { PickedAttachment, UploadOptions, UploadedStage } from '../../team/upload.ts'
import { MAX_DOCUMENTS } from './documents.ts'
import {
  HOST_STAGED_DISK_QUOTA_BYTES,
  HOST_STAGED_MEMORY_QUOTA_BYTES,
  clearAllDraftAttachments,
  clearHostDraftAttachments,
  draftAttachmentsOf,
  enqueueDraftAttachments,
  hostAttachmentBytes,
  hostAttachmentCount,
  hostOutboxAttachmentCount,
  onClearAllDraftAttachments,
  releaseOutboxAttachments,
  removeDraftAttachment,
  retryDraftAttachment,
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
  const TWELVE_MIB = 12 * 1024 * 1024 // 16 MiB base64 in host RAM

  // Chat A stages 3 x 12 MiB non-chunked images (48 MiB base64 <= 64 MiB).
  const imgsA = Array.from({ length: 3 }, (_, i) => makeItem(`ma-${i}`, {
    kind: 'image',
    name: `ma-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: TWELVE_MIB,
  }))
  assert.equal(enqueueDraftAttachments(chatA, imgsA, legacyOptions).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'memory'), 3 * Math.ceil(TWELVE_MIB / 3) * 4)

  // Chat B stages 2 x 12 MiB non-chunked images (32 MiB base64); 48 + 32 = 80 MiB > 64 MiB -> evicts Chat A.
  const imgsB = Array.from({ length: 2 }, (_, i) => makeItem(`mb-${i}`, {
    kind: 'image',
    name: `mb-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: TWELVE_MIB,
  }))
  assert.equal(enqueueDraftAttachments(chatB, imgsB, legacyOptions).error, null)
  assert.equal(draftAttachmentsOf(chatA).length, 0)
  assert.equal(imgsA.every(img => img.cleaned), true)

  // Adding 3 more 12 MiB images to Chat B itself (32 + 48 = 80 MiB > 64 MiB) is rejected cleanly.
  const imgsBOverflow = Array.from({ length: 3 }, (_, i) => makeItem(`mb-ov-${i}`, {
    kind: 'image',
    name: `mb-ov-${i}.jpg`,
    mediaType: 'image/jpeg',
    size: TWELVE_MIB,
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
  const IMG_BYTES = Math.round(2.8 * 1024 * 1024) // ~3.73 MiB base64 in host RAM; > 256 KiB chunk threshold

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

test('queued uploads keep admitted canChunkUpload and retryDraftAttachment enforces cross-pool quotas', async () => {
  await clearAllDraftAttachments()
  const hostA = 'host-a'
  const chatA = `${hostA}:bot:a`
  const chatB = `${hostA}:bot:b`
  const IMG_BYTES = 10 * 1024 * 1024 // 10 MiB (> 256 KiB chunk threshold)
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

  // 1. Enqueue 3 x 10 MiB files under canChunkUpload: false (memory pool).
  //    First 2 start uploading; 3rd stays queued in pendingQueue.
  const f1 = makeItem('q-1', { kind: 'file', size: IMG_BYTES })
  const f2 = makeItem('q-2', { kind: 'file', size: IMG_BYTES })
  const f3 = makeItem('q-3', { kind: 'file', size: IMG_BYTES })
  assert.equal(enqueueDraftAttachments(chatA, [f1, f2, f3], { ...baseTransport, canChunkUpload: false }).error, null)
  await flush()
  assert.equal(uploads.length, 2)
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.status, 'queued')

  // 2. Host upgrades to canChunkUpload: true and a new 1 MiB file is enqueued in chatA.
  const f4 = makeItem('q-4', { kind: 'file', size: 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [f4], { ...baseTransport, canChunkUpload: true }).error, null)

  // Complete f1 and f2 -> f3 starts uploading. f3 MUST still use canChunkUpload: false (memory pool),
  // while f4 uses canChunkUpload: true (disk pool).
  uploads[0].resolve({ id: 's-1', kind: 'file', size: IMG_BYTES })
  uploads[1].resolve({ id: 's-2', kind: 'file', size: IMG_BYTES })
  await flush()
  await flush()
  assert.equal(seenCanChunk.get('q-3'), false, 'queued item must keep its admitted canChunkUpload=false')
  assert.equal(seenCanChunk.get('q-4'), true, 'newly enqueued item must use canChunkUpload=true')
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.pool, 'memory')
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-4')?.pool, 'disk')

  // 3. Fail q-3 (in memory pool), then fill disk pool in chatB (120 MiB) so retrying q-3 under
  //    canChunkUpload: true (10 MiB disk -> 121 + 10 > 128 MiB) must evict chatB's disk draft!
  const u3 = uploads.find(u => u.item.id === 'q-3')!
  const u4 = uploads.find(u => u.item.id === 'q-4')!
  u4.resolve({ id: 's-4', kind: 'file', size: 1024 * 1024 })
  u3.reject(new Error('network blip'))
  await flush()
  const errEntry = draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')!
  assert.equal(errEntry.status, 'error')
  assert.equal(errEntry.promise, undefined)
  assert.equal(errEntry.handle.promise, undefined)

  const diskB = makeItem('disk-b', { kind: 'file', size: 120 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatB, [diskB], { ...baseTransport, canChunkUpload: true }).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 121 * 1024 * 1024)

  // Retry q-3 with canChunkUpload: true -> switches q-3 from memory to disk (10 MiB) and evicts chatB.
  retryDraftAttachment(chatA, 'q-3', { ...baseTransport, canChunkUpload: true })
  assert.equal(diskB.cleaned, true, 'cross-pool retry must evict inactive chatB in target disk pool')
  assert.equal(draftAttachmentsOf(chatB).length, 0)
  assert.equal(draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')?.pool, 'disk')
  assert.equal(hostAttachmentBytes(hostA, 'disk'), 11 * 1024 * 1024)

  await flush()
  const u3Retry = uploads[uploads.length - 1]
  assert.equal(u3Retry.item.id, 'q-3')
  assert.equal(u3Retry.canChunkUpload, true)

  // 4. Reject cross-pool retry when non-evictable active+outbox bytes exceed target pool quota.
  u3Retry.reject(new Error('failed again'))
  await flush()
  // Fill active chatA memory pool to 60 MiB (already has q-1 10 MiB + q-2 10 MiB = 20 MiB -> add 40 MiB).
  const memFiller = makeItem('mem-fill', { kind: 'file', size: 40 * 1024 * 1024 })
  assert.equal(enqueueDraftAttachments(chatA, [memFiller], { ...baseTransport, canChunkUpload: false }).error, null)
  assert.equal(hostAttachmentBytes(hostA, 'memory'), 60 * 1024 * 1024)

  // Retrying q-3 (10 MiB, currently in disk pool) under canChunkUpload: false would need 60 + 10 = 70 MiB > 64 MiB.
  retryDraftAttachment(chatA, 'q-3', { ...baseTransport, canChunkUpload: false })
  const rejectedRetry = draftAttachmentsOf(chatA).find(a => a.item.id === 'q-3')!
  assert.equal(rejectedRetry.status, 'error', 'cross-pool retry exceeding non-evictable quota must stay in error')
  assert.match(rejectedRetry.error ?? '', /staging limit/i)
  assert.equal(rejectedRetry.pool, 'disk')

  await clearAllDraftAttachments()
})
