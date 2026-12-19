// Composer draft, quote, rescue, and cross-window confirm reconciliation state & hook.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { setDeepViewDraftSnapshot, setDeepViewInputActions } from './lazy-client/deep-view-host-bridge.js'
import {
  clearDraftIfContentMatches,
  clearDraftIfMatches,
  keepDraft,
  keepDraftFiles,
  keepDraftText,
  readDraftLocalEditId,
  readDraftPendingSend,
  readDraftQuotes,
  readDraftRev,
  readDraftSnapshot,
  readDraftText,
  replaceDraftIfMatches,
  setDraftPendingSend,
  takeDraft,
} from '../../../ds-bot/src/client/draft-keep.js'
import { lruGet, lruSet } from '../../../ds-bot/src/client/lru.js'
import { mergeRescuedDraft } from '../../../ds-bot/src/client/question-draft.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId } from '../../../ds-bot/src/client/send-request.js'
import {
  heldFailedUrls,
  inFlightUrls,
  registerDraftConfirmReconciler,
  revokeUrl,
} from './failed-send-bar.js'

export const MAX_DRAFT_REVISIONS = 256
const MAX_DRAFT_QUOTES = 256

export const liveWithdrawByChat = new Map()
export const liveDraftsByChat = new Map()
// Per-chat revision tracking ownership of the saved draft slot so a late unmounted send
// failure never overwrites a newer draft written after switching chats. Values come from
// one module-level sequence: evicting a chat's slot can never make a later revision reuse 1.
export const draftRevisions = new Map()
export const draftSends = new Map()
export const draftQuotesByChat = new Map()

let draftRevisionSeq = 0
let lastDraftPersisted = true

export const nextDraftRevision = () => ++draftRevisionSeq
export const isLastDraftPersisted = () => lastDraftPersisted

export const sameSendDraft = (draft, chatKey, text, files) => draft?.chatKey === chatKey && draft.text === text
  && draft.files.length === files.length && draft.files.every((item, i) => item.file === files[i].file)
export const sameDraftFile = (a, b) => a.file === b.file && a.pastedText === b.pastedText
export const sameDraftQuote = (a, b) => a.id === b.id && a.quote === b.quote && a.note.trim() === b.note.trim()
export const sameDraftQuoteContent = (a, b) => a.quote === b.quote && (a.note ?? '').trim() === (b.note ?? '').trim()
export const sameDraftFiles = (a, b) => a.length === b.length && a.every((item, i) => sameDraftFile(item, b[i]))
export const sameDraftQuotes = (a, b) => a.length === b.length && a.every((item, i) => sameDraftQuote(item, b[i]))
export const sameDraftQuotesByContent = (a, b) => a.length === b.length && a.every((item, i) => sameDraftQuoteContent(item, b[i]))
export const sameSubmittedComposer = (text, files, quotes, submitted, { byContentQuotes = false } = {}) => !submitted.textEdited && text === submitted.rawText
  && sameDraftFiles(files, submitted.files)
  && (byContentQuotes ? sameDraftQuotesByContent(quotes ?? [], submitted.quotes ?? []) : sameDraftQuotes(quotes ?? [], submitted.quotes ?? []))

export const draftRevision = id => lruGet(draftRevisions, id)?.revision
export const draftFilesOf = items => items.map(item => ({
  kind: item.isImage ? 'image' : 'file',
  file: item.file,
  ...(item.pastedText ? { pastedText: item.pastedText } : {}),
}))

export function withoutSentParts(current, sent, matches) {
  const remaining = sent.slice()
  return current.filter(item => {
    const index = remaining.findIndex(part => matches(item, part))
    if (index < 0) return true
    remaining.splice(index, 1)
    return false
  })
}

export const applyConditionalDraftUpdate = ({
  chatId,
  chatKey,
  part,
  prevText,
  prevQuotes,
  nextPart,
  nextText,
  nextQuotes,
  nextFiles,
  requestId = null,
  expectedRev = null,
  expectedEditId = null,
  byContentQuotes = false,
  fallbackDraft = null,
  syncQuotes,
}) => {
  keepDraftFiles({ chatId, part: nextPart, files: nextFiles })
  const resolvedExpectedRev = expectedRev ?? lruGet(draftRevisions, chatId)?.draftRev ?? fallbackDraft?.draftRev ?? null
  const resolvedExpectedEditId = expectedEditId ?? fallbackDraft?.localEditId ?? null
  let updated = replaceDraftIfMatches({
    chatId,
    part,
    expectedText: prevText,
    expectedQuotes: prevQuotes,
    expectedRequestId: requestId,
    expectedRev: resolvedExpectedRev,
    expectedEditId: resolvedExpectedEditId,
    byContentQuotes,
    nextPart,
    nextText,
    nextQuotes,
  })
  if (!updated && nextText === '' && nextQuotes.length === 0 && fallbackDraft) {
    const fallbackQuotes = fallbackDraft.quotes ?? []
    if (fallbackDraft.part !== part || fallbackDraft.rawText !== prevText || !sameDraftQuotesByContent(fallbackQuotes, prevQuotes)) {
      updated = replaceDraftIfMatches({
        chatId,
        part: fallbackDraft.part,
        expectedText: fallbackDraft.rawText,
        expectedQuotes: fallbackQuotes,
        expectedRequestId: requestId,
        expectedRev: fallbackDraft.draftRev ?? null,
        expectedEditId: fallbackDraft.localEditId ?? null,
        byContentQuotes,
        nextPart: fallbackDraft.part,
        nextText: '',
        nextQuotes: [],
      })
    }
  }
  if (updated) {
    lastDraftPersisted = true
    if (nextText === '' && nextQuotes.length === 0) {
      draftRevisions.delete(chatId)
      draftQuotesByChat.delete(chatKey)
    } else {
      lruSet(
        draftRevisions,
        chatId,
        { chatId, part: nextPart, text: nextText, quotes: nextQuotes, files: nextFiles, revision: nextDraftRevision(), draftRev: readDraftRev(chatId) },
        MAX_DRAFT_REVISIONS,
      )
      syncQuotes(chatKey, nextQuotes, { forceMemory: false })
    }
  } else if (nextText !== '' || nextQuotes.length > 0) {
    syncQuotes(chatKey, nextQuotes, { forceMemory: true })
  }
  return updated
}

export const writeDraft = (entry) => {
  if (entry.text.trim() === '' && !entry.quotes?.length && entry.files.length === 0) {
    draftSends.delete(entry.chatId)
  }
  const previous = lruGet(draftRevisions, entry.chatId)
  const next = previous?.text === entry.text && sameDraftFiles(previous.files, entry.files) && sameDraftQuotes(previous.quotes, entry.quotes ?? [])
    ? previous.revision
    : nextDraftRevision()
  lastDraftPersisted = keepDraft(entry) !== false
  const draftRev = readDraftRev(entry.chatId)
  lruSet(draftRevisions, entry.chatId, { ...entry, quotes: entry.quotes ?? [], revision: next, draftRev }, MAX_DRAFT_REVISIONS)
  return next
}

export function persistRestoredDraftWithPending({ scopeId, part, text, quotes, files, pendingSend }) {
  writeDraft({ chatId: scopeId, part, text, quotes, files })
  if (lastDraftPersisted) {
    let restoredRev = readDraftRev(scopeId)
    if (!pendingSend) return restoredRev
    let attached = setDraftPendingSend({ chatId: scopeId, part, text, quotes, expectedRev: restoredRev, pendingSend })
    if (!attached) {
      const liveSnap = readDraftSnapshot(scopeId)
      const snapMatches = liveSnap?.rev && liveSnap.rev !== restoredRev
        && liveSnap.part === part && liveSnap.text === text
        && sameDraftQuotesByContent(liveSnap.quotes, quotes) && !liveSnap.pendingSend
      if (snapMatches) {
        attached = setDraftPendingSend({ chatId: scopeId, part, text, quotes, expectedRev: liveSnap.rev, pendingSend })
      }
    }
    if (attached) restoredRev = readDraftRev(scopeId)
    return restoredRev
  }
  if (pendingSend) {
    writeDraft({ chatId: scopeId, part, text, quotes, files, pendingSend })
    return lastDraftPersisted ? readDraftRev(scopeId) : null
  }
  return null
}

export function readSavedDraftText(chatId, opts) {
  return readDraftText(chatId, undefined, opts)
}

export function withdrawQueuedText({ chatId, chatKey, sessionId, text }) {
  const incoming = String(text ?? '').trim()
  if (incoming === '') return
  const live = liveWithdrawByChat.get(chatKey)
  if (typeof live === 'function') {
    live(incoming)
    return
  }
  if (!chatId) return
  const merged = mergeRescuedDraft(readSavedDraftText(chatId, { observe: false }), incoming)
  lruSet(draftRevisions, chatId, { ...draftRevisions.get(chatId), revision: nextDraftRevision() }, MAX_DRAFT_REVISIONS)
  keepDraftText({ chatId, part: sessionId, text: merged })
}

export const nextQuoteId = () => `q-${newSendRequestId()}`

export function hydrateDraftQuotes(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const out = []
  for (const item of rawList) {
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (quote === '') continue
    const note = typeof item?.note === 'string' ? item.note.trim() : ''
    out.push({ id: item.id ?? nextQuoteId(), quote, note })
  }
  return out
}

export const hasLocalDraftStorage = () => typeof globalThis.localStorage === 'object' && globalThis.localStorage !== null

export function readSavedDraftQuotes(scopeId, chatKey) {
  const persisted = (scopeId && hasLocalDraftStorage()) ? readDraftQuotes(scopeId) : []
  const cached = chatKey ? lruGet(draftQuotesByChat, chatKey) : undefined
  if (cached && Array.isArray(cached.quotes) && cached.quotes.length > 0) {
    if (!scopeId || !hasLocalDraftStorage() || JSON.stringify(persisted) === cached.baseSnapshot) {
      return hydrateDraftQuotes(cached.quotes)
    }
    draftQuotesByChat.delete(chatKey)
  }
  return persisted.length > 0 ? hydrateDraftQuotes(persisted) : []
}

export function pruneDraftQuotes(gone) {
  for (const id of Array.isArray(gone) ? gone : []) {
    if (id) draftQuotesByChat.delete(id)
  }
}

export function clearDraftQuotes() {
  draftQuotesByChat.clear()
}

registerDraftConfirmReconciler((chatKey, confirmedIds, { recoveredIds } = {}) => {
  const live = liveDraftsByChat.get(chatKey)
  const pendingDraft = draftSends.get(chatKey)
  const scopeId = pendingDraft?.draftScopeId ?? live?.scopeId?.() ?? chatKey
  let matchedDraft = null
  let reqId = ''
  let matchedRecovered = false
  if (pendingDraft) {
    const candidateId = typeof pendingDraft.request?.requestId === 'string' ? pendingDraft.request.requestId.trim() : ''
    const isUnknownPhase = pendingDraft.request?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    const isRecoveredNotDelivered = recoveredIds?.has(candidateId) === true
      && (pendingDraft.request?.phase === undefined || pendingDraft.request?.phase === DELIVERY_PHASE.NOT_DELIVERED)
    if (candidateId !== '' && confirmedIds.has(candidateId) && (isUnknownPhase || isRecoveredNotDelivered)) {
      matchedDraft = pendingDraft
      reqId = candidateId
      matchedRecovered = !isUnknownPhase
      draftSends.delete(chatKey)
    }
  }
  if (!matchedDraft && scopeId) {
    const stored = readDraftPendingSend(scopeId)
    if (stored && confirmedIds.has(stored.pendingSend.requestId)) {
      const isUnknownPhase = stored.pendingSend.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
      const isRecoveredNotDelivered = recoveredIds?.has(stored.pendingSend.requestId) === true
        && stored.pendingSend.phase === DELIVERY_PHASE.NOT_DELIVERED
      if (isUnknownPhase || isRecoveredNotDelivered) {
        reqId = stored.pendingSend.requestId
        matchedRecovered = !isUnknownPhase
        matchedDraft = {
          chatKey,
          draftScopeId: scopeId,
          part: stored.part,
          rawText: stored.text,
          textEdited: false,
          quotes: stored.quotes,
          files: [],
          items: [],
          request: {
            requestId: reqId,
            phase: isUnknownPhase ? DELIVERY_PHASE.DELIVERED_UNKNOWN : DELIVERY_PHASE.NOT_DELIVERED,
          },
          mode: stored.pendingSend.mode,
          draftRev: stored.rev ?? null,
        }
      }
    }
  }
  if (!matchedDraft || reqId === '') return false
  // Conditionally clear shared browser storage ONLY if the live storage slot still holds
  // this exact unconfirmed draft (`requestId`, `part`, `text`, `quotes`), so a stale receipt
  // in one window can never erase a newer draft saved by another window.
  const clearOpts = {
    chatId: scopeId,
    part: matchedDraft.part,
    text: matchedDraft.rawText,
    quotes: matchedDraft.quotes ?? [],
    requestId: reqId,
    expectedRev: matchedDraft.draftRev ?? null,
    expectedEditId: matchedDraft.localEditId ?? null,
  }
  const clearedStorage = scopeId
    ? (clearDraftIfMatches(clearOpts)
        || (matchedRecovered && pendingDraft ? clearDraftIfContentMatches(clearOpts) : false))
    : false
  if (clearedStorage) {
    draftQuotesByChat.delete(chatKey)
    draftRevisions.delete(scopeId)
  }
  if (live) {
    if (live.matches?.(matchedDraft, { byContentQuotes: !pendingDraft }) === true) {
      live.acknowledge(matchedDraft, { skipStorageWrite: true, byContentQuotes: !pendingDraft })
      live.noteError?.(null)
      return true
    }
    return clearedStorage
  }
  return clearedStorage
})

// What the Bot views' voice/quote/paste/deep-view helpers ask of a composer:
// where the caret is, replacing or inserting text, persisting draft, and focusing the textarea.
function useInput(field, textRef, setText, setCaret, onEdit, insertQuote, persistDraft) {
  return useMemo(() => ({
    insertQuote,
    captureInsertion: () => (field.current ? { start: field.current.selectionStart, end: field.current.selectionEnd } : null),
    setDraft: (value) => {
      const nextText = String(value ?? '')
      const nextCaret = nextText.length
      onEdit?.()
      textRef.current = nextText
      setText(nextText)
      setCaret?.(nextCaret)
      const restore = () => {
        const node = field.current
        if (!node) return
        node.focus?.()
        node.setSelectionRange?.(nextCaret, nextCaret)
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
      else restore()
      return true
    },
    persistDraft: () => persistDraft?.(),
    insertText: (value, at) => {
      const current = textRef.current ?? ''
      const start = Math.max(0, Math.min(at?.start ?? current.length, current.length))
      const end = Math.max(start, Math.min(at?.end ?? start, current.length))
      const nextText = current.slice(0, start) + value + current.slice(end)
      const nextCaret = start + value.length
      onEdit?.()
      textRef.current = nextText
      setText(nextText)
      setCaret?.(nextCaret)
      const restore = () => {
        const node = field.current
        if (!node) return
        node.focus?.()
        node.setSelectionRange?.(nextCaret, nextCaret)
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
      else restore()
      return true
    },
  }), [field, textRef, setText, setCaret, onEdit, insertQuote, persistDraft])
}

export function useComposerDrafts({
  sessionId,
  chatId,
  draftScopeId,
  chatKey,
  disabled,
  rescued,
  actions,
  field,
  insertQuoteRef,
  insertTextRef,
  withdrawRef,
  draftScopeIdRef,
  chatKeyRef,
  sessionIdRef,
  attachmentsState,
  setError,
  onSwitchChatRef,
  onSyncFailedRef,
}) {
  const {
    attachments,
    attachmentsRef,
    setAttachments,
    seqRef,
    ownedUrlsRef,
    abortAllUploads,
    abortUpload,
    buildAttachmentEntries,
    startAttachmentUpload,
    startAttachmentUploadRef,
  } = attachmentsState

  const [text, setText] = useState(() => readSavedDraftText(draftScopeId))
  const [caret, setCaret] = useState(0)
  const [quotes, setQuotes] = useState(() => readSavedDraftQuotes(draftScopeId, chatKey))

  const draftEditSeqRef = useRef(0)
  const textEditSeqRef = useRef(0)
  const hydratedTextEditSeqRef = useRef(0)
  const hydratedChatRef = useRef(null)
  const draftViewRef = useRef({})
  const skipNextSaveRef = useRef(false)
  const lastSavedTextKeyRef = useRef('')

  const quotesRef = useRef(undefined)
  quotesRef.current = quotes
  const textRef = useRef(text)
  textRef.current = text

  const noteTextEdit = useCallback(() => {
    draftEditSeqRef.current += 1
    textEditSeqRef.current += 1
    const pending = draftSends.get(chatKeyRef.current)
    if (pending) pending.textEdited = true
  }, [chatKeyRef])

  const syncSavedQuotes = useCallback((targetKey, list, { forceMemory = false } = {}) => {
    if (!targetKey) return
    const scopeId = draftScopeIdRef.current
    if (!forceMemory && scopeId && hasLocalDraftStorage()) {
      draftQuotesByChat.delete(targetKey)
      return
    }
    if (list.length > 0) {
      const baseSnapshot = (scopeId && hasLocalDraftStorage()) ? JSON.stringify(readDraftQuotes(scopeId, undefined, { observe: false })) : '[]'
      lruSet(draftQuotesByChat, targetKey, {
        quotes: list.map(item => ({ id: item.id, quote: item.quote, note: item.note ?? '' })),
        baseSnapshot,
      }, MAX_DRAFT_QUOTES)
    } else {
      draftQuotesByChat.delete(targetKey)
    }
  }, [draftScopeIdRef])

  const persistCurrentQuotes = useCallback((nextQuotes) => {
    const scopeId = draftScopeIdRef.current
    if (scopeId && hydratedChatRef.current === scopeId) {
      writeDraft({
        chatId: scopeId,
        part: sessionIdRef.current,
        text: textRef.current ?? '',
        quotes: nextQuotes,
        files: draftFilesOf(attachmentsRef.current ?? []),
      })
      syncSavedQuotes(chatKeyRef.current, nextQuotes, { forceMemory: !lastDraftPersisted })
      return
    }
    syncSavedQuotes(chatKeyRef.current, nextQuotes, { forceMemory: true })
  }, [draftScopeIdRef, sessionIdRef, attachmentsRef, chatKeyRef, syncSavedQuotes])

  const removeQuote = useCallback((id) => {
    draftEditSeqRef.current += 1
    textEditSeqRef.current += 1
    const next = (quotesRef.current ?? []).filter(item => item.id !== id)
    quotesRef.current = next
    persistCurrentQuotes(next)
    setQuotes(next)
  }, [persistCurrentQuotes])

  const updateQuoteNote = useCallback((id, note) => {
    draftEditSeqRef.current += 1
    textEditSeqRef.current += 1
    const next = (quotesRef.current ?? []).map(item => (item.id === id ? { ...item, note } : item))
    quotesRef.current = next
    persistCurrentQuotes(next)
    setQuotes(next)
  }, [persistCurrentQuotes])

  const insertQuote = useCallback((raw, annotation = '') => {
    const excerpt = String(raw ?? '').trim()
    if (excerpt === '') return false
    const note = String(annotation ?? '').trim()
    draftEditSeqRef.current += 1
    textEditSeqRef.current += 1
    const entry = { id: nextQuoteId(), quote: excerpt, note }
    const next = [...(quotesRef.current ?? []), entry]
    quotesRef.current = next
    persistCurrentQuotes(next)
    setQuotes(next)
    const focusComposer = () => {
      const node = field.current
      if (!node) return
      node.focus?.()
      const pos = (textRef.current ?? '').length
      node.setSelectionRange?.(pos, pos)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusComposer)
    else focusComposer()
    return true
  }, [field, persistCurrentQuotes])

  const persistCurrentDraft = useCallback(() => {
    const scopeId = draftScopeIdRef.current
    if (!scopeId || hydratedChatRef.current !== scopeId) return
    writeDraft({
      chatId: scopeId,
      part: sessionIdRef.current,
      text: textRef.current ?? '',
      quotes: quotesRef.current ?? [],
      files: draftFilesOf(attachmentsRef.current ?? []),
    })
  }, [draftScopeIdRef, sessionIdRef, attachmentsRef])

  const inputActions = useInput(field, textRef, setText, setCaret, noteTextEdit, insertQuote, persistCurrentDraft)
  useEffect(() => { setDeepViewInputActions(inputActions); return () => setDeepViewInputActions(undefined) }, [inputActions])
  useEffect(() => { setDeepViewDraftSnapshot(text, 'plain') }, [text, chatKey])
  useEffect(() => () => setDeepViewDraftSnapshot('', 'plain'), [])

  useEffect(() => {
    if (!insertQuoteRef) return undefined
    insertQuoteRef.current = insertQuote
    return () => { insertQuoteRef.current = undefined }
  }, [insertQuoteRef, insertQuote])

  useEffect(() => {
    if (!insertTextRef) return undefined
    insertTextRef.current = (value) => {
      const str = String(value ?? '')
      if (str === '') return false
      return inputActions.insertText(str, inputActions.captureInsertion())
    }
    return () => { insertTextRef.current = undefined }
  }, [insertTextRef, inputActions])

  useEffect(() => {
    if (!draftScopeId || !hasLocalDraftStorage()) {
      const savedQuotes = readSavedDraftQuotes(draftScopeId, chatKey)
      quotesRef.current = savedQuotes
      setQuotes(savedQuotes)
    }
  }, [chatKey, draftScopeId])

  useLayoutEffect(() => {
    const node = field.current
    if (!node) return
    if (!text) {
      if (node.style.height !== '') node.style.height = ''
      return
    }
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [field, text])

  // Restore saved draft text, staged quotes, and in-memory files once per chat/subagent scope.
  useEffect(() => {
    if (!draftScopeId || hydratedChatRef.current === draftScopeId) return
    const switching = hydratedChatRef.current !== null
    hydratedChatRef.current = draftScopeId
    hydratedTextEditSeqRef.current = textEditSeqRef.current
    const savedText = (switching || textRef.current === '') ? readSavedDraftText(draftScopeId) : ''
    const savedQuotes = (switching || (quotesRef.current ?? []).length === 0) ? readSavedDraftQuotes(draftScopeId, chatKeyRef.current) : []
    if (switching) {
      draftViewRef.current = {}
      abortAllUploads()
      for (const item of attachmentsRef.current ?? []) {
        if (item.previewUrl) {
          ownedUrlsRef.current.delete(item.previewUrl)
          if (!heldFailedUrls.has(item.previewUrl) && !inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
        }
      }
      attachmentsRef.current = []
      textRef.current = savedText
      quotesRef.current = savedQuotes
      skipNextSaveRef.current = true
      onSwitchChatRef?.current?.()
      setError(null)
      setText(savedText)
      setCaret(savedText.length)
      setQuotes(savedQuotes)
      const taken = takeDraft({ chatId: draftScopeId, part: sessionId, text: savedText, attached: 0 })
      const { next } = taken.files.length > 0 ? buildAttachmentEntries(taken.files) : { next: [] }
      attachmentsRef.current = next
      setAttachments(next)
      for (const item of next) startAttachmentUpload(item)
      return
    }
    if (savedText !== '' && textRef.current === '') {
      skipNextSaveRef.current = true
      textRef.current = savedText
      setText(savedText)
      setCaret(savedText.length)
    }
    if (savedQuotes.length > 0 && (quotesRef.current ?? []).length === 0) {
      skipNextSaveRef.current = true
      quotesRef.current = savedQuotes
      setQuotes(savedQuotes)
    }
    const taken = takeDraft({ chatId: draftScopeId, part: sessionId, text: textRef.current ?? '', attached: (attachmentsRef.current ?? []).length })
    if (taken.files.length > 0 && (attachmentsRef.current ?? []).length === 0) {
      const { next } = buildAttachmentEntries(taken.files)
      if (next.length > 0) {
        skipNextSaveRef.current = true
        attachmentsRef.current = next
        setAttachments(current => (current.length === 0 ? next : current))
        for (const item of next) startAttachmentUpload(item)
      }
    }
  }, [draftScopeId, sessionId, buildAttachmentEntries, abortAllUploads, startAttachmentUpload, attachmentsRef, chatKeyRef, ownedUrlsRef, setAttachments, setError, onSwitchChatRef])

  // Land rescued unsubmitted text from an externally cancelled/superseded question card into
  // the composer draft and persist it before clearing the rescue queue.
  useEffect(() => {
    if (disabled || !chatId || hydratedChatRef.current !== chatId || rescued === '') return
    const base = textRef.current
    const merged = mergeRescuedDraft(base, rescued)
    if (merged !== base) {
      noteTextEdit()
      textRef.current = merged
      skipNextSaveRef.current = true
      writeDraft({
        chatId,
        part: sessionId,
        text: merged,
        quotes: quotesRef.current ?? [],
        files: draftFilesOf(attachmentsRef.current ?? []),
      })
      setText(merged)
      setCaret(merged.length)
    }
    actions?.consumeRescuedDraft?.(chatId, sessionId, rescued)
  }, [chatId, sessionId, rescued, disabled, actions, noteTextEdit, attachmentsRef])

  // Keep unsent draft text & quotes (localStorage) and files (in-memory) synced across chat switches and rollovers.
  useEffect(() => {
    if (!draftScopeId || hydratedChatRef.current !== draftScopeId) return
    const files = draftFilesOf(attachments)
    const textKey = `${draftScopeId}\0${sessionId}\0${text}\0${JSON.stringify(quotes)}`
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false
      lastSavedTextKeyRef.current = textKey
      return
    }
    if (text === '' && quotes.length === 0 && lastSavedTextKeyRef.current === textKey) {
      keepDraftFiles({ chatId: draftScopeId, part: sessionId, files })
      return
    }
    lastSavedTextKeyRef.current = textKey
    writeDraft({ chatId: draftScopeId, part: sessionId, text, quotes, files })
    syncSavedQuotes(chatKeyRef.current, quotes, { forceMemory: !lastDraftPersisted })
  }, [draftScopeId, sessionId, text, quotes, attachments, syncSavedQuotes, chatKeyRef])

  const withdrawIntoComposer = useCallback((withdrawnText) => {
    const incoming = String(withdrawnText ?? '').trim()
    if (incoming === '') return
    noteTextEdit()
    const merged = mergeRescuedDraft(textRef.current ?? '', incoming)
    textRef.current = merged
    setText(merged)
    setCaret(merged.length)
    const focusEnd = () => {
      field.current?.focus?.({ preventScroll: true })
      field.current?.setSelectionRange?.(merged.length, merged.length)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusEnd)
    else focusEnd()
  }, [field, noteTextEdit])

  const withdrawFnRef = useRef(withdrawIntoComposer)
  withdrawFnRef.current = withdrawIntoComposer
  useEffect(() => {
    const handler = incoming => withdrawFnRef.current(incoming)
    liveWithdrawByChat.set(chatKey, handler)
    return () => {
      if (liveWithdrawByChat.get(chatKey) === handler) liveWithdrawByChat.delete(chatKey)
    }
  }, [chatKey])

  if (withdrawRef) withdrawRef.current = withdrawIntoComposer

  useEffect(() => {
    const live = {
      scopeId: () => draftScopeIdRef.current,
      isEmpty: () => (textRef.current ?? '') === ''
        && (quotesRef.current ?? []).length === 0
        && (attachmentsRef.current ?? []).length === 0,
      restoreFailed({ text: restoreText, quotes: restoreQuotes, items: restoreItems, draft: failedDraft, errMsg, pendingSend }) {
        // Always assign fresh IDs from this mounted instance's `seqRef` so a send that
        // started before a remount (A -> B -> A) never collides with newly added files.
        const rekeyedItems = restoreItems.map((item) => {
          const alreadyStaged = item.status === 'ready' && typeof item.stagedId === 'string' && item.stagedId !== ''
          return {
            ...item,
            id: `att-${++seqRef.current}`,
            ...(alreadyStaged ? {} : { status: 'ready', progress: 0, stagedId: null, uploadError: null }),
          }
        })
        for (const item of rekeyedItems) {
          if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
        }
        textRef.current = restoreText
        quotesRef.current = restoreQuotes
        attachmentsRef.current = rekeyedItems
        setText(restoreText)
        setCaret(restoreText.length)
        setQuotes(restoreQuotes)
        setAttachments(rekeyedItems)
        for (const item of rekeyedItems) {
          if (!(item.status === 'ready' && typeof item.stagedId === 'string' && item.stagedId !== '')) {
            startAttachmentUploadRef.current?.(item)
          }
        }
        const scopeId = draftScopeIdRef.current
        const restoredFiles = draftFilesOf(rekeyedItems)
        let restoredRev = null
        if (scopeId) {
          if (hydratedChatRef.current === scopeId) skipNextSaveRef.current = true
          restoredRev = persistRestoredDraftWithPending({
            scopeId,
            part: sessionIdRef.current,
            text: restoreText,
            quotes: restoreQuotes,
            files: restoredFiles,
            pendingSend,
          })
        }
        syncSavedQuotes(chatKey, restoreQuotes, { forceMemory: !scopeId || !lastDraftPersisted })
        lruSet(draftSends, chatKey, {
          ...failedDraft,
          chatKey,
          draftScopeId: scopeId,
          part: sessionIdRef.current,
          view: draftViewRef.current,
          editSeq: textEditSeqRef.current,
          textEdited: false,
          items: rekeyedItems,
          files: restoredFiles,
          draftRev: restoredRev,
          localEditId: scopeId ? readDraftLocalEditId(scopeId) : null,
        }, MAX_DRAFT_REVISIONS)
        setError(errMsg)
      },
      acknowledge(draft, { skipStorageWrite = false, byContentQuotes = false } = {}) {
        const sameView = draft.view === draftViewRef.current
        const prevPart = sessionIdRef.current
        const prevText = textRef.current
        const prevQuotes = quotesRef.current ?? []
        const current = attachmentsRef.current
        const next = withoutSentParts(current, draft.items, sameView ? (a, b) => a.id === b.id && a.file === b.file : sameDraftFile)
        const attachmentsChanged = next.length !== current.length
        for (const item of current) {
          if (next.includes(item)) continue
          abortUpload(item.id)
          if (!sameView && item.previewUrl && !draft.items.some(sent => sent.previewUrl === item.previewUrl)) {
            ownedUrlsRef.current.delete(item.previewUrl)
            revokeUrl(item.previewUrl)
          }
        }
        let textChanged = false
        if (!draft.textEdited && textRef.current === draft.rawText && textRef.current !== '') {
          textRef.current = ''
          setText('')
          setCaret(0)
          textChanged = true
        }
        const nextQuotes = withoutSentParts(prevQuotes, draft.quotes, byContentQuotes ? sameDraftQuoteContent : sameDraftQuote)
        const quotesChanged = nextQuotes.length !== prevQuotes.length
        quotesRef.current = nextQuotes
        attachmentsRef.current = next
        if (quotesChanged) setQuotes(nextQuotes)
        if (attachmentsChanged) setAttachments(next)
        const stateChanged = textChanged || quotesChanged || attachmentsChanged
        const scopeId = draftScopeIdRef.current
        if (stateChanged && scopeId && hydratedChatRef.current === scopeId) skipNextSaveRef.current = true
        if (skipStorageWrite) {
          if (scopeId) keepDraftFiles({ chatId: scopeId, part: prevPart, files: draftFilesOf(next) })
        } else if (scopeId) {
          applyConditionalDraftUpdate({
            chatId: scopeId,
            chatKey,
            part: prevPart,
            prevText,
            prevQuotes,
            nextPart: prevPart,
            nextText: textRef.current,
            nextQuotes,
            nextFiles: draftFilesOf(next),
            requestId: draft.request?.requestId ?? null,
            byContentQuotes,
            fallbackDraft: draft,
            syncQuotes: syncSavedQuotes,
          })
        } else {
          syncSavedQuotes(chatKey, nextQuotes, { forceMemory: true })
        }
      },
      matches: (submitted, options) => {
        const seqOk = submitted.view === draftViewRef.current && submitted.editSeq !== undefined
          ? textEditSeqRef.current === submitted.editSeq
          : textEditSeqRef.current === hydratedTextEditSeqRef.current
        return seqOk && sameSubmittedComposer(
          textRef.current,
          draftFilesOf(attachmentsRef.current ?? []),
          quotesRef.current ?? [],
          submitted,
          options,
        )
      },
      noteError: message => setError(message),
      syncFailed: () => onSyncFailedRef?.current?.(),
    }
    liveDraftsByChat.set(chatKey, live)
    return () => {
      if (liveDraftsByChat.get(chatKey) === live) liveDraftsByChat.delete(chatKey)
    }
  }, [chatKey, abortUpload, syncSavedQuotes, attachmentsRef, draftScopeIdRef, ownedUrlsRef, seqRef, sessionIdRef, setAttachments, setError, startAttachmentUploadRef, onSyncFailedRef])

  return {
    text,
    setText,
    textRef,
    caret,
    setCaret,
    quotes,
    setQuotes,
    quotesRef,
    draftEditSeqRef,
    textEditSeqRef,
    hydratedChatRef,
    draftViewRef,
    skipNextSaveRef,
    noteTextEdit,
    syncSavedQuotes,
    persistCurrentQuotes,
    removeQuote,
    updateQuoteNote,
    insertQuote,
    persistCurrentDraft,
    inputActions,
  }
}
