import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PreviewError, type FilePreview, type FileRef } from '../team/file-preview.ts'
import type { ChatItem } from './chat/items.tsx'
import type { Outgoing } from './chat/rows.ts'
import {
  appendFeedChatItem,
  cleanupSettledOutbox,
  computeRefreshedChatPageState,
  keepSameItems,
  openChatAttachment,
  reconcileVisibleOutbox,
  type ChatPage,
  type ChatPageState,
} from './chat-controller.ts'

test('keepSameItems and computeRefreshedChatPageState preserve item identity and carry room backfill history', () => {
  const firstItem: ChatItem = { kind: 'user', seq: 1, text: 'hello' }
  const secondItem: ChatItem = { kind: 'bot', seq: 2, text: 'hi' }
  const sameRef = keepSameItems([firstItem, secondItem], [{ ...firstItem }, { ...secondItem }])
  assert.equal(sameRef.length, 2)
  assert.equal(sameRef[0], firstItem)
  assert.equal(sameRef[1], secondItem)

  const prevPage: ChatPage = {
    sessionId: 's-1',
    items: [firstItem],
    cursor: { part: 1, beforeSeq: 10 },
    tip: { part: 2, sessionId: 's-room' },
    read: 1,
  }
  const nextPage: ChatPage = {
    sessionId: 's-1',
    items: [secondItem],
    cursor: { part: 1 },
    tip: { part: 2, sessionId: 's-room' },
    read: 2,
  }
  const prevState: ChatPageState = {
    key: 'host:room:r-1',
    page: prevPage,
    older: [{ kind: 'user', seq: 0, text: 'earlier' }],
    cursor: { part: 1, before: 5 },
  }

  const carried = computeRefreshedChatPageState(prevState, nextPage, {
    chatKey: 'host:room:r-1',
    carryBackfill: true,
    resetHistory: false,
    cursor: nextPage.cursor,
  })
  assert.equal(carried.older.length, 2)
  assert.equal(carried.older[1], firstItem)
  assert.deepEqual(carried.cursor, prevState.cursor)
  assert.equal(carried.page, nextPage)

  const reset = computeRefreshedChatPageState(prevState, nextPage, {
    chatKey: 'host:room:r-1',
    carryBackfill: false,
    resetHistory: true,
    cursor: nextPage.cursor,
  })
  assert.deepEqual(reset.older, [])
  assert.deepEqual(reset.cursor, nextPage.cursor)

  // Live feed messages must not be appended onto an archived room backfill page,
  // and carryBackfill also trims any trailing overlap with next.items.
  assert.equal(appendFeedChatItem(prevState, 'host:room:r-1', secondItem, true), prevState)

  const liveRoomState: ChatPageState = {
    key: 'host:room:r-1',
    page: nextPage,
    older: [],
    cursor: nextPage.cursor,
  }
  const thirdItem: ChatItem = { kind: 'bot', seq: 3, text: 'live' }
  const appendedLive = appendFeedChatItem(liveRoomState, 'host:room:r-1', thirdItem, true)
  assert.equal(appendedLive.page?.items.length, 2)
  assert.equal(appendedLive.page?.items[1], thirdItem)
  assert.equal(appendFeedChatItem(appendedLive, 'host:room:r-1', thirdItem, true), appendedLive)

  const overlappedPrev: ChatPageState = {
    ...prevState,
    page: { ...prevPage, items: [firstItem, { ...secondItem }] },
  }
  const dedupedCarry = computeRefreshedChatPageState(overlappedPrev, nextPage, {
    chatKey: 'host:room:r-1',
    carryBackfill: true,
    resetHistory: false,
    cursor: nextPage.cursor,
  })
  assert.deepEqual(dedupedCarry.older, [prevState.older[0], firstItem])
  assert.equal(dedupedCarry.page, nextPage)

  // Non-prefix match in next.items must NOT drop a trailing archived item.
  const duplicateShapeItem: ChatItem = { kind: 'bot', text: 'ok' }
  const nonPrefixPrev: ChatPageState = {
    ...prevState,
    page: { ...prevPage, items: [firstItem, duplicateShapeItem] },
  }
  const nonPrefixNext: ChatPage = {
    ...nextPage,
    items: [secondItem, { ...duplicateShapeItem }],
  }
  const preservedCarry = computeRefreshedChatPageState(nonPrefixPrev, nonPrefixNext, {
    chatKey: 'host:room:r-1',
    carryBackfill: true,
    resetHistory: false,
    cursor: nonPrefixNext.cursor,
  })
  assert.deepEqual(preservedCarry.older, [prevState.older[0], firstItem, duplicateShapeItem])

  // Identical unkeyed messages (no seq/id/requestId) at the tail/head boundary
  // must NOT be treated as an overlap and dropped.
  const unkeyedBoundaryNext: ChatPage = {
    ...nextPage,
    items: [{ ...duplicateShapeItem }, secondItem],
  }
  const preservedUnkeyedCarry = computeRefreshedChatPageState(nonPrefixPrev, unkeyedBoundaryNext, {
    chatKey: 'host:room:r-1',
    carryBackfill: true,
    resetHistory: false,
    cursor: unkeyedBoundaryNext.cursor,
  })
  assert.deepEqual(preservedUnkeyedCarry.older, [prevState.older[0], firstItem, duplicateShapeItem])
})

test('reconcileVisibleOutbox settles echoed messages and cleanupSettledOutbox cleans attachment resources', () => {
  let cleaned = 0
  const pending: Outgoing[] = [
    {
      item: { kind: 'user', text: 'ping', local: 'sending', localId: 'loc-1', time: 100 },
      attachments: [{
        item: {
          id: 'att-1',
          kind: 'file',
          name: 'notes.txt',
          mediaType: 'text/plain',
          size: 4,
          readSlice: async () => new Uint8Array([1, 2, 3, 4]),
          cleanup: () => { cleaned += 1 },
        },
        status: 'ready',
        progress: 1,
        handle: {},
      }],
      sessionId: 's-1',
      confirmedAfter: 1,
    },
    {
      item: { kind: 'user', text: 'still pending', local: 'sending', localId: 'loc-2', time: 101 },
      attachments: [{
        item: {
          id: 'att-2',
          kind: 'file',
          name: 'keep.txt',
          mediaType: 'text/plain',
          size: 4,
          readSlice: async () => new Uint8Array([5, 6, 7, 8]),
          cleanup: () => { cleaned += 10 },
        },
        status: 'ready',
        progress: 1,
        handle: {},
      }],
      sessionId: 's-1',
    },
  ]

  const page: ChatPage = {
    sessionId: 's-1',
    items: [{ kind: 'user', seq: 5, text: 'ping', requestId: 'loc-1' }],
    cursor: null,
    read: 2,
  }

  const next = reconcileVisibleOutbox(pending, page, 'bot')
  assert.equal(next.length, 1)
  assert.equal(next[0].item.localId, 'loc-2')

  cleanupSettledOutbox(pending, next)
  assert.equal(cleaned, 1)
})

test('openChatAttachment dispatches Android preview, non-Android text/save, and PreviewError / abort handling', async () => {
  const calls: string[] = []
  let activeController: AbortController | null = null
  const previews: ({ name: string; body?: FilePreview; error?: string } | null)[] = []

  const makeDeps = (
    isAndroid: boolean,
    readFilePreview: (file: FileRef, sessionId: string, signal: AbortSignal) => Promise<FilePreview>,
  ) => ({
    isAndroid,
    sessionId: 's-1',
    saveFile: (file: FileRef) => calls.push(`save:${file.name}`),
    readLongMessage: (file: FileRef) => calls.push(`text:${file.name}`),
    abortPreviousPreview: () => {
      calls.push('abort-prev')
      activeController?.abort()
    },
    setActivePreviewController: (controller: AbortController) => { activeController = controller },
    setFileError: (err: string | null) => calls.push(`fileError:${err ?? 'null'}`),
    setPreview: (p: { name: string; body?: FilePreview; error?: string } | null) => { previews.push(p) },
    readFilePreview,
    translate: (key: string) => key,
  })

  // Unknown extension saves on both Android and iOS.
  assert.equal(
    openChatAttachment({ name: 'archive.zip', attachmentId: 'att-1' }, makeDeps(true, async () => ({ kind: 'text', content: '' }))),
    'save',
  )
  assert.deepEqual(calls, ['save:archive.zip'])

  // On iOS, markdown with attachmentId uses text reader; docx falls back to save.
  calls.length = 0
  assert.equal(
    openChatAttachment({ name: 'readme.md', attachmentId: 'att-2' }, makeDeps(false, async () => ({ kind: 'text', content: '' }))),
    'text',
  )
  assert.equal(
    openChatAttachment({ name: 'report.docx', attachmentId: 'att-3' }, makeDeps(false, async () => ({ kind: 'html', content: '' }))),
    'save',
  )
  assert.deepEqual(calls, ['text:readme.md', 'save:report.docx'])

  // On Android, docx opens inline preview and surfaces PreviewError('too-large').
  calls.length = 0
  previews.length = 0
  assert.equal(
    openChatAttachment(
      { name: 'huge.docx', attachmentId: 'att-4' },
      makeDeps(true, async () => { throw new PreviewError('too-large') }),
    ),
    'preview',
  )
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(previews, [
    { name: 'huge.docx' },
    { name: 'huge.docx', error: 'This file is too large to preview' },
  ])

  // Superseded preview request ignores late resolution after abort.
  previews.length = 0
  let resolveSlow!: (value: FilePreview) => void
  openChatAttachment(
    { name: 'first.md', attachmentId: 'att-5' },
    makeDeps(true, () => new Promise(resolve => { resolveSlow = resolve })),
  )
  openChatAttachment(
    { name: 'second.md', attachmentId: 'att-6' },
    makeDeps(true, async () => ({ kind: 'html', content: '<p>ok</p>' })),
  )
  resolveSlow({ kind: 'html', content: '<p>stale</p>' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(previews.at(-1), { name: 'second.md', body: { kind: 'html', content: '<p>ok</p>' } })
})
