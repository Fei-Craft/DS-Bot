// Lazy async composer actions split out of eager composer-area.js so cold start
// skips failed-send retry, slash-command dispatch, session feedback, and /new-part
// orchestration until the user actually invokes one of those paths.
import { call } from '../../../ds-bot/src/client/api.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { mergeRescuedDraft } from '../../../ds-bot/src/client/question-draft.js'
import { DELIVERY_PHASE, classifyRpcFailure } from '../../../ds-bot/src/client/rpc-error.js'
import { lruSet } from '../../../ds-bot/src/shared/lru.js'

export async function retryFailedSendAction({
  entry,
  targetKey,
  onSend,
  removeFailedSend,
  setError,
  setFailedSends,
  rosterRef,
  mountedRef,
  chatKeyRef,
  ownedUrlsRef,
  helpers,
}) {
  const {
    attachmentLimitsOf,
    createSendRequestId,
    endFailedSendRetry,
    finishInFlightSend,
    getFailedSends,
    heldFailedUrls,
    inFlightUrls,
    notifyFailedSends,
    revokeUrl,
    trackInFlightSend,
    trackInFlightUrls,
    upsertFailedSend,
  } = helpers
  try {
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
    }
  } finally {
    endFailedSendRetry(targetKey, entry)
  }
}

export async function runClassicCommandAction({
  line,
  items = [],
  actions,
  originSessionId,
  originChatKey,
  mountedRef,
  sessionIdRef,
  chatKeyRef,
  classicControlsRef,
  setError,
  setCommandNotice,
  setClassicControls,
  stageAttachmentItems,
}) {
  const isStillActive = () => mountedRef.current
    && sessionIdRef.current === originSessionId
    && chatKeyRef.current === originChatKey
  setError(null)
  setCommandNotice(null)
  const prevPlanActive = Boolean(classicControlsRef.current?.plan?.active)
  try {
    const staged = items.length > 0 ? await stageAttachmentItems(items, actions) : null
    if (!isStillActive()) return false
    const extra = staged ? { images: staged.images, files: staged.files } : null
    const res = extra && (extra.images.length > 0 || extra.files.length > 0)
      ? await actions.runSessionCommand(originSessionId, line, extra)
      : await actions.runSessionCommand(originSessionId, line)
    if (!isStillActive()) return false
    if (res?.controls) {
      setClassicControls(res.controls)
    }
    if (res?.matched === false) {
      setError(t('Couldn’t run command'))
      return false
    }
    if (res?.result?.kind === 'error') {
      setError(res.result.text || t('Couldn’t run command'))
      return false
    }
    const planToggled = res?.controls?.plan !== undefined && Boolean(res.controls.plan.active) !== prevPlanActive
    if (res?.result?.text && !planToggled) {
      setCommandNotice(res.result.text)
    }
    return true
  } catch (failure) {
    if (isStillActive()) setError(failure?.message ?? t('Couldn’t run command'))
    return false
  }
}

export async function submitSessionFeedbackAction({
  category,
  noteText,
  originSessionId,
  actions,
  runClassicCommand,
  mountedRef,
  sessionIdRef,
  setSessionFeedbackBusy,
  setSessionFeedbackError,
  setSessionFeedbackOpen,
  setCommandNotice,
}) {
  try {
    if (typeof actions?.recordSessionFeedback === 'function') {
      await actions.recordSessionFeedback(originSessionId, { category, text: noteText })
    } else {
      const payload = [category ? `[${category}]` : '', noteText].filter(Boolean).join(' ')
      const ok = await runClassicCommand(`/feedback ${payload}`)
      if (!ok) throw new Error(t('Could not submit feedback'))
    }
    if (mountedRef.current && sessionIdRef.current === originSessionId) {
      setSessionFeedbackOpen(false)
      setCommandNotice(t('Feedback recorded'))
    }
  } catch (failure) {
    if (mountedRef.current && sessionIdRef.current === originSessionId) {
      setSessionFeedbackError(hostText(failure?.message ?? t('Could not submit feedback')))
    }
  } finally {
    if (mountedRef.current) setSessionFeedbackBusy(false)
  }
}

export async function executeNewPartAction({
  rawLine,
  stagedQuotes,
  items,
  originChatId,
  originChatKey,
  originSessionId,
  submitEditSeq,
  startDraftRev,
  rosterRef,
  mountedRef,
  chatKeyRef,
  draftEditSeqRef,
  submittingNewPartRef,
  actions,
  setComposerText,
  setError,
  draftRevision,
  writeDraft,
}) {
  try {
    const { matchNewPartEnter, submitNewPart } = await import('../../../ds-bot/src/client/new-part-model.js')
    const claim = await matchNewPartEnter(rosterRef.current, originSessionId, rawLine, {
      attachments: items.length,
      quotes: stagedQuotes.length,
    })
    if (claim === undefined) return false
    await submitNewPart({
      roster: rosterRef.current,
      sessionId: originSessionId,
      line: rawLine,
      attachments: items,
      quotes: stagedQuotes.length,
      actions,
    })
    const untouchedLive = mountedRef.current
      && chatKeyRef.current === originChatKey
      && draftEditSeqRef.current === submitEditSeq
    if (untouchedLive) {
      setComposerText('', { caret: 0 })
      if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
    } else if (originChatId && (draftRevision(originChatId) ?? 0) === startDraftRev) {
      writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
    }
    return true
  } catch (failure) {
    if (mountedRef.current && chatKeyRef.current === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    submittingNewPartRef.current = false
  }
}

export async function trySideCommandAction({
  rawValue,
  items,
  originChatId,
  originChatKey,
  originSessionId,
  submitEditSeq,
  startDraftRev,
  rosterRef,
  mountedRef,
  chatKeyRef,
  draftEditSeqRef,
  submittingSideRef,
  actions,
  setComposerText,
  setError,
  draftRevision,
  writeDraft,
}) {
  try {
    const { matchSideEnter, parseSideLine, submitSide } = await import('../../../ds-bot/src/client/side-model.js')
    const parsedSide = parseSideLine(rawValue)
    const claim = parsedSide !== null
      ? await matchSideEnter(rosterRef.current, originSessionId, rawValue, { attachments: items.length })
      : undefined
    if (claim !== undefined) {
      await submitSide({
        call: actions?.sideCall ?? call,
        roster: rosterRef.current,
        sessionId: originSessionId,
        args: parsedSide.args,
        attachments: items,
        open: sideChatId => actions?.openSideChat?.(originSessionId, sideChatId),
      })
      const untouchedLive = mountedRef.current
        && chatKeyRef.current === originChatKey
        && draftEditSeqRef.current === submitEditSeq
      if (untouchedLive) {
        setComposerText('', { caret: 0 })
        if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
      } else if (originChatId && (draftRevision(originChatId) ?? 0) === startDraftRev) {
        writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
      }
      return true
    }
    return false
  } catch (failure) {
    if (mountedRef.current && chatKeyRef.current === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    submittingSideRef.current = false
  }
}

export async function tryClassicSubmitCommandAction({
  rawValue,
  items,
  originChatId,
  originChatKey,
  originSessionId,
  actions,
  runningCommandForRef,
  commandsLoadedForRef,
  classicCommandsRef,
  ensureClassicCommands,
  resolveClassicCommand,
  mountedRef,
  chatKeyRef,
  draftEditSeqRef,
  ownedUrlsRef,
  attachmentsRef,
  setComposerText,
  setAttachments,
  openModelPicker,
  openFilePicker,
  openPermissionPicker,
  openSessionFeedback,
  runClassicCommand,
  draftRevision,
  writeDraft,
  revokeUrl,
}) {
  const match = /^\/([^\s]+)/u.exec(rawValue)
  const rawToken = match?.[1] ?? ''
  const rest = match ? rawValue.slice(match[0].length) : ''
  const hasArgs = rest.trim() !== ''
  const lowerToken = rawToken.toLowerCase()
  if (rawToken === '') return false
  if (!hasArgs && items.length === 0) {
    const clearDraft = () => {
      setComposerText('', { caret: 0 })
      if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
    }
    if (lowerToken === 'model' || rawToken === '模型') {
      clearDraft()
      openModelPicker()
      return true
    }
    if (lowerToken === 'file' || rawToken === '文件') {
      clearDraft()
      openFilePicker()
      return true
    }
    if (lowerToken === 'files' && typeof actions?.openFiles === 'function') {
      clearDraft()
      actions.openFiles()
      return true
    }
    if (lowerToken === 'terminal' && actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function') {
      clearDraft()
      actions.newTerminal()
      return true
    }
    if (lowerToken === 'shortcuts' && typeof actions?.openShortcuts === 'function') {
      clearDraft()
      actions.openShortcuts()
      return true
    }
  }
  if (typeof actions?.runSessionCommand !== 'function') return false
  if (runningCommandForRef.current === originChatKey) return true
  runningCommandForRef.current = originChatKey
  let fellThrough = false
  try {
    const submitEditSeq = draftEditSeqRef.current
    const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
    const commands = commandsLoadedForRef.current === originSessionId
      ? classicCommandsRef.current
      : await ensureClassicCommands()
    const resolved = resolveClassicCommand(rawToken, commands)
    if (resolved) {
      if (!hasArgs && items.length === 0 && resolved.name === 'permission') {
        setComposerText('', { caret: 0 })
        if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
        openPermissionPicker()
        return true
      }
      if (!hasArgs && items.length === 0 && resolved.name === 'feedback') {
        setComposerText('', { caret: 0 })
        if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
        openSessionFeedback()
        return true
      }
      const canonicalLine = `/${resolved.name}${rest}`
      const ok = await runClassicCommand(canonicalLine, items)
      if (ok) {
        const untouchedLive = mountedRef.current
          && chatKeyRef.current === originChatKey
          && draftEditSeqRef.current === submitEditSeq
        if (untouchedLive) {
          for (const item of items) {
            if (item.previewUrl) {
              ownedUrlsRef.current.delete(item.previewUrl)
              revokeUrl(item.previewUrl)
            }
          }
          attachmentsRef.current = []
          setComposerText('', { caret: 0 })
          setAttachments([])
          if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
        } else if (originChatId && (draftRevision(originChatId) ?? 0) === startDraftRev) {
          writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
        }
      }
      return true
    }
    if (!mountedRef.current || chatKeyRef.current !== originChatKey || draftEditSeqRef.current !== submitEditSeq) {
      return true
    }
    fellThrough = true
  } finally {
    if (runningCommandForRef.current === originChatKey) runningCommandForRef.current = null
  }
  return !fellThrough
}

export function handleSubmitFailureAction({
  failure,
  request,
  requestId,
  originChatKey,
  originDraftId,
  items,
  files,
  rawText,
  rawValue,
  value,
  stagedQuotes,
  draft,
  mode,
  sentAt,
  isLive,
  liveRollover,
  uploadResultsRef,
  ownedUrlsRef,
  seqRef,
  quotesRef,
  attachmentsRef,
  chatKeyRef,
  draftScopeIdRef,
  setComposerText,
  setQuotes,
  setAttachments,
  setError,
  pushFailedSend,
  persistRestoredFailedDraft,
  helpers,
}) {
  const {
    createSendRequestId,
    draftFilesOf,
    finishInFlightSend,
    heldFailedUrls,
    inFlightUrls,
    liveDraftsByChat,
    nextFailedSendSeq,
    readDraftSnapshot,
    revokeUrl,
  } = helpers
  const effectiveRequestId = typeof failure?.details?.requestId === 'string' && failure.details.requestId.trim() !== ''
    ? failure.details.requestId.trim()
    : request.requestId
  const { confirmed } = finishInFlightSend(originChatKey, requestId, {
    succeeded: false,
    confirmedRequestId: effectiveRequestId,
    unconfirm: failure?.code === 'bot/unavailable',
  })
  if (confirmed) {
    // Durable session/room SSE receipt already confirmed delivery before the unary RPC
    // dropped: composer is already cleared, just release unused attachment previews.
    for (const item of items) {
      if (!item.previewUrl) continue
      ownedUrlsRef.current.delete(item.previewUrl)
      if (!heldFailedUrls.has(item.previewUrl) && !inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
    }
    return
  }
  const errMsg = hostText(failure?.message ?? String(failure))
  const { code: errCode, transport: isTransport, phase: failurePhase, aborted } = classifyRpcFailure(failure)
  const phase = request.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    ? DELIVERY_PHASE.DELIVERED_UNKNOWN
    : failurePhase
  if (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
  const keepInFailedBar = !aborted && (
    isTransport
    || (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN && errCode !== 'bot/unavailable')
  )
  const failedItems = items.map((item) => {
    const settled = uploadResultsRef.current.get(item.id)
    uploadResultsRef.current.delete(item.id)
    if (settled) return { ...item, ...settled }
    if (item.status === 'uploading') {
      return { ...item, status: 'error', progress: 0, stagedId: null, uploadError: errMsg }
    }
    return { ...item }
  })
  const pendingSendMeta = (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN || errCode === 'bot/error')
    ? {
        requestId: effectiveRequestId,
        phase,
        ...(mode ? { mode } : {}),
        ...(files.length > 0 ? { attachmentCount: files.length } : {}),
      }
    : null
  const live = liveDraftsByChat.get(originChatKey)
  if (!keepInFailedBar) {
    if (live?.isEmpty?.()) {
      // Transfer previewUrl ownership from this submit's instance before restoring into
      // `live` (which may be a remounted instance; same instance re-adds immediately).
      for (const item of failedItems) {
        if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
      }
      live.restoreFailed({
        text: rawText,
        quotes: stagedQuotes,
        items: failedItems,
        draft: { ...draft, files: draftFilesOf(failedItems) },
        errMsg,
        pendingSend: pendingSendMeta,
      })
      return
    }
    if (!isLive() && liveRollover()) {
      const rekeyedItems = failedItems.map(item => ({ ...item, id: `att-${++seqRef.current}` }))
      for (const item of rekeyedItems) if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
      quotesRef.current = stagedQuotes
      attachmentsRef.current = rekeyedItems
      setComposerText(rawText, { caret: rawText.length })
      setQuotes(stagedQuotes)
      setAttachments(rekeyedItems)
      persistRestoredFailedDraft({
        targetChatKey: chatKeyRef.current,
        scopeId: draftScopeIdRef.current,
        restoreText: rawText,
        restoreQuotes: stagedQuotes,
        rekeyedItems,
        failedDraft: draft,
        pendingSend: pendingSendMeta,
        errMsg,
      })
      return
    }
  }
  for (const item of failedItems) {
    if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
  }
  const failedEntry = {
    id: `fail-${nextFailedSendSeq()}-${createSendRequestId().slice(0, 8)}`,
    request,
    requestId: effectiveRequestId,
    text: value,
    rawText: rawValue,
    quotes: stagedQuotes.map(item => ({ quote: item.quote, note: item.note ?? '' })),
    items: failedItems,
    ...(mode ? { mode } : {}),
    error: errMsg,
    ...(errCode ? { code: errCode } : {}),
    phase,
    transport: isTransport,
    time: sentAt,
  }
  const hasSerializableCopy = value.trim() !== '' || rawValue.trim() !== '' || stagedQuotes.length > 0
  const persistedFailed = pushFailedSend(originChatKey, failedEntry)
  if (!persistedFailed && hasSerializableCopy && live?.isEmpty?.()) {
    // When `ds-bot:failed-sends` cannot persist, keep the in-memory failed entry & reload
    // guard AND restore the draft into the empty composer only when no other window has
    // saved a newer draft to `ds-bot:drafts`, so we never clobber another window's draft.
    const diskDraft = originDraftId ? readDraftSnapshot(originDraftId) : null
    if (!diskDraft) {
      live.restoreFailed({
        text: rawText,
        quotes: stagedQuotes,
        items: failedItems,
        draft: { ...draft, files: draftFilesOf(failedItems) },
        errMsg,
        pendingSend: pendingSendMeta,
      })
    }
  }
}

export function restoreFailedSendAction({
  entry,
  chatKeyRef,
  draftScopeIdRef,
  attachmentsRef,
  restoredFailedSnapshotsRef,
  quotesRef,
  textRef,
  sessionIdRef,
  rosterRef,
  skipNextSaveRef,
  draftEditSeqRef,
  draftViewRef,
  textEditSeqRef,
  ownedUrlsRef,
  seqRef,
  inputBridgeRef,
  setError,
  setFailedSends,
  setComposerText,
  setQuotes,
  setAttachments,
  noteTextEdit,
  persistCurrentQuotes,
  startAttachmentUpload,
  helpers,
}) {
  const {
    attachmentLimitsOf,
    deleteFailedSend,
    draftFilesOf,
    draftSends,
    getFailedSends,
    heldFailedUrls,
    hydrateDraftQuotes,
    isLastDraftPersisted,
    maxDraftRevisions,
    notifyFailedSends,
    readDraftLocalEditId,
    sameDraftQuotesByContent,
    stagedByteCost,
    writeDraft,
  } = helpers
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
        const entryPhase = entry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN || entry.request?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
          ? DELIVERY_PHASE.DELIVERED_UNKNOWN
          : (entry.code === 'bot/error' ? DELIVERY_PHASE.NOT_DELIVERED : null)
        const pendingMeta = prevSnap.canKeepIdentity && entryPhase !== null && entry.request?.requestId
          ? {
              requestId: entry.request.requestId,
              phase: entryPhase,
              ...(entry.mode ? { mode: entry.mode } : {}),
              ...(incomingItems.length > 0 ? { attachmentCount: incomingItems.length } : {}),
            }
          : undefined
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

  if (incomingItems.length > 0) {
    const limits = attachmentLimitsOf(rosterRef.current)
    const usedCost = currentItems.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    const addCost = incomingItems.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    if (usedCost + addCost > limits.maxBatchBytes) {
      setError(t('File too large (max {size})', { size: fileSizeText(limits.maxBatchBytes) }))
      return
    }
    const totalImages = currentItems.filter(i => i.isImage).length + incomingItems.filter(i => i.isImage).length
    if (limits.maxImagesPerMessage !== null && totalImages > limits.maxImagesPerMessage) {
      setError(t('Too many images (max {count})', { count: limits.maxImagesPerMessage }))
      return
    }
    const totalImageBytes = [...currentItems, ...incomingItems].reduce((sum, item) => sum + (item.isImage && Number.isFinite(item.size) ? item.size : 0), 0)
    if (limits.maxMessageImageBytes !== null && totalImageBytes > limits.maxMessageImageBytes) {
      setError(t('Images too large (max {size} total)', { size: fileSizeText(limits.maxMessageImageBytes) }))
      return
    }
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
  const restoreEntryPhase = entry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN || entry.request?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    ? DELIVERY_PHASE.DELIVERED_UNKNOWN
    : (entry.code === 'bot/error' ? DELIVERY_PHASE.NOT_DELIVERED : null)
  const pendingMeta = canKeepIdentity && restoreEntryPhase !== null && entry.request?.requestId
    ? {
        requestId: entry.request.requestId,
        phase: restoreEntryPhase,
        ...(entry.mode ? { mode: entry.mode } : {}),
        ...(incomingItems.length > 0 ? { attachmentCount: incomingItems.length } : {}),
      }
    : undefined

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
        setComposerText(nextText, { caret: nextText.length })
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
          }, maxDraftRevisions)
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
  setComposerText(nextText, { caret: nextText.length })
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
    }, maxDraftRevisions)
  }
  restoredFailedSnapshotsRef.current.delete(entry.id)
  deleteFailedSend(targetKey, entry.id)
  setFailedSends(getFailedSends(targetKey))
  notifyFailedSends(targetKey)
  setError(null)
  const focusEnd = () => {
    inputBridgeRef.current?.focus?.({ preventScroll: true })
    inputBridgeRef.current?.setSelectionRange?.(nextText.length, nextText.length)
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusEnd)
  else focusEnd()
}
