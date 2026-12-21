import assert from 'node:assert/strict'
import test from 'node:test'
import type { PickedAttachment, UploadOptions, UploadedStage } from '../../team/upload.ts'
import { MAX_DOCUMENTS } from './documents.ts'
import {
  clearAllDraftAttachments,
  clearHostDraftAttachments,
  draftAttachmentsOf,
  enqueueDraftAttachments,
  hostAttachmentCount,
  removeDraftAttachment,
  retryDraftAttachment,
  subscribeDraftAttachments,
  takeDraftAttachments,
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
