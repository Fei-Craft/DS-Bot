// Composer failed-send recovery hook: retry, restore, dismiss, and storage subscription.
import { useCallback, useEffect, useRef, useState } from 'react'
import { readDraftLocalEditId } from '../../../ds-bot/src/client/draft-keep.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { lruSet } from '../../../ds-bot/src/client/lru.js'
import { mergeRescuedDraft } from '../../../ds-bot/src/client/question-draft.js'
import { DELIVERY_PHASE, classifyRpcFailure } from '../../../ds-bot/src/client/rpc-error.js'
import {
  beginFailedSendRetry,
  createSendRequestId,
  deleteFailedSend,
  endFailedSendRetry,
  finishInFlightSend,
  getFailedSends,
  heldFailedUrls,
  inFlightUrls,
  notifyFailedSends,
  revokeUrl,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
  upsertFailedSend,
} from './failed-send-bar.js'
import {
  MAX_DRAFT_REVISIONS,
  draftFilesOf,
  draftSends,
  hydrateDraftQuotes,
  isLastDraftPersisted,
  liveDraftsByChat,
  sameDraftQuotesByContent,
  writeDraft,
} from './composer-draft-store.js'
import { attachmentLimitsOf, stagedByteCost } from './composer-attachments.js'

function resolvePendingMeta(entry, canKeepIdentity, incomingCount) {
  const entryPhase = entry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN || entry.request?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    ? DELIVERY_PHASE.DELIVERED_UNKNOWN
    : (entry.code === 'bot/error' ? DELIVERY_PHASE.NOT_DELIVERED : null)
  if (!canKeepIdentity || entryPhase === null || !entry.request?.requestId) return undefined
  return {
    requestId: entry.request.requestId,
    phase: entryPhase,
    ...(entry.mode ? { mode: entry.mode } : {}),
    ...(incomingCount > 0 ? { attachmentCount: incomingCount } : {}),
  }
}

function validateRestoreLimits(currentItems, incomingItems, limits) {
  if (incomingItems.length === 0) return null
  const usedCost = currentItems.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
  const addCost = incomingItems.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
  if (usedCost + addCost > limits.maxBatchBytes) {
    return t('File too large (max {size})', { size: fileSizeText(limits.maxBatchBytes) })
  }
  const totalImages = currentItems.filter(i => i.isImage).length + incomingItems.filter(i => i.isImage).length
  if (limits.maxImagesPerMessage !== null && totalImages > limits.maxImagesPerMessage) {
    return t('Too many images (max {count})', { count: limits.maxImagesPerMessage })
  }
  const totalImageBytes = [...currentItems, ...incomingItems].reduce(
    (sum, item) => sum + (item.isImage && Number.isFinite(item.size) ? item.size : 0),
    0,
  )
  if (limits.maxMessageImageBytes !== null && totalImageBytes > limits.maxMessageImageBytes) {
    return t('Images too large (max {size} total)', { size: fileSizeText(limits.maxMessageImageBytes) })
  }
  return null
}

export function useComposerFailedSends({
  chatKey,
  disabled,
  onSend,
  field,
  mountedRef,
  chatKeyRef,
  draftScopeIdRef,
  sessionIdRef,
  rosterRef,
  drafts,
  attachmentsState,
  setError,
}) {
  const {
    textRef,
    setText,
    setCaret,
    quotesRef,
    setQuotes,
    draftEditSeqRef,
    textEditSeqRef,
    draftViewRef,
    skipNextSaveRef,
    noteTextEdit,
    persistCurrentQuotes,
  } = drafts

  const {
    attachmentsRef,
    setAttachments,
    seqRef,
    ownedUrlsRef,
    startAttachmentUpload,
  } = attachmentsState

  const [failedSends, setFailedSends] = useState(() => getFailedSends(chatKey))
  const restoredFailedSnapshotsRef = useRef(undefined)
  if (restoredFailedSnapshotsRef.current === undefined) restoredFailedSnapshotsRef.current = new Map()

  useEffect(() => {
    restoredFailedSnapshotsRef.current.clear()
    setFailedSends(getFailedSends(chatKey))
  }, [chatKey])

  useEffect(() => subscribeFailedSends((changedKey) => {
    if (!mountedRef.current) return
    if (changedKey === null || changedKey === chatKeyRef.current) {
      setFailedSends(getFailedSends(chatKeyRef.current))
    }
  }), [mountedRef, chatKeyRef])

  const syncFailedForCurrentChat = useCallback(() => {
    setFailedSends(getFailedSends(chatKeyRef.current))
  }, [chatKeyRef])

  const pushFailedSend = useCallback((targetKey, entry) => {
    trackFailedUrls(entry.items, true)
    const persisted = upsertFailedSend(targetKey, entry, { create: true })
    const next = getFailedSends(targetKey)
    if (mountedRef.current && chatKeyRef.current === targetKey) setFailedSends(next)
    else liveDraftsByChat.get(targetKey)?.syncFailed?.()
    notifyFailedSends(targetKey)
    return persisted
  }, [mountedRef, chatKeyRef])

  const removeFailedSend = useCallback((entryId, { revoke = false, keepOwned = false, targetKey = chatKeyRef.current } = {}) => {
    const current = getFailedSends(targetKey)
    const removed = current.find(item => item.id === entryId)
    restoredFailedSnapshotsRef.current.delete(entryId)
    const persistedDelete = deleteFailedSend(targetKey, entryId)
    const next = getFailedSends(targetKey)
    if (removed) {
      trackFailedUrls(removed.items, false)
      for (const item of removed.items ?? []) {
        if (!item?.previewUrl) continue
        if (revoke) {
          ownedUrlsRef.current.delete(item.previewUrl)
          revokeUrl(item.previewUrl)
        } else if (!keepOwned) {
          ownedUrlsRef.current.delete(item.previewUrl)
        }
      }
    }
    if (mountedRef.current && chatKeyRef.current === targetKey) {
      setFailedSends(next)
      if (!persistedDelete && revoke) setError(t('Could not save. Try again.'))
    }
    notifyFailedSends(targetKey)
  }, [mountedRef, chatKeyRef, ownedUrlsRef, setError])

  const retryFailedSend = useCallback(async (entry) => {
    const targetKey = chatKeyRef.current
    const missingAtt = (entry?.items?.length ?? 0) === 0 && Number.isInteger(entry?.missingAttachments) && entry.missingAttachments > 0
      ? entry.missingAttachments
      : 0
    if (disabled || missingAtt > 0 || !beginFailedSendRetry(targetKey, entry)) return
    const retryRequestId = typeof entry.request?.requestId === 'string' && entry.request.requestId.trim() !== ''
      ? entry.request.requestId.trim()
      : (typeof entry.requestId === 'string' && entry.requestId.trim() !== ''
        ? entry.requestId.trim()
        : createSendRequestId())
    const retryRequest = entry.request ?? { requestId: retryRequestId }
    if (retryRequest.requestId !== retryRequestId) retryRequest.requestId = retryRequestId
    setError(null)
    trackInFlightUrls(entry.items, true)
    trackInFlightSend(targetKey, {
      requestId: retryRequest.requestId,
      text: entry.text,
      items: entry.items,
      time: entry.time ?? Date.now(),
      failedEntryId: entry.id,
    })
    try {
      const retryOptions = {
        request: retryRequest,
        requestId: retryRequest.requestId,
        ...(entry.mode ? { mode: entry.mode } : {}),
        limits: attachmentLimitsOf(rosterRef.current),
      }
      await onSend(entry.text, entry.items, retryOptions)
      finishInFlightSend(targetKey, retryRequest.requestId, { succeeded: true })
      trackInFlightUrls(entry.items, false)
      removeFailedSend(entry.id, { revoke: false, targetKey })
    } catch (failure) {
      trackInFlightUrls(entry.items, false)
      const effectiveRequestId = typeof failure?.details?.requestId === 'string' && failure.details.requestId.trim() !== ''
        ? failure.details.requestId.trim()
        : retryRequest.requestId
      retryRequest.requestId = effectiveRequestId
      const { confirmed } = finishInFlightSend(targetKey, retryRequestId, {
        succeeded: false,
        confirmedRequestId: effectiveRequestId,
        unconfirm: failure?.code === 'bot/unavailable',
      })
      if (confirmed) {
        removeFailedSend(entry.id, { revoke: true, targetKey })
        for (const item of entry.items ?? []) {
          if (!item?.previewUrl) continue
          ownedUrlsRef.current.delete(item.previewUrl)
          if (!heldFailedUrls.has(item.previewUrl) && !inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
        }
        return
      }
      const msg = hostText(failure?.message ?? String(failure))
      const { code: errCode, transport: isTransport, phase: failurePhase } = classifyRpcFailure(failure)
      const phase = retryRequest.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
        ? DELIVERY_PHASE.DELIVERED_UNKNOWN
        : failurePhase
      if (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) retryRequest.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
      const currentList = getFailedSends(targetKey)
      const existing = currentList.find(item => item.id === entry.id)
      if (!existing) return
      const updated = {
        ...existing,
        request: retryRequest,
        requestId: effectiveRequestId,
        error: msg,
        ...(errCode ? { code: errCode } : { code: undefined }),
        // Never downgrade an earlier `delivered-unknown` send to `not-delivered` when a
        // subsequent retry fails before reaching the host (e.g. re-uploading after bot/stale).
        phase: existing.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? DELIVERY_PHASE.DELIVERED_UNKNOWN : phase,
        transport: isTransport,
      }
      upsertFailedSend(targetKey, updated, { create: false })
      if (mountedRef.current && chatKeyRef.current === targetKey) setFailedSends(getFailedSends(targetKey))
      notifyFailedSends(targetKey)
    } finally {
      endFailedSendRetry(targetKey, entry)
    }
  }, [disabled, onSend, removeFailedSend, chatKeyRef, mountedRef, ownedUrlsRef, rosterRef, setError])

  const restoreFailedSend = useCallback((entry) => {
    const targetKey = chatKeyRef.current
    const scopeId = draftScopeIdRef.current
    const currentItems = attachmentsRef.current ?? []
    const incomingItems = entry.items ?? []
    const missingAtt = incomingItems.length === 0 && Number.isInteger(entry.missingAttachments) && entry.missingAttachments > 0
      ? entry.missingAttachments
      : 0
    const hasSerializableSource = String(entry.text ?? '').trim() !== ''
      || String(entry.rawText ?? '').trim() !== ''
      || (Array.isArray(entry.quotes) && entry.quotes.length > 0)

    // If an earlier Restore kept the entry in FailedSendBar because `STORAGE.drafts` refused
    // writes, clicking Restore again retries persisting ONLY if the composer STILL holds the
    // exact restored snapshot (never retiring the source or attaching old requestId to a new draft,
    // handling empty-text pure-quote drafts cleanly, and never setting dangling `skipNextSaveRef`).
    const prevSnap = restoredFailedSnapshotsRef.current.get(entry.id)
    if (prevSnap) {
      const currentQuotes = quotesRef.current ?? []
      const snapMatches = (textRef.current ?? '') === prevSnap.text
        && sameDraftQuotesByContent(currentQuotes, prevSnap.quotes)
        && currentItems.length === prevSnap.itemsCount
      if (snapMatches) {
        if (scopeId) {
          const pendingMeta = resolvePendingMeta(entry, prevSnap.canKeepIdentity, incomingItems.length)
          writeDraft({
            chatId: scopeId,
            part: sessionIdRef.current,
            text: textRef.current ?? '',
            quotes: currentQuotes,
            files: draftFilesOf(currentItems),
            ...(pendingMeta ? { pendingSend: pendingMeta } : {}),
          })
          if (!isLastDraftPersisted()) {
            setError(t('Could not save draft — kept in failed sends.'))
            return
          }
        }
        restoredFailedSnapshotsRef.current.delete(entry.id)
        deleteFailedSend(targetKey, entry.id)
        setFailedSends(getFailedSends(targetKey))
        notifyFailedSends(targetKey)
        setError(null)
        return
      }
      // User edited or replaced the composer draft since the failed restore: forget the stale
      // snapshot and fall through to normal non-destructive restore (merging without old requestId).
      restoredFailedSnapshotsRef.current.delete(entry.id)
    }

    const limitError = validateRestoreLimits(currentItems, incomingItems, attachmentLimitsOf(rosterRef.current))
    if (limitError) {
      setError(limitError)
      return
    }

    const composerWasEmpty = (textRef.current ?? '').trim() === ''
      && (quotesRef.current ?? []).length === 0
      && currentItems.length === 0
    // Restore structured quote chips when the composer body is empty; if the user already
    // typed body text, append the serialized failed message intact so quote+body stay ordered.
    const hasStructuredQuotes = Array.isArray(entry.quotes) && entry.quotes.length > 0 && (textRef.current ?? '').trim() === ''
    const restoreBody = hasStructuredQuotes ? (entry.rawText ?? '') : (entry.text ?? '')
    const nextText = restoreBody ? mergeRescuedDraft(textRef.current ?? '', restoreBody) : (textRef.current ?? '')
    const restoredQuotes = hasStructuredQuotes ? hydrateDraftQuotes(entry.quotes) : []
    const nextQuotes = restoredQuotes.length > 0 ? [...(quotesRef.current ?? []), ...restoredQuotes] : (quotesRef.current ?? [])
    const canKeepIdentity = Boolean(entry.request) && missingAtt === 0 && composerWasEmpty
    const pendingMeta = resolvePendingMeta(entry, canKeepIdentity, incomingItems.length)

    // Persist the destination composer draft BEFORE retiring the source failed-send record.
    // If `STORAGE.drafts` refuses writes, keep the durable source entry in `STORAGE.failedSends`
    // so reloading never loses the user's only disk copy.
    const willChangeReactState = nextText !== (textRef.current ?? '') || restoredQuotes.length > 0 || incomingItems.length > 0
    if (scopeId && hasSerializableSource) {
      const provisionalFiles = draftFilesOf(incomingItems.length > 0 ? [...currentItems, ...incomingItems] : currentItems)
      writeDraft({
        chatId: scopeId,
        part: sessionIdRef.current,
        text: nextText,
        quotes: nextQuotes,
        files: provisionalFiles,
        ...(pendingMeta ? { pendingSend: pendingMeta } : {}),
      })
      if (!isLastDraftPersisted()) {
        if (incomingItems.length === 0) {
          const textOrQuotesChanged = nextText !== (textRef.current ?? '') || restoredQuotes.length > 0
          if (textOrQuotesChanged) skipNextSaveRef.current = true
          if (nextText !== textRef.current) noteTextEdit()
          else draftEditSeqRef.current += 1
          textRef.current = nextText
          setText(nextText)
          setCaret(nextText.length)
          if (restoredQuotes.length > 0) {
            quotesRef.current = nextQuotes
            persistCurrentQuotes(nextQuotes)
            setQuotes(nextQuotes)
          }
          if (canKeepIdentity) {
            lruSet(draftSends, targetKey, {
              chatKey: targetKey,
              draftScopeId: scopeId,
              part: sessionIdRef.current,
              view: draftViewRef.current,
              editSeq: textEditSeqRef.current,
              localEditId: scopeId ? readDraftLocalEditId(scopeId) : null,
              text: entry.text,
              rawText: hasStructuredQuotes ? (entry.rawText ?? '') : (entry.text ?? ''),
              textEdited: false,
              quotes: restoredQuotes,
              items: [],
              files: [],
              request: entry.request,
              mode: entry.mode,
            }, MAX_DRAFT_REVISIONS)
          }
          restoredFailedSnapshotsRef.current.set(entry.id, {
            text: nextText,
            quotes: nextQuotes.map(q => ({ quote: q.quote, note: q.note ?? '' })),
            itemsCount: currentItems.length,
            canKeepIdentity,
          })
        }
        setError(t('Could not save draft — kept in failed sends.'))
        return
      }
      if (willChangeReactState) skipNextSaveRef.current = true
    }

    if (nextText !== textRef.current) noteTextEdit()
    else draftEditSeqRef.current += 1
    textRef.current = nextText
    setText(nextText)
    setCaret(nextText.length)
    if (restoredQuotes.length > 0) {
      quotesRef.current = nextQuotes
      persistCurrentQuotes(nextQuotes)
      setQuotes(nextQuotes)
    }
    let rekeyed = []
    if (incomingItems.length > 0) {
      rekeyed = incomingItems.map((item) => {
        if (item?.previewUrl) {
          heldFailedUrls.delete(item.previewUrl)
          ownedUrlsRef.current.add(item.previewUrl)
        }
        seqRef.current += 1
        const alreadyStaged = item.status === 'ready' && typeof item.stagedId === 'string' && item.stagedId !== ''
        return {
          ...item,
          id: `att-${seqRef.current}`,
          ...(alreadyStaged || item.status !== 'uploading' ? {} : { status: 'ready', progress: 0, stagedId: null, uploadError: null }),
        }
      })
      setAttachments((current) => {
        const next = [...current, ...rekeyed]
        attachmentsRef.current = next
        return next
      })
      for (const item of rekeyed) {
        if (!(item.status === 'ready' && typeof item.stagedId === 'string' && item.stagedId !== '')) {
          startAttachmentUpload(item)
        }
      }
    }
    if (scopeId && !hasSerializableSource) {
      const nextFiles = draftFilesOf(rekeyed.length > 0 ? [...currentItems, ...rekeyed] : currentItems)
      skipNextSaveRef.current = true
      writeDraft({
        chatId: scopeId,
        part: sessionIdRef.current,
        text: nextText,
        quotes: nextQuotes,
        files: nextFiles,
        ...(pendingMeta ? { pendingSend: pendingMeta } : {}),
      })
    }
    if (canKeepIdentity) {
      const restoredFiles = draftFilesOf(rekeyed)
      lruSet(draftSends, targetKey, {
        chatKey: targetKey,
        draftScopeId: scopeId,
        part: sessionIdRef.current,
        view: draftViewRef.current,
        editSeq: textEditSeqRef.current,
        localEditId: scopeId ? readDraftLocalEditId(scopeId) : null,
        text: entry.text,
        rawText: hasStructuredQuotes ? (entry.rawText ?? '') : (entry.text ?? ''),
        textEdited: false,
        quotes: restoredQuotes,
        items: rekeyed,
        files: restoredFiles,
        request: entry.request,
        mode: entry.mode,
      }, MAX_DRAFT_REVISIONS)
    }
    restoredFailedSnapshotsRef.current.delete(entry.id)
    deleteFailedSend(targetKey, entry.id)
    setFailedSends(getFailedSends(targetKey))
    notifyFailedSends(targetKey)
    setError(null)
    const focusEnd = () => {
      field.current?.focus?.({ preventScroll: true })
      field.current?.setSelectionRange?.(nextText.length, nextText.length)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusEnd)
    else focusEnd()
  }, [
    chatKeyRef,
    draftScopeIdRef,
    attachmentsRef,
    quotesRef,
    textRef,
    sessionIdRef,
    rosterRef,
    draftViewRef,
    draftEditSeqRef,
    textEditSeqRef,
    skipNextSaveRef,
    ownedUrlsRef,
    seqRef,
    setText,
    setCaret,
    setQuotes,
    setAttachments,
    setError,
    field,
    startAttachmentUpload,
    persistCurrentQuotes,
    noteTextEdit,
  ])

  return {
    failedSends,
    syncFailedForCurrentChat,
    pushFailedSend,
    removeFailedSend,
    retryFailedSend,
    restoreFailedSend,
  }
}
