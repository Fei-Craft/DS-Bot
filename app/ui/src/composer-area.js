import { setDeepViewDraftSnapshot, setDeepViewInputActions } from './lazy-client/deep-view-host-bridge.js'
import { createChunkLoader } from './retryable-lazy.js'
import { memo } from './memo.js'
import { createElement as h, Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { call } from '../../../ds-bot/src/client/api.js'
import { ComposerPlus, ComposerVoice } from '../../../ds-bot/src/client/composer.js'
import { NO_CONTROLS_SUBSCRIBE, sessionControlsEqual } from './session-controls-store.js'
import {
  chatOfSession,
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
import { lruGet, lruSet } from '../../../ds-bot/src/shared/lru.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { isImeComposing, runningEnterMode, sendsOnEnter, submitModeForKey } from '../../../ds-bot/src/client/enter-key.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ArrowUpIcon, CloseIcon, StopIcon } from '../../../ds-bot/src/client/icons.js'
import { hasEscapeLayer } from '../../../ds-bot/src/client/overlay-hooks.js'
import { foldPastedText, pastedName } from '../../../ds-bot/src/client/paste-card.js'
import { mergeRescuedDraft, readRescuedForChat } from '../../../ds-bot/src/client/question-draft.js'
import { DELIVERY_PHASE, classifyRpcFailure } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId } from '../../../ds-bot/src/client/send-request.js'
import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { parseNewPartLine } from '../../../ds-bot/src/shared/new-part-syntax.js'
import { composeQuotedMessage } from '../../../ds-bot/src/client/text-annotation.js'
import { ClassicControls, ContextMeter } from './classic-controls.js'
import { ClassicSessionFeedbackDialog } from './classic-feedback.js'
import { ComposerMenu, activeComposerTrigger, applyTriggerText, composerOptionId, loadComposerMenus, resolveClassicCommand, useComposerMenusModule } from './composer-menus.js'
import { AgentComposerPlus, ComposerAttachments, ComposerQuotes } from './composer-rails.js'
import { ImageLightbox } from './image-lightbox.js'
import {
  FailedSendBar,
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  deleteFailedSend,
  endFailedSendRetry,
  finishInFlightSend,
  getFailedSends,
  heldFailedUrls,
  inFlightUrls,
  notifyFailedSends,
  pruneFailedSends,
  registerDraftConfirmReconciler,
  retireFailedSendsByRequestId,
  revokeUrl,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
  upsertFailedSend,
} from './failed-send-bar.js'
import { DesktopQueueDock } from './queue-dock.js'
import { CardErrorBoundary } from './error-boundary.js'
import { CONVERSATION_INPUT_RIGHT_SLOT, SlotEntryView, slots, useSlotEntries } from './slots.js'
import { SubagentReadOnlyBar } from './subagent-viewer.js'

const STAGED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const IMAGE_MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
})
const UPLOAD_TRANSIENT_RETRY_DELAY_MS = 250

function normalizeAttachmentMediaType(file) {
  const raw = typeof file?.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : ''
  if (raw !== '') return raw
  const name = typeof file?.name === 'string' ? file.name.trim() : ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase()
    if (Object.hasOwn(IMAGE_MIME_BY_EXT, ext)) return IMAGE_MIME_BY_EXT[ext]
  }
  return ''
}

function isTransientUploadFailure(error, signal) {
  if (!error || signal?.aborted) return false
  if (error.name === 'AbortError') return true
  if (error.transport === true) return true
  return error.code === 'bot/network' || error.code === 'bot/unavailable'
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeUploadAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(makeUploadAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer?.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}
const FALLBACK_MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
// Fallback matching host STAGED_TOTAL_MAX (64 MB) when host limits are not yet hydrated.
const FALLBACK_MAX_BATCH_BYTES = 64 * 1024 * 1024
const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)

const posOr = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback)

export function attachmentLimitsOf(roster) {
  const raw = roster?.imageLimits
  return {
    maxImageBytes: posOr(raw?.maxImageBytes, FALLBACK_MAX_ATTACHMENT_BYTES),
    maxFileBytes: posOr(raw?.maxFileBytes, FALLBACK_MAX_ATTACHMENT_BYTES),
    maxBatchBytes: posOr(raw?.maxBatchBytes, FALLBACK_MAX_BATCH_BYTES),
    maxImagesPerMessage: posOr(raw?.maxImagesPerMessage, null),
    maxMessageImageBytes: posOr(raw?.maxMessageImageBytes, null),
    imageTypes: Array.isArray(raw?.mediaTypes) && raw.mediaTypes.length > 0 ? new Set(raw.mediaTypes) : STAGED_IMAGE_TYPES,
  }
}
const EMPTY_OBJ = {}
const EMPTY_LIST = Object.freeze([])
const EMPTY_WORK = { bots: {}, approvals: [] }
const EMPTY_SESSIONS = { ids: [], byId: {} }
const CONNECTED_STATE = Object.freeze({ status: 'connected' })
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_SESSIONS_HOOK = selector => selector(EMPTY_SESSIONS)
const NO_CONN_HOOK = selector => selector(CONNECTED_STATE)

const MemoDesktopQueueDock = /* @__PURE__ */ memo(DesktopQueueDock)
const MemoSubagentReadOnlyBar = /* @__PURE__ */ memo(SubagentReadOnlyBar)

export { clearFailedSends, pruneFailedSends }

let failedSendSeq = 0
const SUBMIT_STEER_GUARD_MS = 250
const liveWithdrawByChat = new Map()
const liveDraftsByChat = new Map()
// Per-chat revision tracking ownership of the saved draft slot so a late unmounted send
// failure never overwrites a newer draft written after switching chats. Values come from
// one module-level sequence: evicting a chat's slot can never make a later revision reuse 1.
const draftRevisions = new Map()
const draftSends = new Map()
const sameSendDraft = (draft, chatKey, text, files) => draft?.chatKey === chatKey && draft.text === text
  && draft.files.length === files.length && draft.files.every((item, i) => item.file === files[i].file)
const MAX_DRAFT_REVISIONS = 256
let draftRevisionSeq = 0
const nextDraftRevision = () => ++draftRevisionSeq
const sameDraftFile = (a, b) => a.file === b.file && a.pastedText === b.pastedText
const sameDraftQuote = (a, b) => a.id === b.id && a.quote === b.quote && a.note.trim() === b.note.trim()
const sameDraftQuoteContent = (a, b) => a.quote === b.quote && (a.note ?? '').trim() === (b.note ?? '').trim()
const sameDraftFiles = (a, b) => a.length === b.length && a.every((item, i) => sameDraftFile(item, b[i]))
const sameDraftQuotes = (a, b) => a.length === b.length && a.every((item, i) => sameDraftQuote(item, b[i]))
const sameDraftQuotesByContent = (a, b) => a.length === b.length && a.every((item, i) => sameDraftQuoteContent(item, b[i]))
const sameSubmittedComposer = (text, files, quotes, submitted, { byContentQuotes = false } = {}) => !submitted.textEdited && text === submitted.rawText
  && sameDraftFiles(files, submitted.files)
  && (byContentQuotes ? sameDraftQuotesByContent(quotes ?? [], submitted.quotes ?? []) : sameDraftQuotes(quotes ?? [], submitted.quotes ?? []))
const draftRevision = id => lruGet(draftRevisions, id)?.revision
const draftFilesOf = items => items.map(item => ({
  kind: item.isImage ? 'image' : 'file',
  file: item.file,
  ...(item.pastedText ? { pastedText: item.pastedText } : {}),
}))
function withoutSentParts(current, sent, matches) {
  const remaining = sent.slice()
  return current.filter(item => {
    const index = remaining.findIndex(part => matches(item, part))
    if (index < 0) return true
    remaining.splice(index, 1)
    return false
  })
}
const applyConditionalDraftUpdate = ({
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
let lastDraftPersisted = true
const writeDraft = (entry) => {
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

function readSavedDraftText(chatId, opts) {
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

function makeUploadAbortError() {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
}

function markPreSendFailure(error) {
  if (!error || typeof error !== 'object' || error.name === 'AbortError') return error
  if (error.phase === DELIVERY_PHASE.NOT_DELIVERED) return error
  try {
    error.phase = DELIVERY_PHASE.NOT_DELIVERED
    return error
  } catch {
    return Object.assign(new Error(error.message ?? String(error)), {
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.transport !== undefined ? { transport: error.transport } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
      cause: error,
      phase: DELIVERY_PHASE.NOT_DELIVERED,
    })
  }
}

const loadComposerUpload = createChunkLoader(
  () => import('./composer-upload.js'),
  /\/composer-upload(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
let composerUploadPromise = null
let composerUploadAttempt = 0
function ensureComposerUpload() {
  if (!composerUploadPromise) {
    const attempt = composerUploadAttempt
    composerUploadPromise = loadComposerUpload(attempt).catch((error) => {
      composerUploadPromise = null
      composerUploadAttempt += 1
      throw markPreSendFailure(error)
    })
  }
  return composerUploadPromise
}
const uploadHelpers = () => ({
  bytesToBase64,
  makeUploadAbortError,
  markPreSendFailure,
  stagedByteCost,
  fallbackMaxBatchBytes: FALLBACK_MAX_BATCH_BYTES,
})

export async function stageSingleAttachment(item, actions, opts = {}) {
  if (opts?.signal?.aborted) throw makeUploadAbortError()
  const mod = await ensureComposerUpload().catch((error) => {
    if (opts?.signal?.aborted) throw makeUploadAbortError()
    throw error
  })
  if (opts?.signal?.aborted) throw makeUploadAbortError()
  return mod.stageSingleAttachment(item, actions, opts, uploadHelpers())
}

export async function stageAttachmentItems(items, actions, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return { images: [], files: [], hadPreStaged: false, stagedById: new Map() }
  if (!opts.forceReupload && items.every(item => typeof item?.stagedId === 'string' && item.stagedId !== '')) {
    const maxBatch = opts.limits?.maxBatchBytes ?? FALLBACK_MAX_BATCH_BYTES
    const batchCost = items.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    const imageItems = items.filter(item => item.isImage)
    const tooManyImages = Number.isFinite(opts.limits?.maxImagesPerMessage) && imageItems.length > opts.limits.maxImagesPerMessage
    const totalImgBytes = imageItems.reduce((sum, item) => sum + (Number.isFinite(item.size) ? item.size : 0), 0)
    const imagesTooLarge = Number.isFinite(opts.limits?.maxMessageImageBytes) && totalImgBytes > opts.limits.maxMessageImageBytes
    if (batchCost <= maxBatch && !tooManyImages && !imagesTooLarge) {
      const images = []
      const files = []
      const stagedById = new Map()
      for (const item of items) {
        if (item?.id) stagedById.set(item.id, item.stagedId)
        if (item.isImage) images.push(item.stagedId)
        else files.push(item.stagedId)
      }
      return { images, files, hadPreStaged: true, stagedById }
    }
  }
  const mod = await ensureComposerUpload()
  return mod.stageAttachmentItems(items, actions, opts, uploadHelpers())
}

export function bytesToBase64(bytes) {
  if (typeof globalThis.btoa === 'function') {
    const CHUNK = 0x2000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    }
    return globalThis.btoa(binary)
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64')
  }
  return ''
}

/**
 * Extracts attachable files from a drop or paste `DataTransfer`, skipping directories
 * detected via `webkitGetAsEntry()?.isDirectory` so folders are never read as 0-byte files.
 */
export function extractDroppedFiles(dataTransfer) {
  if (!dataTransfer) return { files: [], skippedDirs: 0 }
  const files = []
  let skippedDirs = 0
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : []
  if (items.length > 0) {
    let sawFileItem = false
    for (const item of items) {
      if (item?.kind !== 'file') continue
      sawFileItem = true
      if (typeof item.webkitGetAsEntry === 'function') {
        try {
          const entry = item.webkitGetAsEntry()
          if (entry?.isDirectory === true) {
            skippedDirs += 1
            continue
          }
        } catch { /* ignore unavailable entry */ }
      }
      if (typeof item.getAsFile === 'function') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (sawFileItem || skippedDirs > 0) return { files, skippedDirs }
  }
  return { files: dataTransfer.files ? Array.from(dataTransfer.files) : [], skippedDirs: 0 }
}

function filesFromClipboard(clipboardData) {
  return extractDroppedFiles(clipboardData)
}

// What the Bot views' voice/quote/paste/deep-view helpers ask of a composer:
// where the caret is, replacing or inserting text, persisting draft, and focusing the textarea.
function useInput(bridgeRef, textRef, onEdit, insertQuote, persistDraft) {
  return useMemo(() => ({
    insertQuote,
    captureInsertion: () => bridgeRef.current?.captureInsertion?.() ?? null,
    setDraft: (value) => {
      const nextText = String(value ?? '')
      const nextCaret = nextText.length
      onEdit?.()
      textRef.current = nextText
      bridgeRef.current?.setText?.(nextText, { caret: nextCaret, focus: true })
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
      bridgeRef.current?.setText?.(nextText, { caret: nextCaret, focus: true })
      return true
    },
  }), [bridgeRef, textRef, onEdit, insertQuote, persistDraft])
}

export function supportsFieldSizing() {
  return typeof globalThis.CSS?.supports === 'function' && globalThis.CSS.supports('field-sizing', 'content')
}

function countNewlines(str) {
  let count = 0
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) count += 1
  }
  return count
}

export const ComposerInput = /* @__PURE__ */ memo(function ComposerInput({
  bridgeRef,
  initialText,
  textRef,
  textOwnerChatKeyRef,
  quotesRef,
  attachmentsRef,
  lastEscAtRef,
  steeringRef,
  lastSubmitAtRef,
  sessionId,
  chatKey,
  placeholder,
  disabled,
  running,
  isAgentChat,
  isRoomChat,
  isSubagent,
  enterToSend,
  runningEnter,
  hasNonTextDraft,
  userQueuedIds,
  roster,
  sessions,
  actions,
  planActive,
  ensureClassicCommands,
  runClassicCommand,
  openModelPicker,
  openFilePicker,
  openPermissionPicker,
  openSessionFeedback,
  noteTextEdit,
  saveDraftNow,
  onDraftFlagsChange,
  onPaste,
  onRemoveQuote,
  onSubmit,
  onExecuteNewPart,
  onClearError,
  onReportError,
  menuPortalRef,
}) {
  const initialOwnedText = textOwnerChatKeyRef.current === chatKey ? (textRef.current ?? initialText) : ''
  const [text, setText] = useState(() => initialOwnedText)
  const renderedTextRef = useRef(text)
  renderedTextRef.current = text
  const [textOwnerChatKey, setTextOwnerChatKey] = useState(() => textOwnerChatKeyRef.current)
  const [caret, setCaret] = useState(() => initialOwnedText.length)
  const [menuIndex, setMenuIndex] = useState(0)
  const [dismissedKey, setDismissedKey] = useState(null)
  const [referenceTrigger, setReferenceTrigger] = useState(null)
  const [classicCommands, setClassicCommands] = useState(EMPTY_LIST)
  const [classicSkills, setClassicSkills] = useState(EMPTY_LIST)
  const [classicFilesState, setClassicFilesState] = useState({ sessionId: null, query: null, files: EMPTY_LIST })

  const field = useRef(null)
  const caretRef = useRef(initialOwnedText.length)
  const mountedRef = useRef(true)
  const sessionIdRef = useRef(sessionId)
  const prevInputSessionIdRef = useRef(sessionId)
  const chatKeyRef = useRef(chatKey)
  chatKeyRef.current = chatKey
  const fileQuerySeq = useRef(0)
  const skillsLoadedForRef = useRef(null)
  const skillsPromiseRef = useRef(null)
  useLayoutEffect(() => {
    if (prevInputSessionIdRef.current === sessionId) return
    prevInputSessionIdRef.current = sessionId
    skillsLoadedForRef.current = null
    skillsPromiseRef.current = null
    fileQuerySeq.current += 1
  }, [sessionId])
  sessionIdRef.current = sessionId
  const isStaleChatText = textOwnerChatKey !== chatKey
  const composingRef = useRef(false)
  const compositionEndAtRef = useRef(0)
  const lastFlagsRef = useRef({
    hasText: initialOwnedText.trim() !== '',
    isMultiline: initialOwnedText.includes('\n'),
  })
  const resizeStateRef = useRef({
    height: null,
    baseHeight: null,
    newlineCount: countNewlines(initialOwnedText),
    length: initialOwnedText.length,
    wrapped: false,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const notifyDraftFlags = useCallback((nextText) => {
    const hasText = nextText.trim() !== ''
    const isMultiline = nextText.includes('\n')
    if (lastFlagsRef.current.hasText !== hasText || lastFlagsRef.current.isMultiline !== isMultiline) {
      lastFlagsRef.current = { hasText, isMultiline }
      onDraftFlagsChange(hasText, isMultiline)
    }
  }, [onDraftFlagsChange])

  const applyText = useCallback((nextText, { caret: nextCaret = nextText.length, resetTrigger = false, focus = false } = {}) => {
    textRef.current = nextText
    textOwnerChatKeyRef.current = chatKeyRef.current
    caretRef.current = nextCaret
    setText(nextText)
    setTextOwnerChatKey(chatKeyRef.current)
    setCaret(nextCaret)
    if (resetTrigger) {
      setReferenceTrigger(null)
      setDismissedKey(null)
    }
    notifyDraftFlags(nextText)
    if (focus) {
      const restore = () => {
        const node = field.current
        if (!node) return
        node.focus?.({ preventScroll: true })
        node.setSelectionRange?.(nextCaret, nextCaret)
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
      else restore()
    }
  }, [textRef, notifyDraftFlags])

  const isComposing = useCallback((event) => isImeComposing(event)
    || composingRef.current
    || (compositionEndAtRef.current > 0 && Date.now() - compositionEndAtRef.current < 50), [])

  const ensureClassicSkills = useCallback(async () => {
    if (!sessionId || typeof actions?.sessionSkills !== 'function') return EMPTY_LIST
    if (skillsLoadedForRef.current === sessionId) return EMPTY_LIST
    if (skillsPromiseRef.current?.sessionId === sessionId) return skillsPromiseRef.current.promise
    const targetSession = sessionId
    const promise = Promise.resolve(actions.sessionSkills(targetSession))
      .then((value) => {
        const list = Array.isArray(value?.skills) ? value.skills : EMPTY_LIST
        if (mountedRef.current && sessionIdRef.current === targetSession) {
          skillsLoadedForRef.current = targetSession
          setClassicSkills(list)
        }
        return list
      })
      .catch(() => EMPTY_LIST)
      .finally(() => {
        if (skillsPromiseRef.current?.promise === promise) skillsPromiseRef.current = null
      })
    skillsPromiseRef.current = { sessionId: targetSession, promise }
    return promise
  }, [sessionId, actions])

  const ensureClassicCommandsRef = useRef(ensureClassicCommands)
  ensureClassicCommandsRef.current = ensureClassicCommands
  const ensureClassicSkillsRef = useRef(ensureClassicSkills)
  ensureClassicSkillsRef.current = ensureClassicSkills

  useEffect(() => {
    setClassicCommands(EMPTY_LIST)
    setClassicSkills(EMPTY_LIST)
    setClassicFilesState({ sessionId: null, query: null, files: EMPTY_LIST })
  }, [sessionId])

  useEffect(() => {
    if (isStaleChatText) return
    setDeepViewDraftSnapshot(text, 'plain')
  }, [text, chatKey, isStaleChatText])
  useEffect(() => () => setDeepViewDraftSnapshot('', 'plain'), [])
  useEffect(() => {
    if (isStaleChatText) return
    saveDraftNow()
  }, [text, saveDraftNow, isStaleChatText])

  const measureTextareaHeight = useCallback((node, value, forceShrink = false) => {
    if (!node || supportsFieldSizing()) return
    const prev = resizeStateRef.current
    if (!value) {
      if (node.style.height !== '') node.style.height = ''
      prev.height = null
      prev.newlineCount = 0
      prev.length = 0
      prev.wrapped = false
      return
    }
    const newlines = countNewlines(value)
    const length = value.length
    const mightShrink = forceShrink
      || newlines < prev.newlineCount
      || (prev.wrapped && length <= prev.length)
      || (prev.newlineCount > 0 && length < prev.length)
      || (prev.baseHeight === null && prev.height !== null && length < prev.length)
    if (mightShrink) {
      node.style.height = 'auto'
      const nextHeight = node.scrollHeight
      if (nextHeight > 0) {
        const nextStyle = `${nextHeight}px`
        if (node.style.height !== nextStyle) node.style.height = nextStyle
        prev.height = nextHeight
        if (newlines === 0 && prev.baseHeight === null) prev.baseHeight = nextHeight
        prev.wrapped = newlines === 0 && prev.baseHeight !== null && nextHeight > prev.baseHeight
      } else {
        node.style.height = ''
        prev.height = null
        prev.wrapped = false
      }
    } else {
      const nextHeight = node.scrollHeight
      if (nextHeight > 0) {
        if (prev.height === null) {
          const clientH = node.clientHeight
          if (newlines === 0) {
            if (clientH > 0) {
              prev.baseHeight = clientH
              prev.wrapped = nextHeight > clientH
            } else if (length <= 2) {
              prev.baseHeight = nextHeight
              prev.wrapped = false
            } else {
              prev.wrapped = false
            }
          }
          prev.height = nextHeight
          if (clientH === 0 || nextHeight > clientH) {
            const nextStyle = `${nextHeight}px`
            if (node.style.height !== nextStyle) node.style.height = nextStyle
          }
        } else if (nextHeight > prev.height) {
          const nextStyle = `${nextHeight}px`
          if (node.style.height !== nextStyle) node.style.height = nextStyle
          prev.height = nextHeight
          if (newlines === 0 && prev.baseHeight !== null && nextHeight > prev.baseHeight) {
            prev.wrapped = true
          }
        }
      }
    }
    prev.newlineCount = newlines
    prev.length = length
  }, [])

  useLayoutEffect(() => {
    measureTextareaHeight(field.current, text, false)
  }, [text, measureTextareaHeight])

  // In the JS resize fallback (!supportsFieldSizing), recalculate textarea height whenever
  // the composer width changes while a draft is present so wrapped lines grow or unwrap
  // cleanly without allocating idle ResizeObservers on empty composers.
  const hasInputText = text.length > 0
  useEffect(() => {
    const node = field.current
    if (!hasInputText || !node || supportsFieldSizing()) return undefined
    let lastWidth = node.clientWidth || 0
    let sawZeroWidth = false
    const checkWidth = (observedWidth) => {
      const nextWidth = typeof observedWidth === 'number' && Number.isFinite(observedWidth)
        ? Math.round(observedWidth)
        : (node.clientWidth || 0)
      if (nextWidth <= 0) {
        lastWidth = 0
        sawZeroWidth = true
        return
      }
      if (lastWidth <= 0) {
        lastWidth = nextWidth
        const wasHidden = sawZeroWidth
        sawZeroWidth = false
        const currentText = textRef.current ?? ''
        if (currentText && (wasHidden || resizeStateRef.current.height === null)) {
          measureTextareaHeight(node, currentText, true)
        }
        return
      }
      if (nextWidth === lastWidth) return
      lastWidth = nextWidth
      const currentText = textRef.current ?? ''
      if (currentText) measureTextareaHeight(node, currentText, true)
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver((entries) => {
        const entryWidth = entries?.[0]?.contentRect?.width
        checkWidth(entryWidth)
      })
      ro.observe(node)
      return () => { ro.disconnect() }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onWinResize = () => checkWidth(node.clientWidth)
      window.addEventListener('resize', onWinResize)
      return () => { window.removeEventListener('resize', onWinResize) }
    }
    return undefined
  }, [hasInputText, measureTextareaHeight, textRef])

  const mountedFocusRef = useRef(false)
  useEffect(() => {
    const isMount = !mountedFocusRef.current
    mountedFocusRef.current = true
    if (disabled) return
    if (typeof document !== 'undefined') {
      if (document.querySelector?.('[aria-modal="true"]')) return
      const activeEl = document.activeElement
      if (activeEl && activeEl !== document.body && activeEl !== document.documentElement && activeEl !== field.current
        && typeof activeEl.closest === 'function') {
        const activeTerm = activeEl.closest('.dsb-term')
        const staleOtherTerm = isMount && activeTerm && sessionId
          && activeTerm.getAttribute?.('data-session-id')
          && activeTerm.getAttribute('data-session-id') !== sessionId
        if (!staleOtherTerm && activeEl.closest('.dsb-term, textarea, input, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) {
          return
        }
      }
    }
    field.current?.focus?.({ preventScroll: true })
  }, [chatKey, sessionId, disabled])

  // Composer trigger menus: "+ → Reference a chat", "@mention" / "@file", and "/command" (+ skills/files).
  const rawTrigger = (disabled || isStaleChatText) ? null : (referenceTrigger
    ? { kind: 'reference', start: referenceTrigger.start, end: referenceTrigger.end, query: '' }
    : activeComposerTrigger(text, caret, { fileMentions: true }))
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}` : null
  const trigger = rawTrigger && dismissedKey !== triggerKey ? rawTrigger : null

  useEffect(() => {
    if (isStaleChatText || trigger?.kind !== 'command') return
    const targetSession = sessionId
    if (isAgentChat) {
      void Promise.resolve(ensureClassicCommandsRef.current()).then((list) => {
        if (mountedRef.current && sessionIdRef.current === targetSession && Array.isArray(list)) {
          setClassicCommands(list)
        }
      })
    }
    void ensureClassicSkillsRef.current()
  }, [isStaleChatText, isAgentChat, sessionId, trigger?.kind])

  useEffect(() => {
    if (isStaleChatText || !trigger || (trigger.kind !== 'mention' && !(isAgentChat && trigger.kind === 'command'))) return undefined
    if (typeof actions?.sessionFiles !== 'function') return undefined
    const targetSessionId = sessionId
    const targetQuery = trigger.query ?? ''
    const seq = ++fileQuerySeq.current
    void Promise.resolve(actions.sessionFiles(targetSessionId, targetQuery))
      .then((res) => {
        if (mountedRef.current && fileQuerySeq.current === seq && sessionIdRef.current === targetSessionId && Array.isArray(res?.files)) {
          setClassicFilesState({ sessionId: targetSessionId, query: targetQuery, files: res.files })
        }
      })
      .catch(() => {})
    return () => { fileQuerySeq.current += 1 }
  }, [isStaleChatText, isAgentChat, sessionId, trigger?.kind, trigger?.query, actions])

  const activeFileQuery = trigger && (trigger.kind === 'mention' || (isAgentChat && trigger.kind === 'command'))
    ? (trigger.query ?? '')
    : null
  const currentClassicFiles = activeFileQuery !== null
    && classicFilesState.sessionId === sessionId
    && classicFilesState.query === activeFileQuery
    ? classicFilesState.files
    : EMPTY_LIST

  const classicCatalog = useMemo(() => ({
    commands: isAgentChat ? classicCommands : EMPTY_LIST,
    skills: classicSkills,
    files: currentClassicFiles,
    planActive,
  }), [isAgentChat, classicCommands, classicSkills, currentClassicFiles, planActive])

  const composerMenus = useComposerMenusModule(Boolean(trigger))
  const menuItems = useMemo(() => (trigger && composerMenus
    ? composerMenus.buildComposerMenuItems({
      mode: trigger.kind,
      query: trigger.query,
      quoted: trigger.quoted === true,
      roster,
      sessions,
      sessionId,
      actions,
      classicCatalog,
      onRunCommand: line => { void runClassicCommand(line) },
      onOpenModel: isAgentChat ? openModelPicker : null,
      onAttachFile: isAgentChat ? openFilePicker : null,
      onOpenPermission: isAgentChat ? openPermissionPicker : null,
      onOpenFeedback: isAgentChat ? openSessionFeedback : null,
    })
    : []), [trigger, composerMenus, roster, sessions, sessionId, actions, classicCatalog, runClassicCommand, isAgentChat, openModelPicker, openFilePicker, openPermissionPicker, openSessionFeedback])
  const clampedMenuIndex = menuItems.length > 0 ? Math.max(0, Math.min(menuIndex, menuItems.length - 1)) : 0
  const menuOpenRef = useRef(false)
  menuOpenRef.current = menuItems.length > 0
  useEffect(() => { setMenuIndex(0) }, [triggerKey])

  const bridge = useMemo(() => ({
    getText: () => textRef.current ?? '',
    setText: applyText,
    syncOwnerChatKey: () => {
      const owned = textRef.current ?? ''
      if (renderedTextRef.current !== owned) {
        applyText(owned, { caret: owned.length })
        return
      }
      textOwnerChatKeyRef.current = chatKeyRef.current
      setTextOwnerChatKey(chatKeyRef.current)
    },
    clear: ({ resetTrigger = true } = {}) => applyText('', { caret: 0, resetTrigger }),
    captureInsertion: () => (field.current ? { start: field.current.selectionStart, end: field.current.selectionEnd } : null),
    focus: opts => field.current?.focus?.(opts),
    setSelectionRange: (start, end) => field.current?.setSelectionRange?.(start, end),
    openReferenceTrigger: (start, end) => {
      setReferenceTrigger({ start, end })
      setDismissedKey(null)
      setMenuIndex(0)
      field.current?.focus?.({ preventScroll: true })
    },
    resetTriggers: () => {
      setReferenceTrigger(null)
      setDismissedKey(null)
    },
    isMenuOpen: () => menuOpenRef.current,
    isComposing,
    getFieldNode: () => field.current,
  }), [textRef, textOwnerChatKeyRef, applyText, isComposing])
  if (bridgeRef) bridgeRef.current = bridge
  useEffect(() => {
    if (bridgeRef) bridgeRef.current = bridge
    return () => {
      if (bridgeRef && bridgeRef.current === bridge) bridgeRef.current = null
    }
  }, [bridgeRef, bridge])

  const menuBreadcrumb = useMemo(() => {
    if (trigger?.kind !== 'mention' || typeof trigger.query !== 'string') return ''
    const slash = trigger.query.lastIndexOf('/')
    return slash >= 0 ? trigger.query.slice(0, slash + 1) : ''
  }, [trigger?.kind, trigger?.query])

  const closeMenu = () => {
    if (referenceTrigger) setReferenceTrigger(null)
    else if (triggerKey) setDismissedKey(triggerKey)
  }

  const selectMenuItem = (item, { via = 'click' } = {}) => {
    if (!item || !trigger) return
    if (item.key === 'cmd:new-part') {
      const { text: effectiveText } = applyTriggerText(text, trigger, '/new-part')
      setReferenceTrigger(null)
      if (triggerKey) setDismissedKey(triggerKey)
      void onExecuteNewPart(effectiveText)
      return
    }
    noteTextEdit()
    setReferenceTrigger(null)
    setDismissedKey(null)
    if (item.kind === 'insert') {
      const replacement = item.isDirectory
        ? (via === 'enter' ? (item.enterInsertText ?? item.insertText) : (item.drillText ?? item.insertText))
        : item.insertText
      const { text: nextText, caret: nextCaret } = applyTriggerText(text, trigger, replacement)
      applyText(nextText, { caret: nextCaret, focus: true })
      return
    }
    const { text: nextText, caret: nextCaret } = applyTriggerText(text, trigger, '')
    applyText(nextText, { caret: nextCaret })
    onClearError()
    const originChatKey = chatKey
    try {
      void Promise.resolve(item.run?.()).catch((failure) => {
        if (mountedRef.current && chatKeyRef.current === originChatKey) {
          onReportError(hostText(failure?.message ?? String(failure)))
        }
      })
    } catch (failure) {
      if (mountedRef.current && chatKeyRef.current === originChatKey) {
        onReportError(hostText(failure?.message ?? String(failure)))
      }
    }
  }

  const syncCaret = (event) => {
    const pos = event?.target?.selectionStart
    if (typeof pos !== 'number') return
    caretRef.current = pos
    const nextRaw = disabled ? null : (referenceTrigger
      ? { kind: 'reference', start: referenceTrigger.start, end: referenceTrigger.end, query: '' }
      : activeComposerTrigger(textRef.current ?? '', pos, { fileMentions: true }))
    if (nextRaw !== null || rawTrigger !== null) {
      setCaret(pos)
    }
  }

  const menuLabel = trigger?.kind === 'command' ? t('Commands')
    : trigger?.kind === 'reference' ? t('Reference a chat')
      : isAgentChat ? t('Workspace files') : t('Mention a Bot')

  const activeText = isStaleChatText ? '' : text
  const canSteerQueuedEmpty = !disabled
    && activeText === ''
    && !hasNonTextDraft
    && running
    && userQueuedIds.length > 0
    && typeof actions?.steerSessionQueue === 'function'
  const canSendQueuedEmpty = !disabled
    && !isRoomChat
    && !isSubagent
    && activeText === ''
    && !hasNonTextDraft
    && !running
    && userQueuedIds.length > 0
    && (typeof actions?.sendSessionQueue === 'function' || typeof actions?.updateSessionQueue === 'function')
  const isMacPlatform = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '')
  const effectivePlaceholder = canSteerQueuedEmpty
    ? (enterToSend
      ? t('Press Enter to steer queued messages')
      : t('Press {shortcut} to steer queued messages', { shortcut: isMacPlatform ? '⌘Enter' : 'Ctrl+Enter' }))
    : canSendQueuedEmpty
      ? (enterToSend
        ? t('Press Enter to send queued messages')
        : t('Press {shortcut} to send queued messages', { shortcut: isMacPlatform ? '⌘Enter' : 'Ctrl+Enter' }))
      : placeholder

  const menuId = useId()
  const menuOpen = menuItems.length > 0
  const activeOptionId = menuOpen ? composerOptionId(menuId, clampedMenuIndex) : undefined

  const menuNode = menuOpen ? h(ComposerMenu, {
    id: menuId,
    items: menuItems,
    activeIndex: clampedMenuIndex,
    label: menuLabel,
    breadcrumb: menuBreadcrumb,
    onHover: setMenuIndex,
    onSelect: item => selectMenuItem(item, { via: 'click' }),
  }) : null

  return h(Fragment, null,
    menuNode && menuPortalRef?.current ? createPortal(menuNode, menuPortalRef.current) : menuNode,
    h('div', { className: 'dsb-composer-input', 'data-input-scroll': '' },
      h('textarea', {
        ref: field,
        rows: 1,
        value: isStaleChatText ? '' : text,
        disabled,
        placeholder: effectivePlaceholder,
        role: 'combobox',
        'aria-autocomplete': 'list',
        'aria-haspopup': 'listbox',
        'aria-expanded': menuOpen,
        'aria-controls': menuOpen ? menuId : undefined,
        'aria-activedescendant': activeOptionId,
        'aria-label': effectivePlaceholder,
        'data-bt-composer-input': '',
        onChange: (event) => {
          const nextText = event.target.value
          if (nextText.trim() === '' && (quotesRef.current?.length ?? 0) === 0 && (attachmentsRef.current?.length ?? 0) === 0) {
            draftSends.delete(chatKey)
          }
          noteTextEdit()
          textRef.current = nextText
          textOwnerChatKeyRef.current = chatKeyRef.current
          const pos = event.target?.selectionStart
          const nextCaret = typeof pos === 'number' ? pos : nextText.length
          caretRef.current = nextCaret
          setText(nextText)
          setTextOwnerChatKey(chatKeyRef.current)
          setCaret(nextCaret)
          setReferenceTrigger(null)
          setDismissedKey(null)
          notifyDraftFlags(nextText)
        },
        onCompositionStart: () => {
          composingRef.current = true
          compositionEndAtRef.current = 0
        },
        onCompositionEnd: () => {
          composingRef.current = false
          compositionEndAtRef.current = Date.now()
        },
        onClick: syncCaret,
        onKeyUp: (event) => {
          if (event?.key === 'Enter') compositionEndAtRef.current = 0
          syncCaret(event)
        },
        onSelect: syncCaret,
        onBlur: () => {
          composingRef.current = false
          compositionEndAtRef.current = 0
          closeMenu()
        },
        onPaste,
        onKeyDown: (event) => {
          if (menuItems.length > 0 && !isComposing(event)) {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setMenuIndex((clampedMenuIndex + 1) % menuItems.length)
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              setMenuIndex((clampedMenuIndex - 1 + menuItems.length) % menuItems.length)
              return
            }
            if (event.key === 'Tab' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
              event.preventDefault()
              closeMenu()
              return
            }
            if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
              event.preventDefault()
              selectMenuItem(menuItems[clampedMenuIndex], { via: 'tab' })
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
              event.preventDefault()
              selectMenuItem(menuItems[clampedMenuIndex], { via: 'enter' })
              return
            }
            if (event.key === 'Escape') {
              lastEscAtRef.current = 0
              event.preventDefault()
              event.stopPropagation()
              closeMenu()
              return
            }
          }
          if (event.key !== 'Escape') lastEscAtRef.current = 0
          if (event.key === 'Backspace' && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey && !isComposing(event) && text === '' && (quotesRef.current?.length ?? 0) > 0) {
            event.preventDefault()
            onRemoveQuote(quotesRef.current.at(-1).id)
            return
          }
          const plainEnter = event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
          const modEnter = event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
          const submitMode = submitModeForKey({ running, enterToSend, runningEnter, plainEnter, modEnter })
          if (submitMode !== null && !isComposing(event)) {
            // On an empty composer with queued user messages, Enter steers (while running) or sends (while idle, non-room/non-subagent).
            const canTriggerQueued = running
              ? typeof actions?.steerSessionQueue === 'function'
              : (!isRoomChat && !isSubagent && (typeof actions?.sendSessionQueue === 'function' || typeof actions?.updateSessionQueue === 'function'))
            if (text.trim() === '' && (quotesRef.current?.length ?? 0) === 0 && (attachmentsRef.current?.length ?? 0) === 0 && userQueuedIds.length > 0 && canTriggerQueued) {
              event.preventDefault()
              if (event.repeat || steeringRef.current || Date.now() - lastSubmitAtRef.current < SUBMIT_STEER_GUARD_MS) return
              steeringRef.current = true
              const req = running
                ? actions.steerSessionQueue(sessionId, userQueuedIds)
                : (typeof actions?.sendSessionQueue === 'function'
                  ? actions.sendSessionQueue(sessionId, userQueuedIds)
                  : (async () => {
                    for (const id of userQueuedIds) await actions.updateSessionQueue(sessionId, id, { kind: 'send' })
                  })())
              void Promise.resolve(req)
                .catch(err => actions?.reportError?.(err, 'queue'))
                .finally(() => { steeringRef.current = false })
              return
            }
            event.preventDefault()
            void onSubmit({ mode: running ? submitMode : undefined })
          }
        },
      })))
})

const draftQuotesByChat = new Map()
const MAX_DRAFT_QUOTES = 256
const nextQuoteId = () => `q-${newSendRequestId()}`

function hydrateDraftQuotes(rawList) {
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

const hasLocalDraftStorage = () => typeof globalThis.localStorage === 'object' && globalThis.localStorage !== null

function readSavedDraftQuotes(scopeId, chatKey) {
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

export const Composer = /* @__PURE__ */ memo(function Composer({
  sessionId,
  placeholder,
  disabled,
  running,
  onSend,
  onStop,
  addFilesRef,
  withdrawRef,
  insertQuoteRef,
  insertTextRef,
  retryableFailure = null,
  onContinueFailure = null,
  externalControls,
  onExternalControlsChange,
  actions,
  feed,
  isSubagent = false,
  useUi,
  useRoster,
  useWork,
  useSessions,
  useSessionQueues,
  hiddenQueueIds = null,
  useRescuedDrafts,
  useConnection,
}) {
  const roster = useRoster(value => value)
  const sessions = (useSessions ?? NO_SESSIONS_HOOK)(value => value)
  const sessionQueue = (useSessionQueues ?? NO_OBJ_HOOK)(map => map?.[sessionId] ?? EMPTY_LIST)
  const reconnecting = (useConnection ?? NO_CONN_HOOK)(state => (state?.status ?? 'connected') !== 'connected')
  const isRoomChat = Boolean(roster.roomsById?.[sessionId])
  const isBotDm = Boolean(roster.byId?.[sessionId]) && !isRoomChat
  const isTeamChat = Boolean(roster.byId?.[sessionId] || roster.roomsById?.[sessionId])
  const isAgentChat = roster.agentOf?.[sessionId] !== undefined || (roster.ready === true && !isTeamChat)
  const chatInfo = chatOfSession(roster, sessionId)
  const chatId = chatInfo?.id ?? null
  const draftScopeId = chatId ?? (isSubagent && sessionId ? sessionId : null)
  const chatKey = chatId ?? sessionId
  const [initialText] = useState(() => readSavedDraftText(draftScopeId))
  const [draftFlags, setDraftFlags] = useState(() => ({
    hasText: initialText.trim() !== '',
    isMultiline: initialText.includes('\n'),
  }))
  const [quotes, setQuotes] = useState(() => readSavedDraftQuotes(draftScopeId, chatKey))
  const [attachments, setAttachments] = useState([])
  const [zoomedAttachment, setZoomedAttachment] = useState(null)
  const [failedSends, setFailedSends] = useState(() => getFailedSends(chatKey))
  const [localControls, setLocalControls] = useState(null)
  const localControlsRef = useRef(localControls)
  localControlsRef.current = localControls
  const classicFetchSeqRef = useRef(0)
  const hasExternalControls = typeof onExternalControlsChange === 'function'
  const classicControls = hasExternalControls ? (externalControls ?? null) : localControls
  const setClassicControls = useCallback((value) => {
    if (hasExternalControls) onExternalControlsChange(value)
    else {
      const prev = localControlsRef.current
      const resolved = typeof value === 'function' ? value(prev) : value
      if (sessionControlsEqual(prev, resolved)) return
      localControlsRef.current = resolved
      setLocalControls(resolved)
    }
  }, [hasExternalControls, onExternalControlsChange])
  const [stopping, setStopping] = useState(false)
  const [continuingFailure, setContinuingFailure] = useState(false)
  const [sessionFeedbackOpen, setSessionFeedbackOpen] = useState(false)
  const [sessionFeedbackBusy, setSessionFeedbackBusy] = useState(false)
  const [sessionFeedbackError, setSessionFeedbackError] = useState('')
  const lastEscAt = useRef(0)
  useEffect(() => { lastEscAt.current = 0 }, [sessionId, running])
  const [error, setError] = useState(null)
  const [commandNotice, setCommandNotice] = useState(null)
  const classicControlsRef = useRef(classicControls)
  classicControlsRef.current = classicControls
  useEffect(() => {
    if (!commandNotice) return undefined
    const timer = setTimeout(() => setCommandNotice(null), 4500)
    return () => clearTimeout(timer)
  }, [commandNotice])
  const inputBridgeRef = useRef(null)
  const wrapRef = useRef(null)
  const fileInput = useRef(null)
  const openModelRef = useRef(undefined)
  const openPermissionRef = useRef(undefined)
  const seqRef = useRef(0)
  const draftEditSeqRef = useRef(0)
  const textEditSeqRef = useRef(0)
  const hydratedTextEditSeqRef = useRef(0)
  const steeringRef = useRef(false)
  const submittingSideRef = useRef(false)
  const submittingNewPartRef = useRef(false)
  const uploadPromisesRef = useRef(undefined)
  if (uploadPromisesRef.current === undefined) uploadPromisesRef.current = new Map()
  const uploadControllersRef = useRef(undefined)
  if (uploadControllersRef.current === undefined) uploadControllersRef.current = new Map()
  const uploadResultsRef = useRef(undefined)
  if (uploadResultsRef.current === undefined) uploadResultsRef.current = new Map()
  const uploadTokensRef = useRef(undefined)
  if (uploadTokensRef.current === undefined) uploadTokensRef.current = new Map()
  const abortAllUploads = useCallback(() => {
    for (const ctrl of uploadControllersRef.current.values()) {
      try { ctrl.abort() } catch {}
    }
    uploadControllersRef.current.clear()
    uploadPromisesRef.current.clear()
    uploadResultsRef.current.clear()
    uploadTokensRef.current.clear()
  }, [])
  const abortUpload = useCallback((id) => {
    const ctrl = uploadControllersRef.current.get(id)
    if (ctrl) {
      uploadControllersRef.current.delete(id)
      try { ctrl.abort() } catch {}
    }
    uploadPromisesRef.current.delete(id)
    uploadResultsRef.current.delete(id)
    uploadTokensRef.current.delete(id)
  }, [])
  const classicCommandsRef = useRef(EMPTY_LIST)
  const commandsLoadedForRef = useRef(null)
  const commandsPromiseRef = useRef(null)
  const prevCommandSessionIdRef = useRef(sessionId)
  useLayoutEffect(() => {
    if (prevCommandSessionIdRef.current === sessionId) return
    prevCommandSessionIdRef.current = sessionId
    classicCommandsRef.current = EMPTY_LIST
    commandsLoadedForRef.current = null
    commandsPromiseRef.current = null
  }, [sessionId])
  const hydratedChatRef = useRef(null)
  const hydratedChatKeyRef = useRef(chatKey)
  const hydratedSessionIdRef = useRef(sessionId)
  const draftViewRef = useRef({})
  const lastSubmitAtRef = useRef(0)
  const skipNextSaveRef = useRef(false)
  const ownedUrlsRef = useRef(undefined)
  if (ownedUrlsRef.current === undefined) ownedUrlsRef.current = new Set()
  const restoredFailedSnapshotsRef = useRef(undefined)
  if (restoredFailedSnapshotsRef.current === undefined) restoredFailedSnapshotsRef.current = new Map()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const draftScopeIdRef = useRef(draftScopeId)
  draftScopeIdRef.current = draftScopeId
  const chatKeyRef = useRef(chatKey)
  chatKeyRef.current = chatKey
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const rosterRef = useRef(roster)
  rosterRef.current = roster
  const attachmentsRef = useRef(undefined)
  attachmentsRef.current = attachments
  const quotesRef = useRef(undefined)
  quotesRef.current = quotes
  const textRef = useRef(initialText)
  const textOwnerChatKeyRef = useRef(chatKey)
  const onDraftFlagsChange = useCallback((hasText, isMultiline) => {
    setDraftFlags(prev => (prev.hasText === hasText && prev.isMultiline === isMultiline ? prev : { hasText, isMultiline }))
  }, [])
  const setComposerText = useCallback((nextText, options) => {
    textRef.current = nextText
    textOwnerChatKeyRef.current = chatKeyRef.current
    if (inputBridgeRef.current) {
      inputBridgeRef.current.setText(nextText, options)
    } else {
      onDraftFlagsChange(nextText.trim() !== '', nextText.includes('\n'))
    }
  }, [onDraftFlagsChange])
  const noteTextEdit = useCallback(() => {
    draftEditSeqRef.current += 1
    textEditSeqRef.current += 1
    const pending = draftSends.get(chatKeyRef.current)
    if (pending) pending.textEdited = true
  }, [])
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
  }, [])
  const persistCurrentQuotes = useCallback((nextQuotes) => {
    const scopeId = draftScopeIdRef.current
    if (scopeId && hydratedChatRef.current === scopeId) {
      writeDraft({
        chatId: scopeId,
        part: sessionIdRef.current,
        text: textRef.current ?? '',
        quotes: nextQuotes,
        files: (attachmentsRef.current ?? []).map(item => ({
          kind: item.isImage ? 'image' : 'file',
          file: item.file,
          ...(item.pastedText ? { pastedText: item.pastedText } : {}),
        })),
      })
      syncSavedQuotes(chatKeyRef.current, nextQuotes, { forceMemory: !lastDraftPersisted })
      return
    }
    syncSavedQuotes(chatKeyRef.current, nextQuotes, { forceMemory: true })
  }, [syncSavedQuotes])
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
      const bridge = inputBridgeRef.current
      if (!bridge) return
      bridge.focus?.({ preventScroll: true })
      const pos = (textRef.current ?? '').length
      bridge.setSelectionRange?.(pos, pos)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusComposer)
    else focusComposer()
    return true
  }, [persistCurrentQuotes])
  const persistCurrentDraft = useCallback(() => {
    const scopeId = draftScopeIdRef.current
    if (!scopeId || hydratedChatRef.current !== scopeId) return
    writeDraft({
      chatId: scopeId,
      part: sessionIdRef.current,
      text: textRef.current ?? '',
      quotes: quotesRef.current ?? [],
      files: (attachmentsRef.current ?? []).map(item => ({
        kind: item.isImage ? 'image' : 'file',
        file: item.file,
        ...(item.pastedText ? { pastedText: item.pastedText } : {}),
      })),
    })
  }, [])
  const inputActions = useInput(inputBridgeRef, textRef, noteTextEdit, insertQuote, persistCurrentDraft)
  useEffect(() => { setDeepViewInputActions(inputActions); return () => setDeepViewInputActions(undefined) }, [inputActions])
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
  const enterToSend = sendsOnEnter(roster.prefs)
  const runningEnter = runningEnterMode(roster.prefs)
  const rescued = useRescuedDrafts?.(state => readRescuedForChat(state, chatId, sessionId)) ?? ''

  useEffect(() => {
    restoredFailedSnapshotsRef.current.clear()
    setFailedSends(getFailedSends(chatKey))
    if (!draftScopeId || !hasLocalDraftStorage()) {
      const savedQuotes = readSavedDraftQuotes(draftScopeId, chatKey)
      quotesRef.current = savedQuotes
      setQuotes(savedQuotes)
    }
    setCommandNotice(null)
    setZoomedAttachment(null)
    setSessionFeedbackOpen(false)
    setSessionFeedbackError('')
    setContinuingFailure(false)
  }, [chatKey, draftScopeId])

  useEffect(() => subscribeFailedSends((changedKey) => {
    if (!mountedRef.current) return
    if (changedKey === null || changedKey === chatKeyRef.current) {
      setFailedSends(getFailedSends(chatKeyRef.current))
    }
  }), [])

  // Load session controls (model, effort, permissions, plan, todos, goal, context meter).
  // Slash commands & skills load lazily when `/` opens or is submitted so browsing cold
  // Classic sessions never wakes their Agent on Host.
  const needsControls = !hasExternalControls && (isAgentChat || isBotDm)
  const refreshClassicControls = useCallback(() => {
    if (!needsControls || !sessionId || typeof actions?.sessionControls !== 'function') return
    const targetSession = sessionId
    const seq = ++classicFetchSeqRef.current
    void Promise.resolve(actions.sessionControls(targetSession))
      .then((value) => {
        if (mountedRef.current && classicFetchSeqRef.current === seq && chatKeyRef.current === chatKey && value) setClassicControls(value)
      })
      .catch(() => {})
  }, [needsControls, sessionId, chatKey, actions, setClassicControls])

  const ensureClassicCommands = useCallback(async () => {
    if (!isAgentChat || !sessionId || typeof actions?.sessionCommands !== 'function') return EMPTY_LIST
    if (commandsLoadedForRef.current === sessionId) return classicCommandsRef.current
    if (commandsPromiseRef.current?.sessionId === sessionId) return commandsPromiseRef.current.promise
    const targetSession = sessionId
    const promise = Promise.resolve(actions.sessionCommands(targetSession, { wake: true }))
      .then((value) => {
        const list = Array.isArray(value?.commands) ? value.commands : EMPTY_LIST
        if (mountedRef.current && sessionIdRef.current === targetSession) {
          classicCommandsRef.current = list
          commandsLoadedForRef.current = targetSession
        }
        return list
      })
      .catch(() => EMPTY_LIST)
      .finally(() => {
        if (commandsPromiseRef.current?.promise === promise) commandsPromiseRef.current = null
      })
    commandsPromiseRef.current = { sessionId: targetSession, promise }
    return promise
  }, [isAgentChat, sessionId, actions])

  const refreshClassicControlsRef = useRef(refreshClassicControls)
  refreshClassicControlsRef.current = refreshClassicControls

  useEffect(() => {
    if (!needsControls || !sessionId) {
      classicFetchSeqRef.current += 1
      if (!hasExternalControls) setClassicControls(null)
      return undefined
    }
    refreshClassicControlsRef.current()
    let throttleTimer = 0
    const scheduleRefresh = () => {
      if (throttleTimer) return
      throttleTimer = setTimeout(() => {
        throttleTimer = 0
        refreshClassicControlsRef.current()
      }, 250)
    }
    const offFeed = feed?.on?.((event, data) => {
      if (event === 'hello' && data?.resumed !== true) {
        if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0 }
        refreshClassicControlsRef.current()
      } else if (event === 'live' || event === 'revision') {
        scheduleRefresh()
      }
    })
    return () => {
      classicFetchSeqRef.current += 1
      if (throttleTimer) clearTimeout(throttleTimer)
      offFeed?.()
    }
  }, [needsControls, hasExternalControls, sessionId, feed, setClassicControls])

  useEffect(() => { if (!running) setStopping(false) }, [running, sessionId])
  useEffect(() => {
    const owned = ownedUrlsRef.current
    const controllers = uploadControllersRef.current
    const promises = uploadPromisesRef.current
    const results = uploadResultsRef.current
    const tokens = uploadTokensRef.current
    return () => {
      for (const ctrl of controllers.values()) {
        try { ctrl.abort() } catch {}
      }
      controllers.clear()
      promises.clear()
      results.clear()
      tokens.clear()
      for (const url of owned) {
        if (!heldFailedUrls.has(url) && !inFlightUrls.has(url)) revokeUrl(url)
      }
      owned.clear()
    }
  }, [])

  const patchAttachment = useCallback((id, patch) => {
    if (!mountedRef.current) return
    setAttachments((current) => {
      let changed = false
      const next = current.map((item) => {
        if (item.id !== id) return item
        changed = true
        return { ...item, ...patch }
      })
      if (changed) attachmentsRef.current = next
      return changed ? next : current
    })
  }, [])

  const startAttachmentUpload = useCallback((item) => {
    if (!item || !item.file) return undefined
    const uploadView = draftViewRef.current
    const canStage = typeof actions?.uploadAttachment === 'function'
      || (item.isImage
        ? (typeof actions?.stageImage === 'function' || typeof fetch === 'function')
        : (typeof actions?.stageFile === 'function' || typeof fetch === 'function'))
    if (!canStage) return undefined
    abortUpload(item.id)
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const attemptToken = Symbol('upload')
    if (controller) uploadControllersRef.current.set(item.id, controller)
    uploadTokensRef.current.set(item.id, attemptToken)
    uploadResultsRef.current.delete(item.id)
    patchAttachment(item.id, { status: 'uploading', progress: 15, uploadError: null, stagedId: null })
    const isCurrentAttempt = () => (
      !controller?.signal?.aborted
      && uploadTokensRef.current.get(item.id) === attemptToken
      && draftViewRef.current === uploadView
    )
    const idempotencyKey = newSendRequestId()
    const runAttempt = async () => {
      const stageOnce = () => stageSingleAttachment(item, actions, {
        sessionId: sessionIdRef.current ?? '',
        idempotencyKey,
        signal: controller?.signal,
        onProgress: (progress) => {
          if (!isCurrentAttempt()) return
          patchAttachment(item.id, { status: 'uploading', progress })
        },
      })
      try {
        return await stageOnce()
      } catch (firstError) {
        if (!isCurrentAttempt() || !isTransientUploadFailure(firstError, controller?.signal)) {
          throw firstError
        }
        await waitAbortable(UPLOAD_TRANSIENT_RETRY_DELAY_MS, controller?.signal)
        if (!isCurrentAttempt()) throw makeUploadAbortError()
        patchAttachment(item.id, { status: 'uploading', progress: 15, uploadError: null, stagedId: null })
        return await stageOnce()
      }
    }
    let promise
    promise = runAttempt()
      .then((stagedId) => {
        if (!isCurrentAttempt()) return stagedId
        const settled = { status: 'ready', progress: 100, stagedId, uploadError: null }
        uploadResultsRef.current.set(item.id, settled)
        patchAttachment(item.id, settled)
        return stagedId
      })
      .catch((failure) => {
        if (!isCurrentAttempt()) {
          throw failure
        }
        const msg = failure?.name === 'AbortError'
          ? t('Upload failed')
          : (failure?.message || t('Upload failed'))
        const settled = { status: 'error', progress: 0, stagedId: null, uploadError: msg }
        uploadResultsRef.current.set(item.id, settled)
        patchAttachment(item.id, settled)
        throw failure
      })
      .finally(() => {
        if (uploadTokensRef.current.get(item.id) === attemptToken) {
          uploadTokensRef.current.delete(item.id)
        }
        if (uploadPromisesRef.current.get(item.id) === promise) {
          uploadPromisesRef.current.delete(item.id)
        }
        if (controller && uploadControllersRef.current.get(item.id) === controller) {
          uploadControllersRef.current.delete(item.id)
        }
      })
    uploadPromisesRef.current.set(item.id, promise)
    // Swallow unhandled rejection from eager background staging; error state renders per-item Retry.
    promise.catch(() => {})
    return promise
  }, [actions, abortUpload, patchAttachment])
  const startAttachmentUploadRef = useRef(startAttachmentUpload)
  startAttachmentUploadRef.current = startAttachmentUpload

  const retryAttachment = useCallback((id) => {
    const target = (attachmentsRef.current ?? []).find(item => item.id === id)
    if (!target) return
    setError(null)
    startAttachmentUpload(target)
  }, [startAttachmentUpload])

  const buildAttachmentEntries = useCallback((rawList, extraMeta = null) => {
    const limits = attachmentLimitsOf(rosterRef.current)
    const next = []
    const existing = attachmentsRef.current ?? []
    let usedCost = existing.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    let usedImages = existing.filter(item => item.isImage).length
    let usedImageBytes = existing.reduce((sum, item) => sum + (item.isImage && Number.isFinite(item.size) ? item.size : 0), 0)
    let oversizedBytes = 0
    let overBudgetBytes = 0
    let overImageCount = 0
    let overImageBytes = 0
    for (const entry of rawList) {
      const file = entry?.file ?? entry
      if (!file) continue
      const size = Number.isFinite(file.size) ? file.size : 0
      const mediaType = normalizeAttachmentMediaType(file)
      const isImage = limits.imageTypes.has(mediaType)
      const itemMax = isImage ? limits.maxImageBytes : limits.maxFileBytes
      if (size > itemMax) {
        oversizedBytes = itemMax
        continue
      }
      if (isImage) {
        if (limits.maxImagesPerMessage !== null && usedImages + 1 > limits.maxImagesPerMessage) {
          overImageCount = limits.maxImagesPerMessage
          continue
        }
        if (limits.maxMessageImageBytes !== null && usedImageBytes + size > limits.maxMessageImageBytes) {
          overImageBytes = limits.maxMessageImageBytes
          continue
        }
      }
      const cost = stagedByteCost(size, isImage)
      if (usedCost + cost > limits.maxBatchBytes) {
        overBudgetBytes = limits.maxBatchBytes
        continue
      }
      usedCost += cost
      if (isImage) {
        usedImages += 1
        usedImageBytes += size
      }
      const previewUrl = isImage && typeof URL?.createObjectURL === 'function' ? URL.createObjectURL(file) : null
      if (previewUrl) ownedUrlsRef.current.add(previewUrl)
      seqRef.current += 1
      const pastedText = extraMeta?.pastedText ?? entry?.pastedText
      next.push({
        id: `att-${seqRef.current}`,
        file,
        name: file.name || (isImage ? `image-${seqRef.current}.${mediaType.split('/')[1] || 'png'}` : `file-${seqRef.current}`),
        size,
        mediaType,
        isImage,
        previewUrl,
        status: 'ready',
        progress: 0,
        stagedId: null,
        uploadError: null,
        ...(pastedText ? { pastedText } : {}),
      })
    }
    return { next, oversizedBytes, overBudgetBytes, overImageCount, overImageBytes }
  }, [])

  const lastSavedTextKeyRef = useRef('')
  const lastSavedAttachmentsRef = useRef(null)

  // Restore saved draft text, staged quotes, and in-memory files once per chat/subagent scope.
  useEffect(() => {
    const keyChanged = hydratedChatKeyRef.current !== chatKey
    const sessionChanged = hydratedSessionIdRef.current !== sessionId
    hydratedChatKeyRef.current = chatKey
    hydratedSessionIdRef.current = sessionId
    if (!draftScopeId) {
      if (!keyChanged) return
      hydratedChatRef.current = null
      hydratedTextEditSeqRef.current = textEditSeqRef.current
      draftViewRef.current = {}
      abortAllUploads()
      for (const item of attachmentsRef.current ?? []) {
        if (item.previewUrl) {
          ownedUrlsRef.current.delete(item.previewUrl)
          if (!heldFailedUrls.has(item.previewUrl) && !inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
        }
      }
      attachmentsRef.current = []
      const savedQuotes = readSavedDraftQuotes(null, chatKey)
      quotesRef.current = savedQuotes
      // Never leave a dangling skipNextSaveRef while draftScopeId is null: saveDraftNow
      // already bails out until hydratedChatRef matches a resolved draftScopeId.
      skipNextSaveRef.current = false
      setError(null)
      setComposerText('', { caret: 0, resetTrigger: true })
      setQuotes(savedQuotes)
      setAttachments([])
      return
    }
    if (hydratedChatRef.current === draftScopeId) return
    const switching = hydratedChatRef.current !== null || (keyChanged && sessionChanged)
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
      quotesRef.current = savedQuotes
      skipNextSaveRef.current = true
      setError(null)
      setComposerText(savedText, { caret: savedText.length, resetTrigger: true })
      setQuotes(savedQuotes)
      const taken = takeDraft({ chatId: draftScopeId, part: sessionId, text: savedText, attached: 0 })
      const { next } = taken.files.length > 0 ? buildAttachmentEntries(taken.files) : { next: [] }
      attachmentsRef.current = next
      setAttachments(next)
      for (const item of next) startAttachmentUpload(item)
      return
    }
    // Same-session chatKey resolution (e.g. rolled-over Bot DM resolving from part sessionId
    // to bot.id once roster loads): keep pre-roster draft/attachments and adopt the new owner key.
    if (keyChanged) {
      textOwnerChatKeyRef.current = chatKey
      inputBridgeRef.current?.syncOwnerChatKey?.()
    }
    const hadPreResolutionText = (textRef.current ?? '') !== ''
    if (savedText !== '' && !hadPreResolutionText) {
      skipNextSaveRef.current = true
      setComposerText(savedText, { caret: savedText.length })
    }
    if (savedQuotes.length > 0 && (quotesRef.current ?? []).length === 0) {
      if (!hadPreResolutionText) skipNextSaveRef.current = true
      quotesRef.current = savedQuotes
      setQuotes(savedQuotes)
    }
    const taken = takeDraft({ chatId: draftScopeId, part: sessionId, text: textRef.current ?? '', attached: (attachmentsRef.current ?? []).length })
    if (taken.files.length > 0 && (attachmentsRef.current ?? []).length === 0) {
      const { next } = buildAttachmentEntries(taken.files)
      if (next.length > 0) {
        if (!hadPreResolutionText) skipNextSaveRef.current = true
        attachmentsRef.current = next
        setAttachments(current => (current.length === 0 ? next : current))
        for (const item of next) startAttachmentUpload(item)
      }
    }
  }, [chatKey, draftScopeId, sessionId, buildAttachmentEntries, abortAllUploads, startAttachmentUpload, setComposerText])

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
        files: (attachmentsRef.current ?? []).map(item => ({
          kind: item.isImage ? 'image' : 'file',
          file: item.file,
          ...(item.pastedText ? { pastedText: item.pastedText } : {}),
        })),
      })
      setComposerText(merged, { caret: merged.length })
    }
    actions?.consumeRescuedDraft?.(chatId, sessionId, rescued)
  }, [chatId, sessionId, rescued, disabled, actions, noteTextEdit, setComposerText])

  // Keep unsent draft text & quotes (localStorage) and files (in-memory) synced across chat switches and rollovers.
  const saveDraftNow = useCallback(() => {
    const scopeId = draftScopeIdRef.current
    const sid = sessionIdRef.current
    if (!scopeId || hydratedChatRef.current !== scopeId) return
    const currentText = textRef.current ?? ''
    const currentQuotes = quotesRef.current ?? []
    const currentAttachments = attachmentsRef.current ?? []
    const files = draftFilesOf(currentAttachments)
    const textKey = `${scopeId}\0${sid}\0${currentText}\0${JSON.stringify(currentQuotes)}`
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false
      lastSavedTextKeyRef.current = textKey
      lastSavedAttachmentsRef.current = currentAttachments
      return
    }
    if (lastSavedTextKeyRef.current === textKey && lastSavedAttachmentsRef.current === currentAttachments) {
      return
    }
    lastSavedAttachmentsRef.current = currentAttachments
    if (currentText === '' && currentQuotes.length === 0 && lastSavedTextKeyRef.current === textKey) {
      keepDraftFiles({ chatId: scopeId, part: sid, files })
      return
    }
    lastSavedTextKeyRef.current = textKey
    writeDraft({
      chatId: scopeId,
      part: sid,
      text: currentText,
      quotes: currentQuotes,
      files,
    })
    syncSavedQuotes(chatKeyRef.current, currentQuotes, { forceMemory: !lastDraftPersisted })
  }, [syncSavedQuotes])

  useEffect(() => {
    saveDraftNow()
  }, [draftScopeId, sessionId, quotes, attachments, saveDraftNow])

  // Open the chat-reference `@` picker when "+ → Reference a chat" is clicked,
  // or insert an `@file` mention when triggered from FileTree context menu / drag-and-drop.
  useEffect(() => {
    if (!feed) return undefined
    return feed.on((event, data) => {
      if (event === 'insert-file-mention' && data?.sessionId === sessionId && typeof data.text === 'string' && data.text !== '') {
        inputActions.insertText(data.text, inputActions.captureInsertion())
        return
      }
      if (event !== 'reference-chat' || data?.sessionId !== sessionId) return
      const currentLen = (textRef.current ?? '').length
      const start = Math.max(0, Math.min(data.insertion?.start ?? currentLen, currentLen))
      const end = Math.max(start, Math.min(data.insertion?.end ?? start, currentLen))
      inputBridgeRef.current?.openReferenceTrigger?.(start, end)
    })
  }, [feed, sessionId, inputActions])

  const addFiles = useCallback((fileList, extraMeta = null) => {
    if (disabled) return
    const list = Array.from(fileList ?? []).filter(Boolean)
    const skippedDirs = Number.isFinite(extraMeta?.skippedDirs) ? extraMeta.skippedDirs : 0
    if (list.length === 0) {
      if (skippedDirs > 0) setError(t('Folders cannot be attached as files'))
      return
    }
    const { next, oversizedBytes, overBudgetBytes, overImageCount, overImageBytes } = buildAttachmentEntries(list, extraMeta)
    if (overImageCount > 0) setError(t('Too many images (max {count})', { count: overImageCount }))
    else if (overImageBytes > 0) setError(t('Images too large (max {size} total)', { size: fileSizeText(overImageBytes) }))
    else if (oversizedBytes > 0) setError(t('File too large (max {size})', { size: fileSizeText(oversizedBytes) }))
    else if (overBudgetBytes > 0) setError(t('File too large (max {size})', { size: fileSizeText(overBudgetBytes) }))
    else if (skippedDirs > 0) setError(t('Folders cannot be attached as files'))
    else if (next.length > 0) setError(null)
    if (next.length > 0) {
      draftEditSeqRef.current += 1
      const merged = [...(attachmentsRef.current ?? []), ...next]
      attachmentsRef.current = merged
      setAttachments(merged)
      for (const item of next) startAttachmentUpload(item)
    }
  }, [disabled, buildAttachmentEntries, startAttachmentUpload])

  if (addFilesRef) addFilesRef.current = addFiles

  const removeAttachment = useCallback((id) => {
    draftEditSeqRef.current += 1
    abortUpload(id)
    setZoomedAttachment(cur => (cur?.id === id ? null : cur))
    const current = attachmentsRef.current ?? []
    const target = current.find(item => item.id === id)
    if (target?.previewUrl) {
      ownedUrlsRef.current.delete(target.previewUrl)
      if (!heldFailedUrls.has(target.previewUrl) && !inFlightUrls.has(target.previewUrl)) revokeUrl(target.previewUrl)
    }
    const next = current.filter(item => item.id !== id)
    attachmentsRef.current = next
    if (chatId && hydratedChatRef.current === chatId) {
      writeDraft({
        chatId,
        part: sessionId,
        text: textRef.current,
        quotes: quotesRef.current ?? [],
        files: next.map(item => ({
          kind: item.isImage ? 'image' : 'file',
          file: item.file,
          ...(item.pastedText ? { pastedText: item.pastedText } : {}),
        })),
      })
    }
    setAttachments(next)
  }, [chatId, sessionId, abortUpload])

  const putBackPaste = useCallback((item) => {
    if (!item?.pastedText) return
    inputActions.insertText(item.pastedText, inputActions.captureInsertion())
    removeAttachment(item.id)
  }, [inputActions, removeAttachment])

  const onFilePick = (event) => {
    addFiles(event.target?.files)
    if (event.target) event.target.value = ''
  }

  const onPaste = useCallback((event) => {
    if (disabled) return
    const { files, skippedDirs } = filesFromClipboard(event.clipboardData)
    if (files.length > 0 || skippedDirs > 0) {
      addFiles(files, skippedDirs > 0 ? { skippedDirs } : null)
      const plain = typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain') : ''
      if (!plain) event.preventDefault()
      return
    }
    const plain = typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain') : ''
    const kept = foldPastedText(plain)
    if (kept !== null && typeof File === 'function') {
      event.preventDefault()
      const file = new File([kept], pastedName(kept), { type: 'text/plain' })
      addFiles([file], { pastedText: kept })
    }
  }, [disabled, addFiles])

  // Document-level clipboard paste: allow Cmd/Ctrl+V for screenshots/files even when focus is on the transcript.
  const addFilesLatestRef = useRef(addFiles)
  addFilesLatestRef.current = addFiles
  useEffect(() => {
    if (disabled || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const onDocPaste = (event) => {
      if (event.defaultPrevented) return
      const target = event.target
      const fieldNode = inputBridgeRef.current?.getFieldNode?.()
      if (target && target === fieldNode) return
      if (hasEscapeLayer() || Boolean(document.querySelector?.('[aria-modal="true"], [role="dialog"], [role="menu"]'))) return
      const activeEl = document.activeElement
      const checkEditable = (node) => {
        if (!node || node === document.body || node === document.documentElement) return false
        if (typeof node.closest !== 'function') return false
        return Boolean(node.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .dsb-term, .xterm'))
      }
      if (checkEditable(target) || (activeEl && activeEl !== fieldNode && checkEditable(activeEl))) return
      const { files, skippedDirs } = filesFromClipboard(event.clipboardData)
      if (files.length === 0 && skippedDirs === 0) return
      event.preventDefault()
      addFilesLatestRef.current?.(files, skippedDirs > 0 ? { skippedDirs } : null)
      inputBridgeRef.current?.focus?.({ preventScroll: true })
    }
    document.addEventListener('paste', onDocPaste)
    return () => document.removeEventListener('paste', onDocPaste)
  }, [disabled])

  const withdrawIntoComposer = useCallback((withdrawnText) => {
    const incoming = String(withdrawnText ?? '').trim()
    if (incoming === '') return
    noteTextEdit()
    const merged = mergeRescuedDraft(textRef.current ?? '', incoming)
    setComposerText(merged, { caret: merged.length, focus: true })
  }, [noteTextEdit, setComposerText])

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

  const pushFailedSend = useCallback((targetKey, entry) => {
    trackFailedUrls(entry.items, true)
    const persisted = upsertFailedSend(targetKey, entry, { create: true })
    const next = getFailedSends(targetKey)
    if (mountedRef.current && chatKeyRef.current === targetKey) setFailedSends(next)
    else liveDraftsByChat.get(targetKey)?.syncFailed?.()
    notifyFailedSends(targetKey)
    return persisted
  }, [])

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
  }, [])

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
  }, [disabled, onSend, removeFailedSend])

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
          if (!lastDraftPersisted) {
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
      if (!lastDraftPersisted) {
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
      }, MAX_DRAFT_REVISIONS)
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
  }, [startAttachmentUpload, persistCurrentQuotes, noteTextEdit, setComposerText])

  const runClassicCommand = useCallback(async (line, items = []) => {
    if (!isAgentChat || disabled || typeof actions?.runSessionCommand !== 'function') return false
    const originSessionId = sessionId
    const originChatKey = chatKey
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
  }, [isAgentChat, disabled, actions, sessionId, chatKey, setClassicControls])

  const openModelPicker = useCallback(() => {
    if (disabled) return
    if (typeof openModelRef.current === 'function') {
      openModelRef.current()
      return
    }
    const triggerBtn = inputBridgeRef.current?.getFieldNode?.()?.closest?.('[data-bt-composer]')?.querySelector?.('[data-classic-controls] [data-model-menu], [data-classic-controls] .bt-model-trigger-compact')
    triggerBtn?.focus?.({ preventScroll: true })
    triggerBtn?.click?.()
  }, [disabled])

  const openPermissionPicker = useCallback(() => {
    if (disabled) return
    if (typeof openPermissionRef.current === 'function') {
      openPermissionRef.current()
      return
    }
    const triggerBtn = inputBridgeRef.current?.getFieldNode?.()?.closest?.('[data-bt-composer]')?.querySelector?.('[data-classic-controls] .dsb-perm-btn')
    triggerBtn?.focus?.({ preventScroll: true })
    triggerBtn?.click?.()
  }, [disabled])

  const openFilePicker = useCallback(() => {
    if (disabled) return
    fileInput.current?.click?.()
  }, [disabled])

  const openSessionFeedback = useCallback(() => {
    if (disabled) return
    setSessionFeedbackError('')
    setSessionFeedbackOpen(true)
  }, [disabled])

  const submitSessionFeedback = useCallback(async ({ category, text: noteText }) => {
    if (disabled || sessionFeedbackBusy) return
    const originSessionId = sessionId
    setSessionFeedbackBusy(true)
    setSessionFeedbackError('')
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
  }, [disabled, sessionFeedbackBusy, sessionId, actions, runClassicCommand])

  const planActive = Boolean(classicControls?.plan && (classicControls.plan.pending ? !classicControls.plan.active : classicControls.plan.active))

  // Unified `/new-part` execution shared by both `/` menu selection and `submit()` so menu picks
  // preserve trailing `@Bot` args, refuse attachments/quotes, and keep the draft when Bots are busy.
  const executeNewPart = async (effectiveLine) => {
    const rawLine = String(effectiveLine ?? '').trim()
    if (isAgentChat || parseNewPartLine(rawLine) === null) return false
    const stagedQuotes = (quotesRef.current ?? []).slice()
    const items = attachmentsRef.current.slice()
    if (disabled) return true
    if (submittingNewPartRef.current) return true
    submittingNewPartRef.current = true
    setError(null)
    const originChatId = chatId
    const originChatKey = chatKey
    const originSessionId = sessionId
    const submitEditSeq = draftEditSeqRef.current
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

  const runningCommandForRef = useRef(null)
  const bareSlashSubmitForRef = useRef(null)
  const hasUploadingAttachment = attachments.some(item => item.status === 'uploading')
  const hasErrorAttachment = attachments.some(item => item.status === 'error')
  const attachmentSendBlocked = hasUploadingAttachment || hasErrorAttachment
  const hasDraft = draftFlags.hasText || quotes.length > 0 || attachments.length > 0
  const sendBlocked = attachmentSendBlocked || (disabled && hasDraft)
  const canSend = !disabled && !attachmentSendBlocked && hasDraft
  const submit = async (options = {}) => {
    const rawText = inputBridgeRef.current?.getText?.() ?? textRef.current ?? ''
    const rawValue = rawText.trim()
    const stagedQuotes = (quotesRef.current ?? []).slice()
    const value = composeQuotedMessage(stagedQuotes, rawValue)
    const items = (attachmentsRef.current ?? []).slice()
    if ((value === '' && items.length === 0) || disabled) return
    const uploadingItems = items.filter(item => item.status === 'uploading')
    if (uploadingItems.length > 0) {
      for (const item of uploadingItems) {
        if (!uploadTokensRef.current.has(item.id)) startAttachmentUpload(item)
      }
      setError(t('Still uploading…'))
      return
    }
    if (items.some(item => item.status === 'error')) {
      setError(t('Remove or retry failed attachments'))
      return
    }
    setError(null)
    inputBridgeRef.current?.resetTriggers?.()
    const originChatId = chatId
    const originDraftId = draftScopeId
    const originChatKey = chatKey
    const originSessionId = sessionId
    // In Bot DM & group chats, intercept `/side` (with or without arguments) via side-model:
    // refuses cleanly in group chats, with attachments, or when empty; asks `side-ask` with
    // `recent: true` and opens the side chat instead of leaking `/side ...` to the main thread.
    if (!isAgentChat && stagedQuotes.length === 0 && /^\/side(?:\s|$)/u.test(rawValue)) {
      if (submittingSideRef.current) return
      submittingSideRef.current = true
      const submitEditSeq = draftEditSeqRef.current
      const startDraftRev = originChatId ? (draftRevision(originChatId) ?? 0) : null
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
          return
        }
      } catch (failure) {
        if (mountedRef.current && chatKeyRef.current === originChatKey) {
          setError(hostText(failure?.message ?? String(failure)))
        }
        return
      } finally {
        submittingSideRef.current = false
      }
    }
    // In Bot DM & group chats, intercept `/new-part` (and localized aliases, with or without
    // `@Bot` targets in groups) before generic bare-command or plain-message dispatch so
    // `/new-part @Bot` executes cleanly and validation/busy refusals preserve the draft.
    if (!isAgentChat && parseNewPartLine(rawValue) !== null) {
      if (await executeNewPart(rawValue)) return
    }
    // In Bot & group chats, submitting a bare local slash command (e.g. `/goal`,
    // `/new-part`, `/scheduled-task`, `/details`, `/shortcuts`) executes its action directly
    // instead of sending the literal slash text to the Bot.
    if (!isAgentChat && stagedQuotes.length === 0 && items.length === 0 && /^\/[^\s]+$/u.test(rawValue)) {
      if (bareSlashSubmitForRef.current === originChatKey) return
      bareSlashSubmitForRef.current = originChatKey
      const bare = rawValue.toLowerCase()
      const submitEditSeq = draftEditSeqRef.current
      try {
        const menusMod = await loadComposerMenus().catch(() => null)
        if (!mountedRef.current || chatKeyRef.current !== originChatKey || draftEditSeqRef.current !== submitEditSeq) {
          return
        }
        const matched = menusMod
          ? menusMod.buildSlashCommands({ roster: rosterRef.current, sessionId: originSessionId, actions })
            .find(cmd => cmd.kind !== 'insert'
              && typeof cmd.run === 'function'
              && (cmd.name.toLowerCase() === bare
                || (Array.isArray(cmd.aliases) && cmd.aliases.some(alias => `/${alias}`.toLowerCase() === bare))))
          : null
        if (matched) {
          setComposerText('', { caret: 0 })
          if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
          await matched.run()
          return
        }
      } catch (failure) {
        if (mountedRef.current && chatKeyRef.current === originChatKey) {
          setError(hostText(failure?.message ?? String(failure)))
        }
        return
      } finally {
        if (bareSlashSubmitForRef.current === originChatKey) bareSlashSubmitForRef.current = null
      }
      if (!mountedRef.current || chatKeyRef.current !== originChatKey || draftEditSeqRef.current !== submitEditSeq) {
        return
      }
    }
    // In Classic mode, handle client-side bare commands (`/model`, `/file`, `/files`, `/terminal`,
    // `/shortcuts`) and leading `/cmd` (including localized Chinese aliases `/计划`, `/压缩`,
    // `/目标`, `/权限`, `/导出`, `/反馈`), decorating bare `/permission` and bare `/feedback`
    // with interactive pickers/dialogs and executing host commands via `session-command-run`.
    if (isAgentChat && stagedQuotes.length === 0 && rawValue.startsWith('/')) {
      const match = /^\/([^\s]+)/u.exec(rawValue)
      const rawToken = match?.[1] ?? ''
      const rest = match ? rawValue.slice(match[0].length) : ''
      const hasArgs = rest.trim() !== ''
      const lowerToken = rawToken.toLowerCase()
      if (rawToken !== '') {
        if (!hasArgs && items.length === 0) {
          const clearDraft = () => {
            setComposerText('', { caret: 0 })
            if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
          }
          if (lowerToken === 'model' || rawToken === '模型') {
            clearDraft()
            openModelPicker()
            return
          }
          if (lowerToken === 'file' || rawToken === '文件') {
            clearDraft()
            openFilePicker()
            return
          }
          if (lowerToken === 'files' && typeof actions?.openFiles === 'function') {
            clearDraft()
            actions.openFiles()
            return
          }
          if (lowerToken === 'terminal' && actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function') {
            clearDraft()
            actions.newTerminal()
            return
          }
          if (lowerToken === 'shortcuts' && typeof actions?.openShortcuts === 'function') {
            clearDraft()
            actions.openShortcuts()
            return
          }
        }
        if (typeof actions?.runSessionCommand === 'function') {
          if (runningCommandForRef.current === originChatKey) return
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
                return
              }
              if (!hasArgs && items.length === 0 && resolved.name === 'feedback') {
                setComposerText('', { caret: 0 })
                if (originChatId) writeDraft({ chatId: originChatId, part: originSessionId, text: '', files: [] })
                openSessionFeedback()
                return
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
              return
            }
            if (!mountedRef.current || chatKeyRef.current !== originChatKey || draftEditSeqRef.current !== submitEditSeq) {
              return
            }
            fellThrough = true
          } finally {
            if (runningCommandForRef.current === originChatKey) runningCommandForRef.current = null
          }
          if (!fellThrough) return
        }
      }
    }
    const sentAt = Date.now()
    const files = draftFilesOf(items)
    const previous = draftSends.get(originChatKey)
    let request
    let mode
    let isFreshRequest = false
    if (sameSendDraft(previous, originChatKey, value, files)) {
      request = previous.request
      mode = previous.mode
    } else if (files.length === 0 && originDraftId) {
      const storedPending = readDraftPendingSend(originDraftId)
      // Never reuse an earlier attachment-bearing requestId after reload lost its File blobs:
      // only reuse persisted identity when the original send also had 0 attachments.
      if (
        storedPending
        && !(storedPending.pendingSend.attachmentCount > 0)
        && storedPending.text === rawText
        && sameDraftQuotesByContent(storedPending.quotes, stagedQuotes)
      ) {
        request = {
          requestId: storedPending.pendingSend.requestId,
          ...(storedPending.pendingSend.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
            ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN }
            : {}),
        }
        mode = storedPending.pendingSend.mode ?? options?.mode
      } else {
        request = { requestId: newSendRequestId(), fresh: true }
        mode = options?.mode
        isFreshRequest = true
      }
    } else {
      request = { requestId: newSendRequestId(), fresh: true }
      mode = options?.mode
      isFreshRequest = true
    }
    const requestId = request.requestId
    const preSubmitDraftRev = originDraftId ? readDraftRev(originDraftId) : null
    const preSubmitLocalEditId = originDraftId ? readDraftLocalEditId(originDraftId) : null
    const draft = {
      chatKey: originChatKey,
      draftScopeId: originDraftId,
      part: originSessionId,
      view: draftViewRef.current,
      editSeq: textEditSeqRef.current,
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
    // Clear the composer immediately on submit so the sent text never lingers while
    // waiting for host durability confirmation. On non-transport failure, the draft is
    // restored into an empty composer (keeping its requestId for idempotent retry) or
    // moved to FailedSendBar if the user already started typing or switched chats.
    lastSubmitAtRef.current = Date.now()
    quotesRef.current = []
    attachmentsRef.current = []
    setComposerText('', { caret: 0, resetTrigger: true })
    setQuotes([])
    setAttachments([])
    if (originDraftId) {
      if (hydratedChatRef.current === originDraftId) skipNextSaveRef.current = true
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
        requestId,
        expectedRev: preSubmitDraftRev,
        expectedEditId: preSubmitLocalEditId,
        byContentQuotes: true,
        fallbackDraft: draft,
        syncQuotes: syncSavedQuotes,
      })
    } else {
      syncSavedQuotes(originChatKey, [])
    }
    const isLive = () => mountedRef.current && chatKeyRef.current === originChatKey
    const liveRollover = () => {
      if (!mountedRef.current || textRef.current !== '' || (quotesRef.current?.length ?? 0) > 0 || (attachmentsRef.current?.length ?? 0) > 0) return false
      const active = rosterRef.current?.byId?.[sessionIdRef.current] ?? rosterRef.current?.roomsById?.[sessionIdRef.current]
      return active?.parts?.includes(originSessionId) === true || active?.ownParts?.includes(originSessionId) === true
    }
    trackInFlightUrls(items, true)
    trackInFlightSend(originChatKey, { requestId, text: value, items, time: sentAt })
    try {
      const sendOptions = {
        request,
        ...(isFreshRequest ? { fresh: true } : {}),
        ...(mode ? { mode } : {}),
        pendingUploads: uploadPromisesRef.current,
        limits: attachmentLimitsOf(rosterRef.current),
      }
      await onSend(value, items, sendOptions)
      finishInFlightSend(originChatKey, requestId, { succeeded: true })
      retireFailedSendsByRequestId(originChatKey, requestId)
      // Hand previewUrl cleanup to Chat's pending-message lifecycle on success,
      // and release cached upload results for the submitted attachments.
      for (const item of items) {
        if (item.previewUrl) ownedUrlsRef.current.delete(item.previewUrl)
        uploadResultsRef.current.delete(item.id)
      }
    } catch (failure) {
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
          const restoredFiles = draftFilesOf(rekeyedItems)
          for (const item of rekeyedItems) if (item.previewUrl) ownedUrlsRef.current.add(item.previewUrl)
          quotesRef.current = stagedQuotes
          attachmentsRef.current = rekeyedItems
          setComposerText(rawText, { caret: rawText.length })
          setQuotes(stagedQuotes)
          setAttachments(rekeyedItems)
          const nextChatKey = chatKeyRef.current
          const nextDraftId = draftScopeIdRef.current
          let restoredRev = null
          if (nextDraftId) {
            if (hydratedChatRef.current === nextDraftId) skipNextSaveRef.current = true
            writeDraft({
              chatId: nextDraftId,
              part: sessionIdRef.current,
              text: rawText,
              quotes: stagedQuotes,
              files: restoredFiles,
            })
            if (lastDraftPersisted) {
              restoredRev = readDraftRev(nextDraftId)
              if (pendingSendMeta) {
                let attached = setDraftPendingSend({
                  chatId: nextDraftId,
                  part: sessionIdRef.current,
                  text: rawText,
                  quotes: stagedQuotes,
                  expectedRev: restoredRev,
                  pendingSend: pendingSendMeta,
                })
                if (!attached) {
                  const liveSnap = readDraftSnapshot(nextDraftId)
                  if (
                    liveSnap
                    && liveSnap.rev
                    && liveSnap.rev !== restoredRev
                    && liveSnap.part === sessionIdRef.current
                    && liveSnap.text === rawText
                    && sameDraftQuotesByContent(liveSnap.quotes, stagedQuotes)
                    && !liveSnap.pendingSend
                  ) {
                    attached = setDraftPendingSend({
                      chatId: nextDraftId,
                      part: sessionIdRef.current,
                      text: rawText,
                      quotes: stagedQuotes,
                      expectedRev: liveSnap.rev,
                      pendingSend: pendingSendMeta,
                    })
                  }
                }
                if (attached) restoredRev = readDraftRev(nextDraftId)
              }
            } else if (pendingSendMeta) {
              writeDraft({
                chatId: nextDraftId,
                part: sessionIdRef.current,
                text: rawText,
                quotes: stagedQuotes,
                files: restoredFiles,
                pendingSend: pendingSendMeta,
              })
              restoredRev = lastDraftPersisted ? readDraftRev(nextDraftId) : null
            }
          }
          syncSavedQuotes(nextChatKey, stagedQuotes, { forceMemory: !nextDraftId || !lastDraftPersisted })
          lruSet(draftSends, nextChatKey, {
            ...draft,
            chatKey: nextChatKey,
            draftScopeId: nextDraftId,
            part: sessionIdRef.current,
            view: draftViewRef.current,
            editSeq: textEditSeqRef.current,
            textEdited: false,
            items: rekeyedItems,
            files: restoredFiles,
            draftRev: restoredRev,
            localEditId: nextDraftId ? readDraftLocalEditId(nextDraftId) : null,
          }, MAX_DRAFT_REVISIONS)
          setError(errMsg)
          return
        }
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
    } finally {
      trackInFlightUrls(items, false)
    }
  }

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
        quotesRef.current = restoreQuotes
        attachmentsRef.current = rekeyedItems
        setComposerText(restoreText, { caret: restoreText.length })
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
          writeDraft({
            chatId: scopeId,
            part: sessionIdRef.current,
            text: restoreText,
            quotes: restoreQuotes,
            files: restoredFiles,
          })
          if (lastDraftPersisted) {
            restoredRev = readDraftRev(scopeId)
            if (pendingSend) {
              let attached = setDraftPendingSend({
                chatId: scopeId,
                part: sessionIdRef.current,
                text: restoreText,
                quotes: restoreQuotes,
                expectedRev: restoredRev,
                pendingSend,
              })
              if (!attached) {
                const liveSnap = readDraftSnapshot(scopeId)
                if (
                  liveSnap
                  && liveSnap.rev
                  && liveSnap.rev !== restoredRev
                  && liveSnap.part === sessionIdRef.current
                  && liveSnap.text === restoreText
                  && sameDraftQuotesByContent(liveSnap.quotes, restoreQuotes)
                  && !liveSnap.pendingSend
                ) {
                  attached = setDraftPendingSend({
                    chatId: scopeId,
                    part: sessionIdRef.current,
                    text: restoreText,
                    quotes: restoreQuotes,
                    expectedRev: liveSnap.rev,
                    pendingSend,
                  })
                }
              }
              if (attached) restoredRev = readDraftRev(scopeId)
            }
          } else if (pendingSend) {
            writeDraft({
              chatId: scopeId,
              part: sessionIdRef.current,
              text: restoreText,
              quotes: restoreQuotes,
              files: restoredFiles,
              pendingSend,
            })
            restoredRev = lastDraftPersisted ? readDraftRev(scopeId) : null
          }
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
          setComposerText('', { caret: 0 })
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
      syncFailed: () => setFailedSends(getFailedSends(chatKey)),
    }
    liveDraftsByChat.set(chatKey, live)
    return () => {
      if (liveDraftsByChat.get(chatKey) === live) liveDraftsByChat.delete(chatKey)
    }
  }, [chatKey, abortUpload, syncSavedQuotes, setComposerText])

  const stop = useCallback(async () => {
    if (!running || stopping || typeof onStop !== 'function') return
    setError(null)
    setStopping(true)
    try {
      await onStop()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setStopping(false)
    }
  }, [running, stopping, onStop])

  // Global window-level double-Esc within 500ms stops the running turn scoped to the active
  // conversation, ignoring modals, dialogs, menus, open trigger menus, terminal, and other inputs.
  const stopRef = useRef(stop)
  stopRef.current = stop
  useEffect(() => {
    if (!running || stopping || typeof onStop !== 'function' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined
    }
    const onWindowKeyDown = (event) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key !== 'Escape') {
        lastEscAt.current = 0
        return
      }
      if (inputBridgeRef.current?.isComposing?.(event) || inputBridgeRef.current?.isMenuOpen?.()) {
        lastEscAt.current = 0
        return
      }
      const overlayOpen = hasEscapeLayer()
        || (typeof document !== 'undefined' && Boolean(document.querySelector?.('[aria-modal="true"], [role="menu"], [role="dialog"]')))
      if (overlayOpen) {
        lastEscAt.current = 0
        return
      }
      const target = event.target
      if (target && target !== inputBridgeRef.current?.getFieldNode?.() && typeof target.closest === 'function') {
        if (target.closest('.dsb-term, .xterm, textarea, input, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"]')) {
          lastEscAt.current = 0
          return
        }
      }
      const now = Date.now()
      if (now - lastEscAt.current <= 500) {
        lastEscAt.current = 0
        event.preventDefault()
        event.stopPropagation()
        void stopRef.current()
        return
      }
      lastEscAt.current = now
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [running, stopping, onStop])

  const userQueuedIds = useMemo(
    () => (Array.isArray(sessionQueue)
      ? sessionQueue.filter(item => item?.source?.kind === 'user'
        && !(hiddenQueueIds && (hiddenQueueIds.has(item.id) || (item.source?.rpcId && hiddenQueueIds.has(item.source.rpcId))))).map(item => item.id)
      : EMPTY_LIST),
    [sessionQueue, hiddenQueueIds],
  )
  const hasNonTextDraft = quotes.length > 0 || attachments.length > 0

  const submitRef = useRef(submit)
  submitRef.current = submit
  const onSubmitFromInput = useCallback(opts => submitRef.current(opts), [])
  const executeNewPartRef = useRef(executeNewPart)
  executeNewPartRef.current = executeNewPart
  const onExecuteNewPart = useCallback(line => executeNewPartRef.current(line), [])
  const onClearError = useCallback(() => setError(null), [])
  const onReportError = useCallback(message => setError(message), [])
  const onRetryFailedSend = useCallback((entry) => { void retryFailedSend(entry) }, [retryFailedSend])
  const onDismissFailedSend = useCallback((entry) => { removeFailedSend(entry.id, { revoke: true }) }, [removeFailedSend])
  const onZoomAttachment = useCallback((item) => {
    if (item?.isImage && item.previewUrl) setZoomedAttachment(item)
  }, [])
  const onCompactClassic = useCallback(() => runClassicCommand('/compact'), [runClassicCommand])

  const inputField = h(ComposerInput, {
    bridgeRef: inputBridgeRef,
    initialText,
    textRef,
    textOwnerChatKeyRef,
    quotesRef,
    attachmentsRef,
    lastEscAtRef: lastEscAt,
    steeringRef,
    lastSubmitAtRef,
    sessionId,
    chatKey,
    placeholder,
    disabled,
    running,
    isAgentChat,
    isRoomChat,
    isSubagent,
    enterToSend,
    runningEnter,
    hasNonTextDraft,
    userQueuedIds,
    roster,
    sessions,
    actions,
    planActive,
    ensureClassicCommands,
    runClassicCommand,
    openModelPicker,
    openFilePicker,
    openPermissionPicker,
    openSessionFeedback,
    noteTextEdit,
    saveDraftNow,
    onDraftFlagsChange,
    onPaste,
    onRemoveQuote: removeQuote,
    onSubmit: onSubmitFromInput,
    onExecuteNewPart,
    onClearError,
    onReportError,
    menuPortalRef: wrapRef,
  })

  const sendLabel = hasUploadingAttachment
    ? t('Still uploading…')
    : hasErrorAttachment
      ? t('Remove or retry failed attachments')
      : running
        ? (runningEnter === 'steer' ? t('Send now') : t('Queue for next turn'))
        : t('Send message')

  const showContinueButton = !running
    && !disabled
    && !draftFlags.hasText
    && quotes.length === 0
    && attachments.length === 0
    && Boolean(retryableFailure)
    && typeof onContinueFailure === 'function'

  const triggerContinueFailure = async () => {
    if (continuingFailure || !showContinueButton) return
    setError(null)
    setContinuingFailure(true)
    try {
      await onContinueFailure(retryableFailure)
    } catch (failure) {
      if (mountedRef.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mountedRef.current) setContinuingFailure(false)
    }
  }

  const inputRightEntries = useSlotEntries(slots, CONVERSATION_INPUT_RIGHT_SLOT)
  const slotOwner = useMemo(() => ({ sessionId, inputActions, disabled }), [sessionId, inputActions, disabled])
  const trailingControls = h('div', { className: 'dsb-composer-trailing' },
    inputRightEntries.map((entry, idx) => h(SlotEntryView, {
      key: entry.id ?? entry.order ?? idx,
      name: CONVERSATION_INPUT_RIGHT_SLOT,
      entry,
      owner: slotOwner,
    })),
    !isAgentChat && isBotDm ? h(ContextMeter, {
      pressure: classicControls?.contextPressure,
      breakdown: classicControls?.contextBreakdown,
      subtle: true,
    }) : null,
    h(ComposerVoice, { sessionId, inputActions, actions, useUi, useRoster, voiceChat: !isAgentChat, disabled }),
    running && typeof onStop === 'function' ? h('button', {
      type: 'button',
      className: 'dsb-stop',
      disabled: stopping,
      'aria-busy': stopping || undefined,
      'aria-label': t('Stop generating'),
      title: t('Stop generating'),
      onClick: () => { void stop() },
    }, h(StopIcon)) : null,
    showContinueButton ? h('button', {
      type: 'button',
      className: 'dsb-continue-btn',
      disabled: continuingFailure,
      'aria-busy': continuingFailure || undefined,
      onClick: () => { void triggerContinueFailure() },
    }, continuingFailure
      ? (retryableFailure?.paused ? t('Continuing…') : t('Retrying…'))
      : (retryableFailure?.paused ? t('Continue') : t('Retry'))) : null,
    h('button', {
      type: 'button',
      className: 'dsb-send',
      disabled: !canSend,
      'data-blocked': sendBlocked ? '' : undefined,
      'aria-label': sendLabel,
      title: sendLabel,
      onClick: () => { void submit({ mode: running ? runningEnter : undefined }) },
    }, h(ArrowUpIcon)))

  return h('div', { ref: wrapRef, className: 'dsb-composer-wrap' },
    h(FailedSendBar, {
      items: failedSends,
      disabled,
      reconnecting,
      onRetry: onRetryFailedSend,
      onRestore: restoreFailedSend,
      onDismiss: onDismissFailedSend,
    }),
    h(Fragment, null,
      error ? h('p', { className: 'dsb-composer-error', role: 'alert' }, error) : null,
      !error && commandNotice ? h('div', { className: 'dsb-composer-notice', role: 'status' },
        h('span', { className: 'dsb-composer-notice-text' }, commandNotice),
        h('button', { type: 'button', className: 'dsb-composer-notice-x', 'aria-label': t('Dismiss'), onClick: () => setCommandNotice(null) }, h(CloseIcon))) : null),
    h('div', {
      className: 'dsb-composer',
      'data-bt-composer': '',
      'data-multiline': (draftFlags.isMultiline || quotes.length > 0 || attachments.length > 0) || undefined,
      'data-running': (running && typeof onStop === 'function') || undefined,
      onMouseDown: (event) => {
        if (disabled || event.button !== 0) return
        const target = event.target
        if (!target) return
        // Ignore React portal events bubbling from dialogs/menus rendered outside the card DOM.
        if (typeof event.currentTarget?.contains === 'function' && !event.currentTarget.contains(target)) return
        if (typeof target.closest === 'function' && target.closest('textarea, input, button, a, select, label, [role="button"], [role="slider"], [role="listbox"], [contenteditable="true"]')) return
        event.preventDefault()
        inputBridgeRef.current?.focus?.({ preventScroll: true })
      },
    },
    h('input', { ref: fileInput, type: 'file', multiple: true, hidden: true, disabled, tabIndex: -1, onChange: onFilePick }),
    h(ComposerQuotes, {
      key: chatKey,
      items: quotes,
      onUpdateNote: updateQuoteNote,
      onRemove: removeQuote,
    }),
    h(ComposerAttachments, {
      items: attachments,
      onRemove: removeAttachment,
      onRetry: retryAttachment,
      onZoom: onZoomAttachment,
      onPutBackPaste: putBackPaste,
    }),
    h(Fragment, null,
      zoomedAttachment?.previewUrl ? h(ImageLightbox, {
        open: true,
        src: zoomedAttachment.previewUrl,
        alt: zoomedAttachment.name,
        caption: `${zoomedAttachment.name} · ${fileSizeText(zoomedAttachment.size)}`,
        onClose: () => setZoomedAttachment(null),
      }) : null,
      isAgentChat ? h(ClassicSessionFeedbackDialog, {
        open: sessionFeedbackOpen,
        pending: sessionFeedbackBusy,
        error: sessionFeedbackError,
        onClose: () => { if (!sessionFeedbackBusy) { setSessionFeedbackOpen(false); setSessionFeedbackError('') } },
        onSubmit: data => { void submitSessionFeedback(data) },
      }) : null),
    isAgentChat
      ? h(Fragment, null,
        inputField,
        h('div', { className: 'dsb-classic-footer' },
          h('div', { className: 'dsb-classic-footer-left' },
            h('div', { className: 'dsb-composer-tools' },
              h(AgentComposerPlus, { disabled, fileInput, actions })),
            h(ClassicControls, {
              sessionId,
              controls: classicControls,
              roster,
              actions,
              disabled,
              openModelRef,
              openPermissionRef,
              onCompact: onCompactClassic,
              onUpdated: setClassicControls,
            })),
          trailingControls))
      : h(Fragment, null,
        h('div', { className: 'dsb-composer-tools' },
          h(ComposerPlus, { sessionId, inputActions, useRoster, useWork, actions })),
        inputField,
        trailingControls)))
})

// Bottom area (Member status line, Queue Dock, and Composer). All business cards live
// in the conversation transcript tail (`ChatTail`); isolated from streaming frames.
export const ComposerArea = /* @__PURE__ */ memo(function ComposerArea({
  activeSessionId,
  viewedSessionId,
  isRoom,
  isClassic,
  name,
  locked,
  waitingForModel,
  readOnly,
  viewingSubagent,
  dmWriting,
  pendingQueue,
  hiddenQueueIds = null,
  composerRootRef,
  addFilesRef,
  withdrawRef,
  insertQuoteRef,
  insertTextRef,
  retryableFailure = null,
  onContinueFailure = null,
  runningRef,
  onSend,
  onStop,
  onWithdraw,
  popSubagent,
  actions,
  hooks,
  feed,
  sessionControlsStore,
  externalSessionControls,
  onExternalSessionControlsChange,
}) {
  const useWork = hooks.useWork ?? NO_WORK_HOOK
  const useSessionQueues = hooks.useSessionQueues ?? NO_OBJ_HOOK

  const subagentContinuable = Boolean(viewingSubagent && viewingSubagent.mode === 'continuable')
  const subagentReadOnly = Boolean(viewingSubagent && !subagentContinuable)
  const composerSessionId = subagentContinuable && viewedSessionId ? viewedSessionId : activeSessionId
  const sessionRunning = hooks.useSessionStatus(map => map.get(composerSessionId)?.running === true)
  const running = sessionRunning || (!isRoom && dmWriting)
  if (runningRef) runningRef.current = running

  const hasSharedSessionControls = Boolean(sessionControlsStore) || typeof onExternalSessionControlsChange === 'function'
  const [localSessionControls, setLocalSessionControls] = useState(null)
  const localSessionControlsRef = useRef(localSessionControls)
  localSessionControlsRef.current = localSessionControls
  const localFetchSeqRef = useRef(0)
  const subscribeControls = sessionControlsStore?.subscribe ?? NO_CONTROLS_SUBSCRIBE
  const getStoreSessionControls = useCallback(() => {
    if (!sessionControlsStore || !activeSessionId) return null
    const snap = sessionControlsStore.getSnapshot()
    return snap.sessionId === activeSessionId ? (snap.value ?? null) : null
  }, [sessionControlsStore, activeSessionId])
  const storeSessionControls = useSyncExternalStore(subscribeControls, getStoreSessionControls, getStoreSessionControls)
  const sessionControls = sessionControlsStore
    ? storeSessionControls
    : (hasSharedSessionControls ? externalSessionControls : localSessionControls)
  const activeSessionRef = useRef(activeSessionId)
  activeSessionRef.current = activeSessionId
  const setLocalSessionControlsIfChanged = useCallback((next) => {
    const prev = localSessionControlsRef.current
    const resolved = typeof next === 'function' ? next(prev) : next
    if (sessionControlsEqual(prev, resolved)) return
    localSessionControlsRef.current = resolved
    setLocalSessionControls(resolved)
  }, [])
  const setSessionControls = useCallback((next) => {
    if (typeof onExternalSessionControlsChange === 'function') {
      onExternalSessionControlsChange(next)
    } else if (sessionControlsStore) {
      if (activeSessionRef.current) sessionControlsStore.update(activeSessionRef.current, next)
    } else {
      setLocalSessionControlsIfChanged(next)
    }
  }, [onExternalSessionControlsChange, sessionControlsStore, setLocalSessionControlsIfChanged])
  const fetchSessionControls = useCallback(() => {
    if (hasSharedSessionControls || isRoom || !activeSessionId || typeof actions?.sessionControls !== 'function') return
    const targetId = activeSessionId
    const seq = ++localFetchSeqRef.current
    void Promise.resolve(actions.sessionControls(targetId))
      .then((value) => {
        if (localFetchSeqRef.current === seq && activeSessionRef.current === targetId && value && !sessionControlsEqual(localSessionControlsRef.current, value)) {
          localSessionControlsRef.current = value
          setLocalSessionControls(value)
        }
      })
      .catch(() => {})
  }, [hasSharedSessionControls, isRoom, activeSessionId, actions])
  const fetchSessionControlsRef = useRef(fetchSessionControls)
  fetchSessionControlsRef.current = fetchSessionControls
  useEffect(() => {
    if (hasSharedSessionControls) return undefined
    localFetchSeqRef.current += 1
    localSessionControlsRef.current = null
    setLocalSessionControls(null)
    if (isRoom || !activeSessionId) return undefined
    fetchSessionControlsRef.current()
    let throttleTimer = 0
    const scheduleRefresh = () => {
      if (throttleTimer) return
      throttleTimer = setTimeout(() => {
        throttleTimer = 0
        fetchSessionControlsRef.current()
      }, 250)
    }
    const offFeed = feed?.on?.((event, data) => {
      if (event === 'hello' && data?.resumed !== true) {
        if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0 }
        fetchSessionControlsRef.current()
      } else if (event === 'live' || event === 'revision') {
        scheduleRefresh()
      }
    })
    return () => {
      localFetchSeqRef.current += 1
      if (throttleTimer) clearTimeout(throttleTimer)
      offFeed?.()
    }
  }, [hasSharedSessionControls, isRoom, activeSessionId, feed])

  const subagentLabel = viewingSubagent?.label || viewingSubagent?.name || ''
  const placeholder = subagentContinuable
    ? (subagentLabel ? t('Message {name}', { name: subagentLabel }) : t('Message subagent'))
    : waitingForModel
      ? t('Pick a model and {name} can start.', { name })
      : name ? t('Message {name}', { name }) : t('Message')

  const dock = (dockName, element) => h(CardErrorBoundary, {
    name: `dock:${dockName}`,
    resetKey: composerSessionId,
    actions,
  }, element)

  return h('div', { ref: composerRootRef, className: 'dsb-composer-root' },
    !subagentReadOnly ? dock('queue', h(MemoDesktopQueueDock, {
      sessionId: composerSessionId,
      running,
      canSendIdle: !isRoom && !viewingSubagent,
      readOnly,
      useSessionQueues,
      pendingQueue,
      hiddenQueueIds,
      actions,
      classic: isClassic,
      onWithdraw,
    })) : null,
    subagentReadOnly
      ? h(MemoSubagentReadOnlyBar, { onBack: popSubagent })
      : h(Composer, {
        sessionId: composerSessionId,
        disabled: locked,
        running,
        placeholder,
        onSend,
        onStop,
        addFilesRef,
        withdrawRef,
        insertQuoteRef,
        insertTextRef,
        retryableFailure,
        onContinueFailure,
        externalControls: sessionControls,
        onExternalControlsChange: setSessionControls,
        actions,
        feed,
        isSubagent: Boolean(viewingSubagent),
        useUi: hooks.useUi,
        useRoster: hooks.useRoster,
        useWork,
        useSessions: hooks.useSessions,
        useSessionQueues,
        hiddenQueueIds,
        useRescuedDrafts: hooks.useRescuedDrafts,
        useConnection: hooks.useConnection,
      }))
})
