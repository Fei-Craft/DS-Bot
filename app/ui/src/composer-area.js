import { createElement as h, Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ComposerPlus, ComposerVoice } from '../../../ds-bot/src/client/composer.js'
import { chatOfSession } from '../../../ds-bot/src/client/draft-keep.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { isImeComposing, runningEnterMode, sendsOnEnter, submitModeForKey } from '../../../ds-bot/src/client/enter-key.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { ArrowUpIcon, CloseIcon, StopIcon } from '../../../ds-bot/src/client/icons.js'
import { hasEscapeLayer } from '../../../ds-bot/src/client/overlay-hooks.js'
import { readRescuedForChat } from '../../../ds-bot/src/client/question-draft.js'
import { ClassicControls, ContextMeter } from './classic-controls.js'
import { ClassicSessionFeedbackDialog } from './classic-feedback.js'
import { ComposerMenu } from './composer-menus.js'
import { AgentComposerPlus, ComposerAttachments, ComposerQuotes } from './composer-rails.js'
import { ImageLightbox } from './image-lightbox.js'
import { FailedSendBar, clearFailedSends, pruneFailedSends } from './failed-send-bar.js'
import { DesktopQueueDock } from './queue-dock.js'
import { CardErrorBoundary } from './error-boundary.js'
import { CONVERSATION_INPUT_RIGHT_SLOT, SlotEntryView, slots, useSlotEntries } from './slots.js'
import { SubagentReadOnlyBar } from './subagent-viewer.js'
import {
  clearDraftQuotes,
  draftSends,
  pruneDraftQuotes,
  useComposerDrafts,
  withdrawQueuedText,
} from './composer-draft-store.js'
import {
  attachmentLimitsOf,
  bytesToBase64,
  extractDroppedFiles,
  stageAttachmentItems,
  stageSingleAttachment,
  useComposerAttachments,
} from './composer-attachments.js'
import { useComposerFailedSends } from './composer-failed-sends.js'
import { useComposerClassicControls } from './composer-classic-commands.js'
import { executeNewPartStage, runComposerSubmit } from './composer-submit.js'

const EMPTY_OBJ = {}
const EMPTY_LIST = Object.freeze([])
const EMPTY_WORK = { bots: {}, approvals: [] }
const EMPTY_SESSIONS = { ids: [], byId: {} }
const CONNECTED_STATE = Object.freeze({ status: 'connected' })
const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_SESSIONS_HOOK = selector => selector(EMPTY_SESSIONS)
const NO_CONN_HOOK = selector => selector(CONNECTED_STATE)

const MemoDesktopQueueDock = memo(DesktopQueueDock)
const MemoSubagentReadOnlyBar = memo(SubagentReadOnlyBar)

const SUBMIT_STEER_GUARD_MS = 250

export {
  attachmentLimitsOf,
  bytesToBase64,
  clearDraftQuotes,
  clearFailedSends,
  extractDroppedFiles,
  pruneDraftQuotes,
  pruneFailedSends,
  stageAttachmentItems,
  stageSingleAttachment,
  withdrawQueuedText,
}

export const Composer = memo(function Composer({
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
  const rescued = useRescuedDrafts?.(state => readRescuedForChat(state, chatId, sessionId)) ?? ''

  const [stopping, setStopping] = useState(false)
  const [continuingFailure, setContinuingFailure] = useState(false)
  const [error, setError] = useState(null)
  const field = useRef(null)
  const fileInput = useRef(null)

  const runtimeRef = useRef(undefined)
  if (runtimeRef.current === undefined) {
    runtimeRef.current = {
      lastEscAt: 0,
      steering: false,
      composing: false,
      compositionEndAt: 0,
      mountedFocus: false,
      stop: null,
      isComposing: null,
      mountedRef: { current: true },
      draftScopeIdRef: { current: draftScopeId },
      chatKeyRef: { current: chatKey },
      sessionIdRef: { current: sessionId },
      rosterRef: { current: roster },
      draftsRef: { current: null },
      onSwitchChatRef: { current: null },
      onSyncFailedRef: { current: null },
      lastSubmitAtRef: { current: 0 },
      submittingSideRef: { current: false },
      submittingNewPartRef: { current: false },
      executeNewPartRef: { current: null },
    }
  }
  const rt = runtimeRef.current
  rt.draftScopeIdRef.current = draftScopeId
  rt.chatKeyRef.current = chatKey
  rt.sessionIdRef.current = sessionId
  rt.rosterRef.current = roster

  useEffect(() => {
    rt.mountedRef.current = true
    return () => { rt.mountedRef.current = false }
  }, [rt])

  useEffect(() => {
    rt.lastEscAt = 0
  }, [rt, sessionId, running])

  useEffect(() => {
    setContinuingFailure(false)
  }, [chatKey, draftScopeId])

  useEffect(() => {
    if (!running) setStopping(false)
  }, [running, sessionId])

  const attachmentsState = useComposerAttachments({
    sessionId,
    chatId,
    chatKey,
    disabled,
    actions,
    field,
    addFilesRef,
    rosterRef: rt.rosterRef,
    sessionIdRef: rt.sessionIdRef,
    mountedRef: rt.mountedRef,
    setError,
    draftsRef: rt.draftsRef,
  })

  const drafts = useComposerDrafts({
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
    draftScopeIdRef: rt.draftScopeIdRef,
    chatKeyRef: rt.chatKeyRef,
    sessionIdRef: rt.sessionIdRef,
    attachmentsState,
    setError,
    onSwitchChatRef: rt.onSwitchChatRef,
    onSyncFailedRef: rt.onSyncFailedRef,
  })
  rt.draftsRef.current = drafts

  const failedSendsState = useComposerFailedSends({
    chatKey,
    disabled,
    onSend,
    field,
    mountedRef: rt.mountedRef,
    chatKeyRef: rt.chatKeyRef,
    draftScopeIdRef: rt.draftScopeIdRef,
    sessionIdRef: rt.sessionIdRef,
    rosterRef: rt.rosterRef,
    drafts,
    attachmentsState,
    setError,
  })
  rt.onSyncFailedRef.current = failedSendsState.syncFailedForCurrentChat

  const classic = useComposerClassicControls({
    sessionId,
    chatKey,
    disabled,
    isAgentChat,
    isBotDm,
    roster,
    sessions,
    actions,
    feed,
    externalControls,
    onExternalControlsChange,
    field,
    fileInput,
    mountedRef: rt.mountedRef,
    chatKeyRef: rt.chatKeyRef,
    sessionIdRef: rt.sessionIdRef,
    drafts,
    setError,
    onExecuteNewPart: line => rt.executeNewPartRef.current?.(line),
  })
  rt.onSwitchChatRef.current = classic.resetMenuState

  const { text, setText, textRef, setCaret, quotes, quotesRef, noteTextEdit, removeQuote, updateQuoteNote, inputActions } = drafts
  const {
    attachments,
    attachmentsRef,
    zoomedAttachment,
    setZoomedAttachment,
    removeAttachment,
    retryAttachment,
    putBackPaste,
    onFilePick,
    onPaste,
  } = attachmentsState
  const { failedSends, retryFailedSend, restoreFailedSend, removeFailedSend } = failedSendsState
  const {
    classicControls,
    setClassicControls,
    runClassicCommand,
    openModelRef,
    openPermissionRef,
    sessionFeedbackOpen,
    setSessionFeedbackOpen,
    sessionFeedbackBusy,
    sessionFeedbackError,
    setSessionFeedbackError,
    submitSessionFeedback,
    commandNotice,
    setCommandNotice,
    menuItems,
    clampedMenuIndex,
    setMenuIndex,
    menuOpenRef,
    menuLabel,
    menuBreadcrumb,
    closeMenu,
    resetMenuState,
    selectMenuItem,
  } = classic

  const submitCtx = {
    sessionId,
    chatId,
    draftScopeId,
    chatKey,
    disabled,
    isAgentChat,
    actions,
    onSend,
    setError,
    mountedRef: rt.mountedRef,
    chatKeyRef: rt.chatKeyRef,
    draftScopeIdRef: rt.draftScopeIdRef,
    sessionIdRef: rt.sessionIdRef,
    rosterRef: rt.rosterRef,
    lastSubmitAtRef: rt.lastSubmitAtRef,
    submittingSideRef: rt.submittingSideRef,
    submittingNewPartRef: rt.submittingNewPartRef,
    drafts,
    attachmentsState,
    failedSendsState,
    classic,
  }
  rt.executeNewPartRef.current = line => executeNewPartStage(submitCtx, line)

  const submit = (options = {}) => runComposerSubmit(submitCtx, options)

  useLayoutEffect(() => {
    const node = field.current
    if (!node) return
    if (!text) {
      if (node.style.height !== '') node.style.height = ''
      return
    }
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [text])

  useEffect(() => {
    const isMount = !rt.mountedFocus
    rt.mountedFocus = true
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
  }, [rt, chatKey, sessionId, disabled])

  const enterToSend = sendsOnEnter(roster.prefs)
  const runningEnter = runningEnterMode(roster.prefs)

  const isComposing = (event) => isImeComposing(event)
    || rt.composing
    || (rt.compositionEndAt > 0 && Date.now() - rt.compositionEndAt < 50)
  const hasUploadingAttachment = attachments.some(item => item.status === 'uploading')
  const hasErrorAttachment = attachments.some(item => item.status === 'error')
  const attachmentSendBlocked = hasUploadingAttachment || hasErrorAttachment
  const hasDraft = text.trim() !== '' || quotes.length > 0 || attachments.length > 0
  const sendBlocked = attachmentSendBlocked || (disabled && hasDraft)
  const canSend = !disabled && !attachmentSendBlocked && hasDraft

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
  rt.stop = stop
  rt.isComposing = isComposing
  useEffect(() => {
    if (!running || stopping || typeof onStop !== 'function' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined
    }
    const onWindowKeyDown = (event) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key !== 'Escape') {
        rt.lastEscAt = 0
        return
      }
      if (rt.isComposing(event) || menuOpenRef.current) {
        rt.lastEscAt = 0
        return
      }
      const overlayOpen = hasEscapeLayer()
        || (typeof document !== 'undefined' && Boolean(document.querySelector?.('[aria-modal="true"], [role="menu"], [role="dialog"]')))
      if (overlayOpen) {
        rt.lastEscAt = 0
        return
      }
      const target = event.target
      if (target && target !== field.current && typeof target.closest === 'function') {
        if (target.closest('.dsb-term, .xterm, textarea, input, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"]')) {
          rt.lastEscAt = 0
          return
        }
      }
      const now = Date.now()
      if (now - rt.lastEscAt <= 500) {
        rt.lastEscAt = 0
        event.preventDefault()
        event.stopPropagation()
        void rt.stop()
        return
      }
      rt.lastEscAt = now
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [rt, running, stopping, onStop, menuOpenRef])

  const syncCaret = (event) => {
    const pos = event?.target?.selectionStart
    if (typeof pos === 'number') setCaret(pos)
  }

  const userQueuedIds = useMemo(
    () => (Array.isArray(sessionQueue)
      ? sessionQueue.filter(item => item?.source?.kind === 'user'
        && !(hiddenQueueIds && (hiddenQueueIds.has(item.id) || (item.source?.rpcId && hiddenQueueIds.has(item.source.rpcId))))).map(item => item.id)
      : EMPTY_LIST),
    [sessionQueue, hiddenQueueIds],
  )
  const canSteerQueuedEmpty = !disabled
    && text === ''
    && quotes.length === 0
    && attachments.length === 0
    && running
    && userQueuedIds.length > 0
    && typeof actions?.steerSessionQueue === 'function'
  const canSendQueuedEmpty = !disabled
    && !isRoomChat
    && !isSubagent
    && text === ''
    && quotes.length === 0
    && attachments.length === 0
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

  const inputField = h('div', { className: 'dsb-composer-input', 'data-input-scroll': '' },
    h('textarea', {
      ref: field,
      rows: 1,
      value: text,
      disabled,
      placeholder: effectivePlaceholder,
      'aria-label': effectivePlaceholder,
      'data-bt-composer-input': '',
      onChange: (event) => {
        if (event.target.value.trim() === '' && quotesRef.current.length === 0 && attachmentsRef.current.length === 0) {
          draftSends.delete(chatKey)
        }
        noteTextEdit()
        textRef.current = event.target.value
        setText(textRef.current)
        resetMenuState()
        const pos = event.target?.selectionStart
        setCaret(typeof pos === 'number' ? pos : event.target.value.length)
      },
      onCompositionStart: () => {
        rt.composing = true
        rt.compositionEndAt = 0
      },
      onCompositionEnd: () => {
        rt.composing = false
        rt.compositionEndAt = Date.now()
      },
      onClick: syncCaret,
      onKeyUp: (event) => {
        if (event?.key === 'Enter') rt.compositionEndAt = 0
        syncCaret(event)
      },
      onSelect: syncCaret,
      onBlur: () => {
        rt.composing = false
        rt.compositionEndAt = 0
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
            rt.lastEscAt = 0
            event.preventDefault()
            event.stopPropagation()
            closeMenu()
            return
          }
        }
        if (event.key !== 'Escape') rt.lastEscAt = 0
        if (event.key === 'Backspace' && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey && !isComposing(event) && text === '' && (quotesRef.current?.length ?? 0) > 0) {
          event.preventDefault()
          removeQuote(quotesRef.current.at(-1).id)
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
          if (text.trim() === '' && (quotesRef.current?.length ?? 0) === 0 && attachments.length === 0 && userQueuedIds.length > 0 && canTriggerQueued) {
            event.preventDefault()
            if (event.repeat || rt.steering || Date.now() - rt.lastSubmitAtRef.current < SUBMIT_STEER_GUARD_MS) return
            rt.steering = true
            const req = running
              ? actions.steerSessionQueue(sessionId, userQueuedIds)
              : (typeof actions?.sendSessionQueue === 'function'
                ? actions.sendSessionQueue(sessionId, userQueuedIds)
                : (async () => {
                  for (const id of userQueuedIds) await actions.updateSessionQueue(sessionId, id, { kind: 'send' })
                })())
            void Promise.resolve(req)
              .catch(err => actions?.reportError?.(err, 'queue'))
              .finally(() => { rt.steering = false })
            return
          }
          event.preventDefault()
          void submit({ mode: running ? submitMode : undefined })
        }
      },
    }))

  const sendLabel = hasUploadingAttachment
    ? t('Still uploading…')
    : hasErrorAttachment
      ? t('Remove or retry failed attachments')
      : running
        ? (runningEnter === 'steer' ? t('Send now') : t('Queue for next turn'))
        : t('Send message')

  const showContinueButton = !running
    && !disabled
    && text.trim() === ''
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
      if (rt.mountedRef.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (rt.mountedRef.current) setContinuingFailure(false)
    }
  }

  const inputRightEntries = useSlotEntries(slots, CONVERSATION_INPUT_RIGHT_SLOT)
  const trailingControls = h('div', { className: 'dsb-composer-trailing' },
    inputRightEntries.map((entry, idx) => h(SlotEntryView, {
      key: entry.id ?? entry.order ?? idx,
      name: CONVERSATION_INPUT_RIGHT_SLOT,
      entry,
      owner: { sessionId, inputActions, disabled },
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

  return h('div', { className: 'dsb-composer-wrap' },
    h(FailedSendBar, {
      items: failedSends,
      disabled,
      reconnecting,
      onRetry: entry => { void retryFailedSend(entry) },
      onRestore: restoreFailedSend,
      onDismiss: entry => removeFailedSend(entry.id, { revoke: true }),
    }),
    error ? h('p', { className: 'dsb-composer-error', role: 'alert' }, error) : null,
    !error && commandNotice ? h('div', { className: 'dsb-composer-notice', role: 'status' },
      h('span', { className: 'dsb-composer-notice-text' }, commandNotice),
      h('button', { type: 'button', className: 'dsb-composer-notice-x', 'aria-label': t('Dismiss'), onClick: () => setCommandNotice(null) }, h(CloseIcon))) : null,
    menuItems.length > 0 ? h(ComposerMenu, {
      items: menuItems,
      activeIndex: clampedMenuIndex,
      label: menuLabel,
      breadcrumb: menuBreadcrumb,
      onHover: setMenuIndex,
      onSelect: item => selectMenuItem(item, { via: 'click' }),
    }) : null,
    h('div', {
      className: 'dsb-composer',
      'data-bt-composer': '',
      'data-multiline': (text.includes('\n') || quotes.length > 0 || attachments.length > 0) || undefined,
      'data-running': (running && typeof onStop === 'function') || undefined,
      onMouseDown: (event) => {
        if (disabled || event.button !== 0) return
        const target = event.target
        if (!target) return
        // Ignore React portal events bubbling from dialogs/menus rendered outside the card DOM.
        if (typeof event.currentTarget?.contains === 'function' && !event.currentTarget.contains(target)) return
        if (typeof target.closest === 'function' && target.closest('textarea, input, button, a, select, label, [role="button"], [role="slider"], [contenteditable="true"]')) return
        event.preventDefault()
        field.current?.focus?.({ preventScroll: true })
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
      onZoom: item => { if (item?.isImage && item.previewUrl) setZoomedAttachment(item) },
      onPutBackPaste: putBackPaste,
    }),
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
    }) : null,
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
              onCompact: () => runClassicCommand('/compact'),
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
export const ComposerArea = memo(function ComposerArea({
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

  const hasSharedSessionControls = typeof onExternalSessionControlsChange === 'function'
  const [localSessionControls, setLocalSessionControls] = useState(null)
  const sessionControls = hasSharedSessionControls ? externalSessionControls : localSessionControls
  const setSessionControls = hasSharedSessionControls ? onExternalSessionControlsChange : setLocalSessionControls
  const activeSessionRef = useRef(activeSessionId)
  activeSessionRef.current = activeSessionId
  const fetchSessionControls = useCallback(() => {
    if (hasSharedSessionControls || isRoom || !activeSessionId || typeof actions?.sessionControls !== 'function') return
    const targetId = activeSessionId
    void Promise.resolve(actions.sessionControls(targetId))
      .then((value) => {
        if (activeSessionRef.current === targetId && value) setLocalSessionControls(value)
      })
      .catch(() => {})
  }, [hasSharedSessionControls, isRoom, activeSessionId, actions])
  const fetchSessionControlsRef = useRef(fetchSessionControls)
  fetchSessionControlsRef.current = fetchSessionControls
  useEffect(() => {
    if (hasSharedSessionControls) return undefined
    setLocalSessionControls(null)
    if (isRoom || !activeSessionId) return undefined
    fetchSessionControlsRef.current()
    const offFeed = feed?.on?.((event, data) => {
      if (event === 'live' || event === 'revision' || (event === 'hello' && data?.resumed !== true)) {
        fetchSessionControlsRef.current()
      }
    })
    return () => { offFeed?.() }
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
