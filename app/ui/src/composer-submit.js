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
import { parseNewPartLine } from '../../../ds-bot/src/client/new-part-syntax.js'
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
  ctx.drafts.textRef.current = ''
  ctx.drafts.setText('')
  ctx.drafts.setCaret(0)
  if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
}

function clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, items = [] }) {
  const untouchedLive = ctx.mountedRef.current
    && ctx.chatKeyRef.current === originChatKey
    && ctx.drafts.draftEditSeqRef.current === submitEditSeq
  if (untouchedLive) {
    for (const item of items) {
      if (!item.previewUrl) continue
      ctx.attachmentsState.ownedUrlsRef.current.delete(item.previewUrl)
      revokeUrl(item.previewUrl)
    }
    ctx.drafts.textRef.current = ''
    if (items.length > 0) {
      ctx.attachmentsState.attachmentsRef.current = []
      ctx.attachmentsState.setAttachments([])
    }
    ctx.drafts.setText('')
    ctx.drafts.setCaret(0)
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
  const rawLine = String(effectiveLine ?? '').trim()
  if (ctx.isAgentChat || parseNewPartLine(rawLine) === null) return false
  const stagedQuotes = (ctx.drafts.quotesRef.current ?? []).slice()
  const items = (ctx.attachmentsState.attachmentsRef.current ?? []).slice()
  if (ctx.disabled || ctx.submittingNewPartRef.current) return true

  ctx.submittingNewPartRef.current = true
  ctx.setError(null)
  const originChatId = ctx.chatId
  const originChatKey = ctx.chatKey
  const originSessionId = ctx.sessionId
  const submitEditSeq = ctx.drafts.draftEditSeqRef.current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
  try {
    const { matchNewPartEnter, submitNewPart } = await import('../../../ds-bot/src/client/new-part-model.js')
    const claim = await matchNewPartEnter(ctx.rosterRef.current, originSessionId, rawLine, {
      attachments: items.length,
      quotes: stagedQuotes.length,
    })
    if (claim === undefined) return false
    await submitNewPart({
      roster: ctx.rosterRef.current,
      sessionId: originSessionId,
      line: rawLine,
      attachments: items,
      quotes: stagedQuotes.length,
      actions: ctx.actions,
    })
    clearUntouchedCommandDraft(ctx, { originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev })
    return true
  } catch (failure) {
    if (ctx.mountedRef.current && ctx.chatKeyRef.current === originChatKey) {
      ctx.setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    ctx.submittingNewPartRef.current = false
  }
}

async function trySideCommandStage(ctx, snap) {
  if (ctx.isAgentChat || snap.stagedQuotes.length > 0 || !/^\/side(?:\s|$)/u.test(snap.rawValue)) return false
  if (ctx.submittingSideRef.current) return true
  ctx.submittingSideRef.current = true
  const submitEditSeq = ctx.drafts.draftEditSeqRef.current
  const startDraftRev = snap.originChatId ? (draftRevision(snap.originChatId) ?? 0) : null
  try {
    const { matchSideEnter, parseSideLine, submitSide } = await import('../../../ds-bot/src/client/side-model.js')
    const parsedSide = parseSideLine(snap.rawValue)
    const claim = parsedSide !== null
      ? await matchSideEnter(ctx.rosterRef.current, snap.originSessionId, snap.rawValue, { attachments: snap.items.length })
      : undefined
    if (claim === undefined) return false
    await submitSide({
      call: ctx.actions?.sideCall ?? call,
      roster: ctx.rosterRef.current,
      sessionId: snap.originSessionId,
      args: parsedSide.args,
      attachments: snap.items,
      open: sideChatId => ctx.actions?.openSideChat?.(snap.originSessionId, sideChatId),
    })
    clearUntouchedCommandDraft(ctx, {
      originChatId: snap.originChatId,
      originChatKey: snap.originChatKey,
      originSessionId: snap.originSessionId,
      submitEditSeq,
      startDraftRev,
    })
    return true
  } catch (failure) {
    if (ctx.mountedRef.current && ctx.chatKeyRef.current === snap.originChatKey) {
      ctx.setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    ctx.submittingSideRef.current = false
  }
}

async function tryBotBareSlashStage(ctx, snap) {
  if (ctx.isAgentChat || snap.stagedQuotes.length > 0 || snap.items.length > 0 || !/^\/[^\s]+$/u.test(snap.rawValue)) {
    return false
  }
  const bare = snap.rawValue.toLowerCase()
  const menusMod = await loadComposerMenus().catch(() => null)
  if (!menusMod) return false
  const commands = menusMod.buildSlashCommands({ roster: ctx.rosterRef.current, sessionId: snap.originSessionId, actions: ctx.actions })
  const matched = commands.find(cmd => cmd.kind !== 'insert'
    && typeof cmd.run === 'function'
    && (cmd.name.toLowerCase() === bare
      || (Array.isArray(cmd.aliases) && cmd.aliases.some(alias => `/${alias}`.toLowerCase() === bare))))
  if (!matched) return false
  clearPlainTextDraft(ctx, snap.originChatId, snap.originSessionId)
  try {
    await matched.run()
  } catch (failure) {
    if (ctx.mountedRef.current && ctx.chatKeyRef.current === snap.originChatKey) {
      ctx.setError(hostText(failure?.message ?? String(failure)))
    }
  }
  return true
}

function tryClassicLocalCommand(ctx, snap, rawToken, lowerToken) {
  const clear = () => clearPlainTextDraft(ctx, snap.originChatId, snap.originSessionId)
  if (lowerToken === 'model' || rawToken === '模型') {
    clear()
    ctx.classic.openModelPicker()
    return true
  }
  if (lowerToken === 'file' || rawToken === '文件') {
    clear()
    ctx.classic.openFilePicker()
    return true
  }
  if (lowerToken === 'files' && typeof ctx.actions?.openFiles === 'function') {
    clear()
    ctx.actions.openFiles()
    return true
  }
  if (lowerToken === 'terminal' && ctx.actions?.canOpenTerminal?.() === true && typeof ctx.actions?.newTerminal === 'function') {
    clear()
    ctx.actions.newTerminal()
    return true
  }
  if (lowerToken === 'shortcuts' && typeof ctx.actions?.openShortcuts === 'function') {
    clear()
    ctx.actions.openShortcuts()
    return true
  }
  return false
}

async function runResolvedClassicCommand(ctx, snap, resolved, { hasArgs, rest, submitEditSeq, startDraftRev }) {
  if (!hasArgs && snap.items.length === 0 && resolved.name === 'permission') {
    clearPlainTextDraft(ctx, snap.originChatId, snap.originSessionId)
    ctx.classic.openPermissionPicker()
    return
  }
  if (!hasArgs && snap.items.length === 0 && resolved.name === 'feedback') {
    clearPlainTextDraft(ctx, snap.originChatId, snap.originSessionId)
    ctx.classic.openSessionFeedback()
    return
  }
  const ok = await ctx.classic.runClassicCommand(`/${resolved.name}${rest}`, snap.items)
  if (!ok) return
  clearUntouchedCommandDraft(ctx, {
    originChatId: snap.originChatId,
    originChatKey: snap.originChatKey,
    originSessionId: snap.originSessionId,
    submitEditSeq,
    startDraftRev,
    items: snap.items,
  })
}

async function tryClassicSlashStage(ctx, snap) {
  if (!ctx.isAgentChat || snap.stagedQuotes.length > 0 || !snap.rawValue.startsWith('/')) return false
  const match = /^\/([^\s]+)/u.exec(snap.rawValue)
  const rawToken = match?.[1] ?? ''
  if (rawToken === '') return false
  const rest = match ? snap.rawValue.slice(match[0].length) : ''
  const hasArgs = rest.trim() !== ''
  const lowerToken = rawToken.toLowerCase()
  if (!hasArgs && snap.items.length === 0 && tryClassicLocalCommand(ctx, snap, rawToken, lowerToken)) {
    return true
  }
  if (typeof ctx.actions?.runSessionCommand !== 'function') return false
  if (ctx.classic.runningCommandForRef.current === snap.originChatKey) return true
  ctx.classic.runningCommandForRef.current = snap.originChatKey
  try {
    const submitEditSeq = ctx.drafts.draftEditSeqRef.current
    const startDraftRev = snap.originChatId ? (draftRevision(snap.originChatId) ?? 0) : null
    const commands = ctx.classic.commandsLoadedForRef.current === snap.originSessionId
      ? ctx.classic.classicCommandsRef.current
      : await ctx.classic.ensureClassicCommands()
    const resolved = resolveClassicCommand(rawToken, commands)
    if (resolved) {
      await runResolvedClassicCommand(ctx, snap, resolved, { hasArgs, rest, submitEditSeq, startDraftRev })
      return true
    }
    const stillValid = ctx.mountedRef.current
      && ctx.chatKeyRef.current === snap.originChatKey
      && ctx.drafts.draftEditSeqRef.current === submitEditSeq
    return !stillValid
  } finally {
    if (ctx.classic.runningCommandForRef.current === snap.originChatKey) {
      ctx.classic.runningCommandForRef.current = null
    }
  }
}

function resolveSendIdentity(ctx, snap, options) {
  const files = draftFilesOf(snap.items)
  const previous = draftSends.get(snap.originChatKey)
  if (sameSendDraft(previous, snap.originChatKey, snap.value, files)) {
    return { files, previous, request: previous.request, mode: previous.mode, isFreshRequest: false }
  }
  if (files.length === 0 && snap.originDraftId) {
    const storedPending = readDraftPendingSend(snap.originDraftId)
    // Never reuse an earlier attachment-bearing requestId after reload lost its File blobs:
    // only reuse persisted identity when the original send also had 0 attachments.
    const canReuseStored = storedPending
      && !(storedPending.pendingSend.attachmentCount > 0)
      && storedPending.text === snap.rawText
      && sameDraftQuotesByContent(storedPending.quotes, snap.stagedQuotes)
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
  return { files, previous, request: { requestId: newSendRequestId() }, mode: options?.mode, isFreshRequest: true }
}

function clearComposerOptimistically(ctx, snap, identity) {
  const { request, mode, files, previous } = identity
  const preSubmitDraftRev = snap.originDraftId ? readDraftRev(snap.originDraftId) : null
  const preSubmitLocalEditId = snap.originDraftId ? readDraftLocalEditId(snap.originDraftId) : null
  const draft = {
    chatKey: snap.originChatKey,
    draftScopeId: snap.originDraftId,
    part: snap.originSessionId,
    view: ctx.drafts.draftViewRef.current,
    editSeq: ctx.drafts.textEditSeqRef.current,
    text: snap.value,
    rawText: snap.rawText,
    textEdited: false,
    files,
    request,
    mode,
    items: snap.items,
    quotes: snap.stagedQuotes,
    draftRev: preSubmitDraftRev,
    localEditId: preSubmitLocalEditId,
  }
  if (previous) draftSends.delete(snap.originChatKey)
  ctx.lastSubmitAtRef.current = Date.now()
  ctx.drafts.textRef.current = ''
  ctx.drafts.quotesRef.current = []
  ctx.attachmentsState.attachmentsRef.current = []
  ctx.drafts.setText('')
  ctx.drafts.setCaret(0)
  ctx.drafts.setQuotes([])
  ctx.attachmentsState.setAttachments([])
  if (snap.originDraftId) {
    if (ctx.drafts.hydratedChatRef.current === snap.originDraftId) ctx.drafts.skipNextSaveRef.current = true
    applyConditionalDraftUpdate({
      chatId: snap.originDraftId,
      chatKey: snap.originChatKey,
      part: snap.originSessionId,
      prevText: snap.rawText,
      prevQuotes: snap.stagedQuotes,
      nextPart: snap.originSessionId,
      nextText: '',
      nextQuotes: [],
      nextFiles: [],
      requestId: request.requestId,
      expectedRev: preSubmitDraftRev,
      expectedEditId: preSubmitLocalEditId,
      byContentQuotes: true,
      fallbackDraft: draft,
      syncQuotes: ctx.drafts.syncSavedQuotes,
    })
  } else {
    ctx.drafts.syncSavedQuotes(snap.originChatKey, [])
  }
  return draft
}

function isLiveRollover(ctx, originSessionId) {
  if (!ctx.mountedRef.current || ctx.drafts.textRef.current !== '' || (ctx.drafts.quotesRef.current?.length ?? 0) > 0 || (ctx.attachmentsState.attachmentsRef.current?.length ?? 0) > 0) {
    return false
  }
  const active = ctx.rosterRef.current?.byId?.[ctx.sessionIdRef.current] ?? ctx.rosterRef.current?.roomsById?.[ctx.sessionIdRef.current]
  return active?.parts?.includes(originSessionId) === true || active?.ownParts?.includes(originSessionId) === true
}

function restoreToLiveRollover(ctx, snap, { failedItems, draft, pendingSendMeta, errMsg }) {
  const rekeyedItems = failedItems.map(item => ({ ...item, id: `att-${++ctx.attachmentsState.seqRef.current}` }))
  const restoredFiles = draftFilesOf(rekeyedItems)
  for (const item of rekeyedItems) {
    if (item.previewUrl) ctx.attachmentsState.ownedUrlsRef.current.add(item.previewUrl)
  }
  ctx.drafts.textRef.current = snap.rawText
  ctx.drafts.quotesRef.current = snap.stagedQuotes
  ctx.attachmentsState.attachmentsRef.current = rekeyedItems
  ctx.drafts.setText(snap.rawText)
  ctx.drafts.setCaret(snap.rawText.length)
  ctx.drafts.setQuotes(snap.stagedQuotes)
  ctx.attachmentsState.setAttachments(rekeyedItems)
  const nextChatKey = ctx.chatKeyRef.current
  const nextDraftId = ctx.draftScopeIdRef.current
  let restoredRev = null
  if (nextDraftId) {
    if (ctx.drafts.hydratedChatRef.current === nextDraftId) ctx.drafts.skipNextSaveRef.current = true
    restoredRev = persistRestoredDraftWithPending({
      scopeId: nextDraftId,
      part: ctx.sessionIdRef.current,
      text: snap.rawText,
      quotes: snap.stagedQuotes,
      files: restoredFiles,
      pendingSend: pendingSendMeta,
    })
  }
  ctx.drafts.syncSavedQuotes(nextChatKey, snap.stagedQuotes, { forceMemory: !nextDraftId || !isLastDraftPersisted() })
  lruSet(draftSends, nextChatKey, {
    ...draft,
    chatKey: nextChatKey,
    draftScopeId: nextDraftId,
    part: ctx.sessionIdRef.current,
    view: ctx.drafts.draftViewRef.current,
    editSeq: ctx.drafts.textEditSeqRef.current,
    textEdited: false,
    items: rekeyedItems,
    files: restoredFiles,
    draftRev: restoredRev,
    localEditId: nextDraftId ? readDraftLocalEditId(nextDraftId) : null,
  }, MAX_DRAFT_REVISIONS)
  ctx.setError(errMsg)
}

function handleSendFailure(ctx, snap, failure, { identity, draft, sentAt }) {
  const { request, mode, files } = identity
  const requestId = request.requestId
  const effectiveRequestId = typeof failure?.details?.requestId === 'string' && failure.details.requestId.trim() !== ''
    ? failure.details.requestId.trim()
    : requestId
  const { confirmed } = finishInFlightSend(snap.originChatKey, requestId, {
    succeeded: false,
    confirmedRequestId: effectiveRequestId,
    unconfirm: failure?.code === 'bot/unavailable',
  })
  if (confirmed) {
    // Durable session/room SSE receipt already confirmed delivery before the unary RPC
    // dropped: composer is already cleared, just release unused attachment previews.
    for (const item of snap.items) {
      if (!item.previewUrl) continue
      ctx.attachmentsState.ownedUrlsRef.current.delete(item.previewUrl)
      if (!heldFailedUrls.has(item.previewUrl) && !inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
    }
    return
  }

  const errMsg = failure?.message ?? String(failure)
  const { code: errCode, transport: isTransport, phase: failurePhase, aborted } = classifyRpcFailure(failure)
  const phase = request.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? DELIVERY_PHASE.DELIVERED_UNKNOWN : failurePhase
  if (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) request.phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
  const keepInFailedBar = !aborted && (
    isTransport
    || (phase === DELIVERY_PHASE.DELIVERED_UNKNOWN && errCode !== 'bot/unavailable')
  )
  const failedItems = snap.items.map((item) => {
    const settled = ctx.attachmentsState.uploadResultsRef.current.get(item.id)
    ctx.attachmentsState.uploadResultsRef.current.delete(item.id)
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
  const live = liveDraftsByChat.get(snap.originChatKey)
  const isLive = ctx.mountedRef.current && ctx.chatKeyRef.current === snap.originChatKey

  if (!keepInFailedBar && live?.isEmpty?.()) {
    // Transfer previewUrl ownership from this submit's instance before restoring into
    // `live` (which may be a remounted instance; same instance re-adds immediately).
    for (const item of failedItems) {
      if (item.previewUrl) ctx.attachmentsState.ownedUrlsRef.current.delete(item.previewUrl)
    }
    live.restoreFailed({
      text: snap.rawText,
      quotes: snap.stagedQuotes,
      items: failedItems,
      draft: { ...draft, files: draftFilesOf(failedItems) },
      errMsg,
      pendingSend: pendingSendMeta,
    })
    return
  }
  if (!keepInFailedBar && !isLive && isLiveRollover(ctx, snap.originSessionId)) {
    restoreToLiveRollover(ctx, snap, { failedItems, draft, pendingSendMeta, errMsg })
    return
  }

  for (const item of failedItems) {
    if (item.previewUrl) ctx.attachmentsState.ownedUrlsRef.current.delete(item.previewUrl)
  }
  const failedEntry = {
    id: `fail-${++failedSendSeq}-${createSendRequestId().slice(0, 8)}`,
    request,
    requestId: effectiveRequestId,
    text: snap.value,
    rawText: snap.rawValue,
    quotes: snap.stagedQuotes.map(item => ({ quote: item.quote, note: item.note ?? '' })),
    items: failedItems,
    ...(mode ? { mode } : {}),
    error: errMsg,
    ...(errCode ? { code: errCode } : {}),
    phase,
    transport: isTransport,
    time: sentAt,
  }
  const hasSerializableCopy = snap.value.trim() !== '' || snap.rawValue.trim() !== '' || snap.stagedQuotes.length > 0
  const persistedFailed = ctx.failedSendsState.pushFailedSend(snap.originChatKey, failedEntry)
  if (!persistedFailed && hasSerializableCopy && live?.isEmpty?.()) {
    // When `ds-bot:failed-sends` cannot persist, keep the in-memory failed entry & reload
    // guard AND restore the draft into the empty composer only when no other window has
    // saved a newer draft to `ds-bot:drafts`, so we never clobber another window's draft.
    const diskDraft = snap.originDraftId ? readDraftSnapshot(snap.originDraftId) : null
    if (!diskDraft) {
      live.restoreFailed({
        text: snap.rawText,
        quotes: snap.stagedQuotes,
        items: failedItems,
        draft: { ...draft, files: draftFilesOf(failedItems) },
        errMsg,
        pendingSend: pendingSendMeta,
      })
    }
  }
}

export async function runComposerSubmit(ctx, options = {}) {
  const rawText = ctx.drafts.textRef.current ?? ''
  const rawValue = rawText.trim()
  const stagedQuotes = (ctx.drafts.quotesRef.current ?? []).slice()
  const value = composeQuotedMessage(stagedQuotes, rawValue)
  const items = (ctx.attachmentsState.attachmentsRef.current ?? []).slice()
  if ((value === '' && items.length === 0) || ctx.disabled) return

  const uploadingItems = items.filter(item => item.status === 'uploading')
  if (uploadingItems.length > 0) {
    for (const item of uploadingItems) {
      if (!ctx.attachmentsState.uploadTokensRef.current.has(item.id)) {
        ctx.attachmentsState.startAttachmentUpload(item)
      }
    }
    ctx.setError(t('Still uploading…'))
    return
  }
  if (items.some(item => item.status === 'error')) {
    ctx.setError(t('Remove or retry failed attachments'))
    return
  }

  ctx.setError(null)
  ctx.classic.resetMenuState()
  const snap = {
    rawText,
    rawValue,
    stagedQuotes,
    value,
    items,
    originChatId: ctx.chatId,
    originDraftId: ctx.draftScopeId,
    originChatKey: ctx.chatKey,
    originSessionId: ctx.sessionId,
  }

  // Stage 1: `/side` interception (Bot DM & group chats)
  if (!ctx.isAgentChat && snap.stagedQuotes.length === 0 && /^\/side(?:\s|$)/u.test(snap.rawValue)) {
    if (await trySideCommandStage(ctx, snap)) return
  }
  // Stage 2: `/new-part` interception (Bot DM & group chats)
  if (!ctx.isAgentChat && parseNewPartLine(snap.rawValue) !== null) {
    if (await executeNewPartStage(ctx, snap.rawValue)) return
  }
  // Stage 3: Bot bare local slash commands
  if (!ctx.isAgentChat && snap.stagedQuotes.length === 0 && snap.items.length === 0 && /^\/[^\s]+$/u.test(snap.rawValue)) {
    if (await tryBotBareSlashStage(ctx, snap)) return
  }
  // Stage 4: Classic slash commands & local pickers
  if (ctx.isAgentChat && snap.stagedQuotes.length === 0 && snap.rawValue.startsWith('/')) {
    if (await tryClassicSlashStage(ctx, snap)) return
  }

  // Stage 5: Idempotent send dispatch & optimistic clear
  const sentAt = Date.now()
  const identity = resolveSendIdentity(ctx, snap, options)
  const draft = clearComposerOptimistically(ctx, snap, identity)
  const requestId = identity.request.requestId

  trackInFlightUrls(items, true)
  trackInFlightSend(snap.originChatKey, { requestId, text: value, items, time: sentAt })
  try {
    const sendOptions = {
      request: identity.request,
      ...(identity.isFreshRequest ? { fresh: true } : {}),
      ...(identity.mode ? { mode: identity.mode } : {}),
      pendingUploads: ctx.attachmentsState.uploadPromisesRef.current,
      limits: attachmentLimitsOf(ctx.rosterRef.current),
    }
    await ctx.onSend(value, items, sendOptions)
    finishInFlightSend(snap.originChatKey, requestId, { succeeded: true })
    retireFailedSendsByRequestId(snap.originChatKey, requestId)
    // Hand previewUrl cleanup to Chat's pending-message lifecycle on success,
    // and release cached upload results for the submitted attachments.
    for (const item of items) {
      if (item.previewUrl) ctx.attachmentsState.ownedUrlsRef.current.delete(item.previewUrl)
      ctx.attachmentsState.uploadResultsRef.current.delete(item.id)
    }
  } catch (failure) {
    // Stage 6: Failed-send recovery routing
    handleSendFailure(ctx, snap, failure, { identity, draft, sentAt })
  } finally {
    trackInFlightUrls(items, false)
  }
}
