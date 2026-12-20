// Modular, flat composer submission pipeline: /side, /new-part, Bot bare slash,
// Classic slash commands, idempotent send dispatch, and failed-send recovery routing.
import { call } from '../../../ds-bot/src/client/api.js'
import {
  readDraftLocalEditId,
  readDraftPendingSend,
  readDraftRev,
  readDraftSnapshot,
} from '../../../ds-bot/src/client/draft-keep.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { lruSet } from '../../../ds-bot/src/client/lru.js'
import { parseNewPartLine } from '../../../ds-bot/src/shared/new-part-syntax.js'
import { DELIVERY_PHASE, classifyRpcFailure } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId } from '../../../ds-bot/src/client/send-request.js'
import { composeQuotedMessage } from '../../../ds-bot/src/client/text-annotation.js'
import { loadComposerMenus, resolveClassicCommand } from './composer-menus.js'
import {
  createSendRequestId,
  finishInFlightSend,
  heldFailedUrls,
  inFlightUrls,
  retireFailedSendsByRequestId,
  revokeUrl,
  trackInFlightSend,
  trackInFlightUrls,
} from './failed-send-bar.js'
import {
  MAX_DRAFT_REVISIONS,
  applyConditionalDraftUpdate,
  draftFilesOf,
  draftRevision,
  draftSends,
  isLastDraftPersisted,
  liveDraftsByChat,
  persistRestoredDraftWithPending,
  sameDraftQuotesByContent,
  sameSendDraft,
  writeDraft,
} from './composer-draft-store.js'
import { attachmentLimitsOf } from './composer-attachments.js'

let failedSendSeq = 0

function clearPlainTextDraft(ctx, originChatId, originSessionId) {
  const { textRef, setText, setCaret } = ctx.drafts
  textRef.current = ''
  setText('')
  setCaret(0)
  if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
}

function clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, items = [] }) {
  const { drafts, attachmentsState, mountedRef, chatKeyRef } = ctx
  const untouchedLive = mountedRef.current
    && chatKeyRef.current === originChatKey
    && drafts.draftEditSeqRef.current === submitEditSeq
  if (untouchedLive) {
    const { ownedUrlsRef, attachmentsRef, setAttachments } = attachmentsState
    for (const item of items) {
      if (!item.previewUrl) continue
      ownedUrlsRef.current.delete(item.previewUrl)
      revokeUrl(item.previewUrl)
    }
    drafts.textRef.current = ''
    if (items.length > 0) {
      attachmentsRef.current = []
      setAttachments([])
    }
    drafts.setText('')
    drafts.setCaret(0)
    if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
    return
  }
  if (originChatId && (draftRevision(originChatId) ?? 0) === startDraftRev) {
    writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
  }
}

// Unified `/new-part` execution shared by both `/` menu selection and `submit()` so menu picks
// preserve trailing `@Bot` args, refuse attachments/quotes, and keep the draft when Bots are busy.
export async function executeNewPartStage(ctx, effectiveLine) {
  const {
    isAgentChat,
    disabled,
    drafts,
    attachmentsState,
    submittingNewPartRef,
    setError,
    chatId: originChatId,
    chatKey: originChatKey,
    sessionId: originSessionId,
    rosterRef,
    actions,
    mountedRef,
    chatKeyRef,
  } = ctx
  const rawLine = String(effectiveLine ?? '').trim()
  if (isAgentChat || parseNewPartLine(rawLine) === null) return false
  const stagedQuotes = (drafts.quotesRef.current ?? []).slice()
  const items = (attachmentsState.attachmentsRef.current ?? []).slice()
  if (disabled || submittingNewPartRef.current) return true

  submittingNewPartRef.current = true
  setError(null)
  const submitEditSeq = drafts.draftEditSeqRef.current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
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
    clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev })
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

async function trySideCommandStage(ctx, snap) {
  const { submittingSideRef, drafts, rosterRef, actions, mountedRef, chatKeyRef, setError } = ctx
  const { rawValue, items, originChatId, originChatKey, originSessionId } = snap
  if (submittingSideRef.current) return true
  submittingSideRef.current = true
  const submitEditSeq = drafts.draftEditSeqRef.current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
  try {
    const { matchSideEnter, parseSideLine, submitSide } = await import('../../../ds-bot/src/client/side-model.js')
    const parsedSide = parseSideLine(rawValue)
    const claim = parsedSide !== null
      ? await matchSideEnter(rosterRef.current, originSessionId, rawValue, { attachments: items.length })
      : undefined
    if (claim === undefined) return false
    await submitSide({
      call: actions?.sideCall ?? call,
      roster: rosterRef.current,
      sessionId: originSessionId,
      args: parsedSide.args,
      attachments: items,
      open: sideChatId => actions?.openSideChat?.(originSessionId, sideChatId),
    })
    clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev })
    return true
  } catch (failure) {
    if (mountedRef.current && chatKeyRef.current === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    submittingSideRef.current = false
  }
}

async function tryBotBareSlashStage(ctx, snap) {
  const { rosterRef, actions, mountedRef, chatKeyRef, setError } = ctx
  const { rawValue, originChatId, originChatKey, originSessionId } = snap
  const bare = rawValue.toLowerCase()
  const menusMod = await loadComposerMenus().catch(() => null)
  if (!menusMod) return false
  const commands = menusMod.buildSlashCommands({ roster: rosterRef.current, sessionId: originSessionId, actions })
  const matched = commands.find(cmd => cmd.kind !== 'insert'
    && typeof cmd.run === 'function'
    && (cmd.name.toLowerCase() === bare
      || (Array.isArray(cmd.aliases) && cmd.aliases.some(alias => `/${alias}`.toLowerCase() === bare))))
  if (!matched) return false
  clearPlainTextDraft(ctx, originChatId, originSessionId)
  try {
    await matched.run()
  } catch (failure) {
    if (mountedRef.current && chatKeyRef.current === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
  }
  return true
}

function tryClassicLocalCommand(ctx, snap, rawToken, lowerToken) {
  const { classic, actions } = ctx
  const clear = () => clearPlainTextDraft(ctx, snap.originChatId, snap.originSessionId)
  if (lowerToken === 'model' || rawToken === '模型') {
    clear()
    classic.openModelPicker()
    return true
  }
  if (lowerToken === 'file' || rawToken === '文件') {
    clear()
    classic.openFilePicker()
    return true
  }
  if (lowerToken === 'files' && typeof actions?.openFiles === 'function') {
    clear()
    actions.openFiles()
    return true
  }
  if (lowerToken === 'terminal' && actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function') {
    clear()
    actions.newTerminal()
    return true
  }
  if (lowerToken === 'shortcuts' && typeof actions?.openShortcuts === 'function') {
    clear()
    actions.openShortcuts()
    return true
  }
  return false
}

async function runResolvedClassicCommand(ctx, snap, resolved, { hasArgs, rest, submitEditSeq, startDraftRev }) {
  const { classic } = ctx
  const { items, originChatId, originChatKey, originSessionId } = snap
  if (!hasArgs && items.length === 0 && resolved.name === 'permission') {
    clearPlainTextDraft(ctx, originChatId, originSessionId)
    classic.openPermissionPicker()
    return
  }
  if (!hasArgs && items.length === 0 && resolved.name === 'feedback') {
    clearPlainTextDraft(ctx, originChatId, originSessionId)
    classic.openSessionFeedback()
    return
  }
  const ok = await classic.runClassicCommand(`/${resolved.name}${rest}`, items)
  if (!ok) return
  clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, items })
}

async function tryClassicSlashStage(ctx, snap) {
  const { actions, classic, drafts, mountedRef, chatKeyRef } = ctx
  const { rawValue, items, originChatId, originChatKey, originSessionId } = snap
  const match = /^\/([^\s]+)/u.exec(rawValue)
  const rawToken = match?.[1] ?? ''
  if (rawToken === '') return false
  const rest = match ? rawValue.slice(match[0].length) : ''
  const hasArgs = rest.trim() !== ''
  const lowerToken = rawToken.toLowerCase()
  if (!hasArgs && items.length === 0 && tryClassicLocalCommand(ctx, snap, rawToken, lowerToken)) {
    return true
  }
  if (typeof actions?.runSessionCommand !== 'function') return false
  const { runningCommandForRef, commandsLoadedForRef, classicCommandsRef, ensureClassicCommands } = classic
  if (runningCommandForRef.current === originChatKey) return true
  runningCommandForRef.current = originChatKey
  try {
    const submitEditSeq = drafts.draftEditSeqRef.current
    const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
    const commands = commandsLoadedForRef.current === originSessionId
      ? classicCommandsRef.current
      : await ensureClassicCommands()
    const resolved = resolveClassicCommand(rawToken, commands)
    if (resolved) {
      await runResolvedClassicCommand(ctx, snap, resolved, { hasArgs, rest, submitEditSeq, startDraftRev })
      return true
    }
    const stillValid = mountedRef.current
      && chatKeyRef.current === originChatKey
      && drafts.draftEditSeqRef.current === submitEditSeq
    return !stillValid
  } finally {
    if (runningCommandForRef.current === originChatKey) {
      runningCommandForRef.current = null
    }
  }
}

function resolveSendIdentity(snap, options) {
  const { items, originChatKey, originDraftId, value, rawText, stagedQuotes } = snap
  const files = draftFilesOf(items)
  const previous = draftSends.get(originChatKey)
  if (sameSendDraft(previous, originChatKey, value, files)) {
    return { files, previous, request: previous.request, mode: previous.mode, isFreshRequest: false }
  }
  if (files.length === 0 && originDraftId) {
    const storedPending = readDraftPendingSend(originDraftId)
    // Never reuse an earlier attachment-bearing requestId after reload lost its File blobs:
    // only reuse persisted identity when the original send also had 0 attachments.
    const canReuseStored = storedPending
      && !(storedPending.pendingSend.attachmentCount > 0)
      && storedPending.text === rawText
      && sameDraftQuotesByContent(storedPending.quotes, stagedQuotes)
    if (canReuseStored) {
      const request = {
        requestId: storedPending.pendingSend.requestId,
        ...(storedPending.pendingSend.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
          ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN }
          : {}),
      }
      return { files, previous, request, mode: storedPending.pendingSend.mode ?? options?.mode, isFreshRequest: false }
    }
  }
  return { files, previous, request: { requestId: newSendRequestId(), fresh: true }, mode: options?.mode, isFreshRequest: true }
}

function clearComposerOptimistically(ctx, snap, identity) {
  const { drafts, attachmentsState, lastSubmitAtRef } = ctx
  const { originChatKey, originDraftId, originSessionId, value, rawText, items, stagedQuotes } = snap
  const { request, mode, files, previous } = identity
  const preSubmitDraftRev = originDraftId ? readDraftRev(originDraftId) : null
  const preSubmitLocalEditId = originDraftId ? readDraftLocalEditId(originDraftId) : null
  const draft = {
    chatKey: originChatKey,
    draftScopeId: originDraftId,
    part: originSessionId,
    view: drafts.draftViewRef.current,
    editSeq: drafts.textEditSeqRef.current,
    text: value,
    rawText,
    textEdited: false,
    files,
    request,
    mode,
    items,
    quotes: stagedQuotes,
    draftRev: preSubmitDraftRev,
    localEditId: preSubmitLocalEditId,
  }
  if (previous) draftSends.delete(originChatKey)
  lastSubmitAtRef.current = Date.now()
  drafts.textRef.current = ''
  drafts.quotesRef.current = []
  attachmentsState.attachmentsRef.current = []
  drafts.setText('')
  drafts.setCaret(0)
  drafts.setQuotes([])
  attachmentsState.setAttachments([])
  if (originDraftId) {
    if (drafts.hydratedChatRef.current === originDraftId) drafts.skipNextSaveRef.current = true
    applyConditionalDraftUpdate({
      chatId: originDraftId,
      chatKey: originChatKey,
      part: originSessionId,
      prevText: rawText,
      prevQuotes: stagedQuotes,
      nextPart: originSessionId,
      nextText: '',
      nextQuotes: [],
      nextFiles: [],
      requestId: request.requestId,
      expectedRev: preSubmitDraftRev,
      expectedEditId: preSubmitLocalEditId,
      byContentQuotes: true,
      fallbackDraft: draft,
      syncQuotes: drafts.syncSavedQuotes,
    })
  } else {
    drafts.syncSavedQuotes(originChatKey, [])
  }
  return draft
}

function isLiveRollover(ctx, originSessionId) {
  const { mountedRef, drafts, attachmentsState, rosterRef, sessionIdRef } = ctx
  if (!mountedRef.current || drafts.textRef.current !== '' || (drafts.quotesRef.current?.length ?? 0) > 0 || (attachmentsState.attachmentsRef.current?.length ?? 0) > 0) {
    return false
  }
  const active = rosterRef.current?.byId?.[sessionIdRef.current] ?? rosterRef.current?.roomsById?.[sessionIdRef.current]
  return active?.parts?.includes(originSessionId) === true || active?.ownParts?.includes(originSessionId) === true
}

function restoreToLiveRollover(ctx, snap, { failedItems, draft, pendingSendMeta, errMsg }) {
  const { drafts, attachmentsState, chatKeyRef, draftScopeIdRef, sessionIdRef, setError } = ctx
  const { rawText, stagedQuotes } = snap
  const { seqRef, ownedUrlsRef, attachmentsRef, setAttachments } = attachmentsState
  const rekeyedItems = failedItems.map(item => ({ ...item, id: `att-${++seqRef.current}` }))
  const restoredFiles = draftFilesOf(rekeyedItems)
  for (const item of rekeyedItems) {
    if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
  }
  drafts.textRef.current = rawText
  drafts.quotesRef.current = stagedQuotes
  attachmentsRef.current = rekeyedItems
  drafts.setText(rawText)
  drafts.setCaret(rawText.length)
  drafts.setQuotes(stagedQuotes)
  setAttachments(rekeyedItems)
  const nextChatKey = chatKeyRef.current
  const nextDraftId = draftScopeIdRef.current
  const nextSessionId = sessionIdRef.current
  let restoredRev = null
  if (nextDraftId) {
    if (drafts.hydratedChatRef.current === nextDraftId) drafts.skipNextSaveRef.current = true
    restoredRev = persistRestoredDraftWithPending({
      scopeId: nextDraftId,
      part: nextSessionId,
      text: rawText,
      quotes: stagedQuotes,
      files: restoredFiles,
      pendingSend: pendingSendMeta,
    })
  }
  drafts.syncSavedQuotes(nextChatKey, stagedQuotes, { forceMemory: !nextDraftId || !isLastDraftPersisted() })
  lruSet(draftSends, nextChatKey, {
    ...draft,
    chatKey: nextChatKey,
    draftScopeId: nextDraftId,
    part: nextSessionId,
    view: drafts.draftViewRef.current,
    editSeq: drafts.textEditSeqRef.current,
    textEdited: false,
    items: rekeyedItems,
    files: restoredFiles,
    draftRev: restoredRev,
    localEditId: nextDraftId ? readDraftLocalEditId(nextDraftId) : null,
  }, MAX_DRAFT_REVISIONS)
  setError(errMsg)
}

function handleSendFailure(ctx, snap, failure, { identity, draft, sentAt }) {
  const { attachmentsState, mountedRef, chatKeyRef, failedSendsState } = ctx
  const { originChatKey, originDraftId, originSessionId, items, rawText, rawValue, value, stagedQuotes } = snap
  const { ownedUrlsRef, uploadResultsRef } = attachmentsState
  const { request, mode, files } = identity
  const requestId = request.requestId
  const effectiveRequestId = typeof failure?.details?.requestId === 'string' && failure.details.requestId.trim() !== ''
    ? failure.details.requestId.trim()
    : requestId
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
  const phase = request.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? DELIVERY_PHASE.DELIVERED_UNKNOWN : failurePhase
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
  const isLive = mountedRef.current && chatKeyRef.current === originChatKey

  if (!keepInFailedBar && live?.isEmpty?.()) {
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
  if (!keepInFailedBar && !isLive && isLiveRollover(ctx, originSessionId)) {
    restoreToLiveRollover(ctx, snap, { failedItems, draft, pendingSendMeta, errMsg })
    return
  }

  for (const item of failedItems) {
    if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
  }
  const failedEntry = {
    id: `fail-${++failedSendSeq}-${createSendRequestId().slice(0, 8)}`,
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
  const persistedFailed = failedSendsState.pushFailedSend(originChatKey, failedEntry)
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

export async function runComposerSubmit(ctx, options = {}) {
  const {
    drafts,
    attachmentsState,
    disabled,
    setError,
    classic,
    isAgentChat,
    chatId: originChatId,
    draftScopeId: originDraftId,
    chatKey: originChatKey,
    sessionId: originSessionId,
    rosterRef,
    onSend,
  } = ctx
  const rawText = drafts.textRef.current ?? ''
  const rawValue = rawText.trim()
  const stagedQuotes = (drafts.quotesRef.current ?? []).slice()
  const value = composeQuotedMessage(stagedQuotes, rawValue)
  const items = (attachmentsState.attachmentsRef.current ?? []).slice()
  if ((value === '' && items.length === 0) || disabled) return

  const uploadingItems = items.filter(item => item.status === 'uploading')
  if (uploadingItems.length > 0) {
    for (const item of uploadingItems) {
      if (!attachmentsState.uploadTokensRef.current.has(item.id)) {
        attachmentsState.startAttachmentUpload(item)
      }
    }
    setError(t('Still uploading…'))
    return
  }
  if (items.some(item => item.status === 'error')) {
    setError(t('Remove or retry failed attachments'))
    return
  }

  setError(null)
  classic.resetMenuState()
  const snap = {
    rawText,
    rawValue,
    stagedQuotes,
    value,
    items,
    originChatId,
    originDraftId,
    originChatKey,
    originSessionId,
  }

  // Stage 1: `/side` interception (Bot DM & group chats)
  if (!isAgentChat && stagedQuotes.length === 0 && /^\/side(?:\s|$)/u.test(rawValue)) {
    if (await trySideCommandStage(ctx, snap)) return
  }
  // Stage 2: `/new-part` interception (Bot DM & group chats)
  if (!isAgentChat && parseNewPartLine(rawValue) !== null) {
    if (await executeNewPartStage(ctx, rawValue)) return
  }
  // Stage 3: Bot bare local slash commands
  if (!isAgentChat && stagedQuotes.length === 0 && items.length === 0 && /^\/[^\s]+$/u.test(rawValue)) {
    if (await tryBotBareSlashStage(ctx, snap)) return
  }
  // Stage 4: Classic slash commands & local pickers
  if (isAgentChat && stagedQuotes.length === 0 && rawValue.startsWith('/')) {
    if (await tryClassicSlashStage(ctx, snap)) return
  }

  // Stage 5: Idempotent send dispatch & optimistic clear
  const sentAt = Date.now()
  const identity = resolveSendIdentity(snap, options)
  const draft = clearComposerOptimistically(ctx, snap, identity)
  const requestId = identity.request.requestId

  trackInFlightUrls(items, true)
  trackInFlightSend(originChatKey, { requestId, text: value, items, time: sentAt })
  try {
    const sendOptions = {
      request: identity.request,
      ...(identity.isFreshRequest ? { fresh: true } : {}),
      ...(identity.mode ? { mode: identity.mode } : {}),
      pendingUploads: attachmentsState.uploadPromisesRef.current,
      limits: attachmentLimitsOf(rosterRef.current),
    }
    await onSend(value, items, sendOptions)
    finishInFlightSend(originChatKey, requestId, { succeeded: true })
    retireFailedSendsByRequestId(originChatKey, requestId)
    // Hand previewUrl cleanup to Chat's pending-message lifecycle on success,
    // and release cached upload results for the submitted attachments.
    const { ownedUrlsRef, uploadResultsRef } = attachmentsState
    for (const item of items) {
      if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
      uploadResultsRef.current.delete(item.id)
    }
  } catch (failure) {
    // Stage 6: Failed-send recovery routing
    handleSendFailure(ctx, snap, failure, { identity, draft, sentAt })
  } finally {
    trackInFlightUrls(items, false)
  }
}
