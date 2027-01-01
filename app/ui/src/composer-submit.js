// Modular, flat composer submission pipeline: lazy slash stages (/side, /new-part,
// Bot bare slash, Classic slash commands), idempotent send dispatch, and failed-send recovery.
import {
  readDraftLocalEditId,
  readDraftPendingSend,
  readDraftRev,
  readDraftSnapshot,
} from '../../../ds-bot/src/client/draft-keep.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { lruSet } from '../../../ds-bot/src/shared/lru.js'
import { DELIVERY_PHASE, classifyRpcFailure } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId } from '../../../ds-bot/src/client/send-request.js'
import { composeQuotedMessage } from '../../../ds-bot/src/client/text-annotation.js'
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
import { createChunkLoader } from './retryable-lazy.js'
import {
  ATT_ITEMS_REF,
  ATT_OWNED_URLS_REF,
  ATT_SEQ_REF,
  ATT_SET_ITEMS,
  ATT_START_UPLOAD,
  ATT_UPLOAD_PROMISES_REF,
  ATT_UPLOAD_RESULTS_REF,
  ATT_UPLOAD_TOKENS_REF,
  CL_RESET_MENU_STATE,
  CTX_ATT,
  CTX_DR,
  CTX_FS,
  CTX_RT,
  CTX_SET_ERROR,
  DR_EDIT_SEQ_REF,
  DR_HYDRATED_CHAT_REF,
  DR_QUOTES_REF,
  DR_SET_CARET,
  DR_SET_QUOTES,
  DR_SET_TEXT,
  DR_SKIP_NEXT_SAVE_REF,
  DR_SYNC_SAVED_QUOTES,
  DR_TEXT_EDIT_SEQ_REF,
  DR_TEXT_REF,
  DR_VIEW_REF,
  FS_PUSH,
} from './composer-tuple-indices.js'

let failedSendSeq = 0
const loadSubmitSlash = createChunkLoader(
  () => import('./composer-submit-slash.js'),
  /\/composer-submit-slash(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
let submitSlashPromise = null
let submitSlashAttempt = 0

const ensureSubmitSlash = () => {
  if (!submitSlashPromise) {
    const attempt = submitSlashAttempt
    submitSlashPromise = loadSubmitSlash(attempt).catch((err) => {
      submitSlashPromise = null
      submitSlashAttempt += 1
      throw err
    })
  }
  return submitSlashPromise
}

const isUntouchedLive = (rt, dr, originChatKey, submitEditSeq) => (
  rt.mounted && rt.chatKey === originChatKey && dr[DR_EDIT_SEQ_REF]?.current === submitEditSeq
)

export async function executeNewPartStage(ctx, effectiveLine) {
  const [rt, , originChatId, , originChatKey, , , , , setError, dr] = ctx
  const submitEditSeq = dr[DR_EDIT_SEQ_REF]?.current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
  const slashKey = `${originChatKey}\0${submitEditSeq}`
  if (rt.submittingNewPart || rt.submittingSlash === slashKey) return true
  rt.submittingSlash = slashKey
  try {
    const mod = await ensureSubmitSlash()
    if (!isUntouchedLive(rt, dr, originChatKey, submitEditSeq)) return true
    return await mod.executeNewPartStage(ctx, effectiveLine, revokeUrl, submitEditSeq, startDraftRev)
  } catch (failure) {
    if (rt.mounted && rt.chatKey === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    if (rt.submittingSlash === slashKey) rt.submittingSlash = null
  }
}

function resolveSendIdentity(snap, options) {
  const [rawText, , stagedQuotes, value, items, , originDraftId, originChatKey] = snap
  const files = draftFilesOf(items)
  const previous = draftSends.get(originChatKey)
  if (sameSendDraft(previous, originChatKey, value, files)) {
    return [files, previous, previous.request, previous.mode, false]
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
      return [files, previous, request, storedPending.pendingSend.mode ?? options?.mode, false]
    }
  }
  return [files, previous, { requestId: newSendRequestId(), fresh: true }, options?.mode, true]
}

function clearComposerOptimistically(ctx, snap, identity) {
  const rt = ctx[CTX_RT]
  const dr = ctx[CTX_DR]
  const att = ctx[CTX_ATT]
  const [rawText, , stagedQuotes, value, items, , originDraftId, originChatKey, originSessionId] = snap
  const [files, previous, request, mode] = identity
  const preSubmitDraftRev = originDraftId ? readDraftRev(originDraftId) : null
  const preSubmitLocalEditId = originDraftId ? readDraftLocalEditId(originDraftId) : null
  const draft = {
    chatKey: originChatKey,
    draftScopeId: originDraftId,
    part: originSessionId,
    view: dr[DR_VIEW_REF].current,
    editSeq: dr[DR_TEXT_EDIT_SEQ_REF].current,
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
  rt.lastSubmitAt = Date.now()
  if (dr[DR_EDIT_SEQ_REF]) dr[DR_EDIT_SEQ_REF].current += 1
  dr[DR_TEXT_REF].current = ''
  dr[DR_QUOTES_REF].current = []
  att[ATT_ITEMS_REF].current = []
  dr[DR_SET_TEXT]('')
  dr[DR_SET_CARET](0)
  dr[DR_SET_QUOTES]([])
  att[ATT_SET_ITEMS]([])
  if (originDraftId) {
    if (dr[DR_HYDRATED_CHAT_REF].current === originDraftId) dr[DR_SKIP_NEXT_SAVE_REF].current = true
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
      syncQuotes: dr[DR_SYNC_SAVED_QUOTES],
    })
  } else {
    dr[DR_SYNC_SAVED_QUOTES](originChatKey, [])
  }
  return draft
}

function isLiveRollover(ctx, originSessionId) {
  const rt = ctx[CTX_RT]
  const dr = ctx[CTX_DR]
  const att = ctx[CTX_ATT]
  if (!rt.mounted || dr[DR_TEXT_REF].current !== '' || (dr[DR_QUOTES_REF].current?.length ?? 0) > 0 || (att[ATT_ITEMS_REF].current?.length ?? 0) > 0) {
    return false
  }
  const active = rt.roster?.byId?.[rt.sessionId] ?? rt.roster?.roomsById?.[rt.sessionId]
  return active?.parts?.includes(originSessionId) === true || active?.ownParts?.includes(originSessionId) === true
}

function restoreToLiveRollover(ctx, snap, failedItems, draft, pendingSendMeta, errMsg) {
  const rt = ctx[CTX_RT]
  const setError = ctx[CTX_SET_ERROR]
  const dr = ctx[CTX_DR]
  const att = ctx[CTX_ATT]
  const [rawText, , stagedQuotes] = snap
  const seqRef = att[ATT_SEQ_REF]
  const ownedUrlsRef = att[ATT_OWNED_URLS_REF]
  const rekeyedItems = failedItems.map(item => ({ ...item, id: `att-${++seqRef.current}` }))
  const restoredFiles = draftFilesOf(rekeyedItems)
  for (const item of rekeyedItems) {
    if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
  }
  dr[DR_TEXT_REF].current = rawText
  dr[DR_QUOTES_REF].current = stagedQuotes
  att[ATT_ITEMS_REF].current = rekeyedItems
  dr[DR_SET_TEXT](rawText)
  dr[DR_SET_CARET](rawText.length)
  dr[DR_SET_QUOTES](stagedQuotes)
  att[ATT_SET_ITEMS](rekeyedItems)
  const nextChatKey = rt.chatKey
  const nextDraftId = rt.scopeId
  const nextSessionId = rt.sessionId
  let restoredRev = null
  if (nextDraftId) {
    if (dr[DR_HYDRATED_CHAT_REF].current === nextDraftId) dr[DR_SKIP_NEXT_SAVE_REF].current = true
    restoredRev = persistRestoredDraftWithPending({
      scopeId: nextDraftId,
      part: nextSessionId,
      text: rawText,
      quotes: stagedQuotes,
      files: restoredFiles,
      pendingSend: pendingSendMeta,
    })
  }
  dr[DR_SYNC_SAVED_QUOTES](nextChatKey, stagedQuotes, { forceMemory: !nextDraftId || !isLastDraftPersisted() })
  lruSet(draftSends, nextChatKey, {
    ...draft,
    chatKey: nextChatKey,
    draftScopeId: nextDraftId,
    part: nextSessionId,
    view: dr[DR_VIEW_REF].current,
    editSeq: dr[DR_TEXT_EDIT_SEQ_REF].current,
    textEdited: false,
    items: rekeyedItems,
    files: restoredFiles,
    draftRev: restoredRev,
    localEditId: nextDraftId ? readDraftLocalEditId(nextDraftId) : null,
  }, MAX_DRAFT_REVISIONS)
  setError(errMsg)
}

function handleSendFailure(ctx, snap, failure, identity, draft, sentAt) {
  const rt = ctx[CTX_RT]
  const att = ctx[CTX_ATT]
  const fs = ctx[CTX_FS]
  const [rawText, rawValue, stagedQuotes, value, items, , originDraftId, originChatKey, originSessionId] = snap
  const ownedUrlsRef = att[ATT_OWNED_URLS_REF]
  const uploadResultsRef = att[ATT_UPLOAD_RESULTS_REF]
  const [files, , request, mode] = identity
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
  const isLive = rt.mounted && rt.chatKey === originChatKey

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
    restoreToLiveRollover(ctx, snap, failedItems, draft, pendingSendMeta, errMsg)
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
  const persistedFailed = fs[FS_PUSH](originChatKey, failedEntry)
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
  const [rt, originSessionId, originChatId, originDraftId, originChatKey, disabled, isAgentChat, , onSend, setError, dr, att, , cl] = ctx
  const rawText = dr[DR_TEXT_REF].current ?? ''
  const rawValue = rawText.trim()
  const stagedQuotes = (dr[DR_QUOTES_REF].current ?? []).slice()
  const value = composeQuotedMessage(stagedQuotes, rawValue)
  const items = (att[ATT_ITEMS_REF].current ?? []).slice()
  if ((value === '' && items.length === 0) || disabled) return

  const uploadingItems = items.filter(item => item.status === 'uploading')
  if (uploadingItems.length > 0) {
    for (const item of uploadingItems) {
      if (!att[ATT_UPLOAD_TOKENS_REF].current.has(item.id)) {
        att[ATT_START_UPLOAD](item)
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
  cl[CL_RESET_MENU_STATE]()
  const snap = [rawText, rawValue, stagedQuotes, value, items, originChatId, originDraftId, originChatKey, originSessionId]

  // Stages 1-4: Slash-command interception (/side, /new-part, Bot bare slash, Classic slash)
  if (rawValue.startsWith('/')) {
    const submitEditSeq = dr[DR_EDIT_SEQ_REF]?.current
    const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
    const slashKey = `${originChatKey}\0${submitEditSeq}`
    if (rt.submittingSlash === slashKey) return
    rt.submittingSlash = slashKey
    let handled = false
    try {
      const mod = await ensureSubmitSlash()
      if (!isUntouchedLive(rt, dr, originChatKey, submitEditSeq)) return
      handled = await mod.runSlashCommandStages(ctx, snap, revokeUrl, submitEditSeq, startDraftRev)
    } catch (failure) {
      if (rt.mounted && rt.chatKey === originChatKey) {
        setError(hostText(failure?.message ?? String(failure)))
      }
      return
    } finally {
      if (rt.submittingSlash === slashKey) rt.submittingSlash = null
    }
    if (handled || !isUntouchedLive(rt, dr, originChatKey, submitEditSeq)) return
  }

  // Stage 5: Idempotent send dispatch & optimistic clear
  const sentAt = Date.now()
  const identity = resolveSendIdentity(snap, options)
  const draft = clearComposerOptimistically(ctx, snap, identity)
  const request = identity[2]
  const requestId = request.requestId

  trackInFlightUrls(items, true)
  trackInFlightSend(originChatKey, { requestId, text: value, items, time: sentAt })
  try {
    const sendOptions = {
      request,
      ...(identity[4] ? { fresh: true } : {}),
      ...(identity[3] ? { mode: identity[3] } : {}),
      pendingUploads: att[ATT_UPLOAD_PROMISES_REF].current,
      limits: attachmentLimitsOf(rt.roster),
    }
    await onSend(value, items, sendOptions)
    finishInFlightSend(originChatKey, requestId, { succeeded: true })
    retireFailedSendsByRequestId(originChatKey, requestId)
    // Hand previewUrl cleanup to Chat's pending-message lifecycle on success,
    // and release cached upload results for the submitted attachments.
    const ownedUrlsRef = att[ATT_OWNED_URLS_REF]
    const uploadResultsRef = att[ATT_UPLOAD_RESULTS_REF]
    for (const item of items) {
      if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
      uploadResultsRef.current.delete(item.id)
    }
  } catch (failure) {
    // Stage 6: Failed-send recovery routing
    handleSendFailure(ctx, snap, failure, identity, draft, sentAt)
  } finally {
    trackInFlightUrls(items, false)
  }
}
