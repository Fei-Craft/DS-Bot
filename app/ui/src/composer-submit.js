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
import { lruSet } from '../../../ds-bot/src/shared/lru.js'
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

function clearPlainTextDraft(dr, originChatId, originSessionId) {
  dr[2].current = ''
  dr[1]('')
  dr[3](0)
  if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
}

function clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, items = []) {
  const rt = ctx[0]
  const dr = ctx[10]
  const att = ctx[11]
  const untouchedLive = rt.mounted
    && rt.chatKey === originChatKey
    && dr[12].current === submitEditSeq
  if (untouchedLive) {
    const ownedUrlsRef = att[11]
    for (const item of items) {
      if (!item.previewUrl) continue
      ownedUrlsRef.current.delete(item.previewUrl)
      revokeUrl(item.previewUrl)
    }
    dr[2].current = ''
    if (items.length > 0) {
      att[1].current = []
      att[9]([])
    }
    dr[1]('')
    dr[3](0)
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
  const [rt, originSessionId, originChatId, , originChatKey, disabled, isAgentChat, actions, , setError, dr, att] = ctx
  const rawLine = String(effectiveLine ?? '').trim()
  if (isAgentChat || parseNewPartLine(rawLine) === null) return false
  const stagedQuotes = (dr[5].current ?? []).slice()
  const items = (att[1].current ?? []).slice()
  if (disabled || rt.submittingNewPart) return true

  rt.submittingNewPart = true
  setError(null)
  const submitEditSeq = dr[12].current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
  try {
    const { matchNewPartEnter, submitNewPart } = await import('../../../ds-bot/src/client/new-part-model.js')
    const claim = await matchNewPartEnter(rt.roster, originSessionId, rawLine, {
      attachments: items.length,
      quotes: stagedQuotes.length,
    })
    if (claim === undefined) return false
    await submitNewPart({
      roster: rt.roster,
      sessionId: originSessionId,
      line: rawLine,
      attachments: items,
      quotes: stagedQuotes.length,
      actions,
    })
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
    return true
  } catch (failure) {
    if (rt.mounted && rt.chatKey === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    rt.submittingNewPart = false
  }
}

async function trySideCommandStage(ctx, snap) {
  const rt = ctx[0]
  const actions = ctx[7]
  const setError = ctx[9]
  const dr = ctx[10]
  const [, rawValue, , , items, originChatId, , originChatKey, originSessionId] = snap
  if (rt.submittingSide) return true
  rt.submittingSide = true
  const submitEditSeq = dr[12].current
  const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
  try {
    const { matchSideEnter, parseSideLine, submitSide } = await import('../../../ds-bot/src/client/side-model.js')
    const parsedSide = parseSideLine(rawValue)
    const claim = parsedSide !== null
      ? await matchSideEnter(rt.roster, originSessionId, rawValue, { attachments: items.length })
      : undefined
    if (claim === undefined) return false
    await submitSide({
      call: actions?.sideCall ?? call,
      roster: rt.roster,
      sessionId: originSessionId,
      args: parsedSide.args,
      attachments: items,
      open: sideChatId => actions?.openSideChat?.(originSessionId, sideChatId),
    })
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
    return true
  } catch (failure) {
    if (rt.mounted && rt.chatKey === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
    return true
  } finally {
    rt.submittingSide = false
  }
}

async function tryBotBareSlashStage(ctx, snap) {
  const rt = ctx[0]
  const actions = ctx[7]
  const setError = ctx[9]
  const [, rawValue, , , , originChatId, , originChatKey, originSessionId] = snap
  const bare = rawValue.toLowerCase()
  const menusMod = await loadComposerMenus().catch(() => null)
  if (!menusMod) return false
  const commands = menusMod.buildSlashCommands({ roster: rt.roster, sessionId: originSessionId, actions })
  const matched = commands.find(cmd => cmd.kind !== 'insert'
    && typeof cmd.run === 'function'
    && (cmd.name.toLowerCase() === bare
      || (Array.isArray(cmd.aliases) && cmd.aliases.some(alias => `/${alias}`.toLowerCase() === bare))))
  if (!matched) return false
  clearPlainTextDraft(ctx[10], originChatId, originSessionId)
  try {
    await matched.run()
  } catch (failure) {
    if (rt.mounted && rt.chatKey === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
  }
  return true
}

function tryClassicLocalCommand(ctx, snap, rawToken, lowerToken) {
  const actions = ctx[7]
  const cl = ctx[13]
  const clear = () => clearPlainTextDraft(ctx[10], snap[5], snap[8])
  if (lowerToken === 'model' || rawToken === '模型') {
    clear()
    cl[26]()
    return true
  }
  if (lowerToken === 'file' || rawToken === '文件') {
    clear()
    cl[28]()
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

async function runResolvedClassicCommand(ctx, snap, resolved, hasArgs, rest, submitEditSeq, startDraftRev) {
  const cl = ctx[13]
  const [, , , , items, originChatId, , originChatKey, originSessionId] = snap
  if (!hasArgs && items.length === 0 && resolved.name === 'permission') {
    clearPlainTextDraft(ctx[10], originChatId, originSessionId)
    cl[27]()
    return
  }
  if (!hasArgs && items.length === 0 && resolved.name === 'feedback') {
    clearPlainTextDraft(ctx[10], originChatId, originSessionId)
    cl[29]()
    return
  }
  const ok = await cl[2](`/${resolved.name}${rest}`, items)
  if (!ok) return
  clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, items)
}

async function tryClassicSlashStage(ctx, snap) {
  const rt = ctx[0]
  const actions = ctx[7]
  const dr = ctx[10]
  const cl = ctx[13]
  const [, rawValue, , , items, originChatId, , originChatKey, originSessionId] = snap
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
  const runningCommandForRef = cl[24]
  if (runningCommandForRef.current === originChatKey) return true
  runningCommandForRef.current = originChatKey
  try {
    const submitEditSeq = dr[12].current
    const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
    const commands = cl[23].current === originSessionId
      ? cl[22].current
      : await cl[25]()
    const resolved = resolveClassicCommand(rawToken, commands)
    if (resolved) {
      await runResolvedClassicCommand(ctx, snap, resolved, hasArgs, rest, submitEditSeq, startDraftRev)
      return true
    }
    const stillValid = rt.mounted
      && rt.chatKey === originChatKey
      && dr[12].current === submitEditSeq
    return !stillValid
  } finally {
    if (runningCommandForRef.current === originChatKey) {
      runningCommandForRef.current = null
    }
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
  const rt = ctx[0]
  const dr = ctx[10]
  const att = ctx[11]
  const [rawText, , stagedQuotes, value, items, , originDraftId, originChatKey, originSessionId] = snap
  const [files, previous, request, mode] = identity
  const preSubmitDraftRev = originDraftId ? readDraftRev(originDraftId) : null
  const preSubmitLocalEditId = originDraftId ? readDraftLocalEditId(originDraftId) : null
  const draft = {
    chatKey: originChatKey,
    draftScopeId: originDraftId,
    part: originSessionId,
    view: dr[15].current,
    editSeq: dr[13].current,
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
  dr[2].current = ''
  dr[5].current = []
  att[1].current = []
  dr[1]('')
  dr[3](0)
  dr[11]([])
  att[9]([])
  if (originDraftId) {
    if (dr[14].current === originDraftId) dr[16].current = true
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
      syncQuotes: dr[17],
    })
  } else {
    dr[17](originChatKey, [])
  }
  return draft
}

function isLiveRollover(ctx, originSessionId) {
  const rt = ctx[0]
  const dr = ctx[10]
  const att = ctx[11]
  if (!rt.mounted || dr[2].current !== '' || (dr[5].current?.length ?? 0) > 0 || (att[1].current?.length ?? 0) > 0) {
    return false
  }
  const active = rt.roster?.byId?.[rt.sessionId] ?? rt.roster?.roomsById?.[rt.sessionId]
  return active?.parts?.includes(originSessionId) === true || active?.ownParts?.includes(originSessionId) === true
}

function restoreToLiveRollover(ctx, snap, failedItems, draft, pendingSendMeta, errMsg) {
  const rt = ctx[0]
  const setError = ctx[9]
  const dr = ctx[10]
  const att = ctx[11]
  const [rawText, , stagedQuotes] = snap
  const seqRef = att[10]
  const ownedUrlsRef = att[11]
  const rekeyedItems = failedItems.map(item => ({ ...item, id: `att-${++seqRef.current}` }))
  const restoredFiles = draftFilesOf(rekeyedItems)
  for (const item of rekeyedItems) {
    if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
  }
  dr[2].current = rawText
  dr[5].current = stagedQuotes
  att[1].current = rekeyedItems
  dr[1](rawText)
  dr[3](rawText.length)
  dr[11](stagedQuotes)
  att[9](rekeyedItems)
  const nextChatKey = rt.chatKey
  const nextDraftId = rt.scopeId
  const nextSessionId = rt.sessionId
  let restoredRev = null
  if (nextDraftId) {
    if (dr[14].current === nextDraftId) dr[16].current = true
    restoredRev = persistRestoredDraftWithPending({
      scopeId: nextDraftId,
      part: nextSessionId,
      text: rawText,
      quotes: stagedQuotes,
      files: restoredFiles,
      pendingSend: pendingSendMeta,
    })
  }
  dr[17](nextChatKey, stagedQuotes, { forceMemory: !nextDraftId || !isLastDraftPersisted() })
  lruSet(draftSends, nextChatKey, {
    ...draft,
    chatKey: nextChatKey,
    draftScopeId: nextDraftId,
    part: nextSessionId,
    view: dr[15].current,
    editSeq: dr[13].current,
    textEdited: false,
    items: rekeyedItems,
    files: restoredFiles,
    draftRev: restoredRev,
    localEditId: nextDraftId ? readDraftLocalEditId(nextDraftId) : null,
  }, MAX_DRAFT_REVISIONS)
  setError(errMsg)
}

function handleSendFailure(ctx, snap, failure, identity, draft, sentAt) {
  const rt = ctx[0]
  const att = ctx[11]
  const fs = ctx[12]
  const [rawText, rawValue, stagedQuotes, value, items, , originDraftId, originChatKey, originSessionId] = snap
  const ownedUrlsRef = att[11]
  const uploadResultsRef = att[13]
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
  const persistedFailed = fs[5](originChatKey, failedEntry)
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
  const rawText = dr[2].current ?? ''
  const rawValue = rawText.trim()
  const stagedQuotes = (dr[5].current ?? []).slice()
  const value = composeQuotedMessage(stagedQuotes, rawValue)
  const items = (att[1].current ?? []).slice()
  if ((value === '' && items.length === 0) || disabled) return

  const uploadingItems = items.filter(item => item.status === 'uploading')
  if (uploadingItems.length > 0) {
    for (const item of uploadingItems) {
      if (!att[14].current.has(item.id)) {
        att[17](item)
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
  cl[20]()
  const snap = [rawText, rawValue, stagedQuotes, value, items, originChatId, originDraftId, originChatKey, originSessionId]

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
  const request = identity[2]
  const requestId = request.requestId

  trackInFlightUrls(items, true)
  trackInFlightSend(originChatKey, { requestId, text: value, items, time: sentAt })
  try {
    const sendOptions = {
      request,
      ...(identity[4] ? { fresh: true } : {}),
      ...(identity[3] ? { mode: identity[3] } : {}),
      pendingUploads: att[12].current,
      limits: attachmentLimitsOf(rt.roster),
    }
    await onSend(value, items, sendOptions)
    finishInFlightSend(originChatKey, requestId, { succeeded: true })
    retireFailedSendsByRequestId(originChatKey, requestId)
    // Hand previewUrl cleanup to Chat's pending-message lifecycle on success,
    // and release cached upload results for the submitted attachments.
    const ownedUrlsRef = att[11]
    const uploadResultsRef = att[13]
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
