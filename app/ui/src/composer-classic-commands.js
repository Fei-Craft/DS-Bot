// Classic session controls, slash commands, feedback dialog, and trigger menu hook.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { activeComposerTrigger, applyTriggerText, useComposerMenusModule } from './composer-menus.js'
import { stageAttachmentItems } from './composer-attachments.js'

const EMPTY_LIST = Object.freeze([])

export function useComposerClassicControls({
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
  mountedRef,
  chatKeyRef,
  sessionIdRef,
  drafts,
  setError,
  onExecuteNewPart,
}) {
  const { text, caret, textRef, setText, setCaret, noteTextEdit, inputActions } = drafts

  const [localControls, setLocalControls] = useState(null)
  const hasExternalControls = typeof onExternalControlsChange === 'function'
  const classicControls = hasExternalControls ? (externalControls ?? null) : localControls
  const setClassicControls = useCallback((value) => {
    if (hasExternalControls) onExternalControlsChange(value)
    else setLocalControls(value)
  }, [hasExternalControls, onExternalControlsChange])

  const [classicCommands, setClassicCommands] = useState(EMPTY_LIST)
  const [classicSkills, setClassicSkills] = useState(EMPTY_LIST)
  const [classicFiles, setClassicFiles] = useState(EMPTY_LIST)
  const [sessionFeedbackOpen, setSessionFeedbackOpen] = useState(false)
  const [sessionFeedbackBusy, setSessionFeedbackBusy] = useState(false)
  const [sessionFeedbackError, setSessionFeedbackError] = useState('')
  const [commandNotice, setCommandNotice] = useState(null)
  const [menuIndex, setMenuIndex] = useState(0)
  const [dismissedKey, setDismissedKey] = useState(null)
  const [referenceTrigger, setReferenceTrigger] = useState(null)

  const openModelRef = useRef(undefined)
  const openPermissionRef = useRef(undefined)
  const fileQuerySeq = useRef(0)
  const classicControlsRef = useRef(classicControls)
  classicControlsRef.current = classicControls
  const classicCommandsRef = useRef(EMPTY_LIST)
  const commandsLoadedForRef = useRef(null)
  const commandsPromiseRef = useRef(null)
  const skillsLoadedForRef = useRef(null)
  const skillsPromiseRef = useRef(null)
  const runningCommandForRef = useRef(null)

  useEffect(() => {
    if (!commandNotice) return undefined
    const timer = setTimeout(() => setCommandNotice(null), 4500)
    return () => clearTimeout(timer)
  }, [commandNotice])

  useEffect(() => {
    setCommandNotice(null)
    setSessionFeedbackOpen(false)
    setSessionFeedbackError('')
  }, [chatKey])

  // Load session controls (model, effort, permissions, plan, todos, goal, context meter).
  // Slash commands & skills load lazily when `/` opens or is submitted so browsing cold
  // Classic sessions never wakes their Agent on Host.
  const needsControls = !hasExternalControls && (isAgentChat || isBotDm)
  const refreshClassicControls = useCallback(() => {
    if (!needsControls || !sessionId || typeof actions?.sessionControls !== 'function') return
    void Promise.resolve(actions.sessionControls(sessionId))
      .then((value) => {
        if (mountedRef.current && chatKeyRef.current === chatKey && value) setClassicControls(value)
      })
      .catch(() => {})
  }, [needsControls, sessionId, chatKey, actions, setClassicControls, mountedRef, chatKeyRef])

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
          setClassicCommands(list)
        }
        return list
      })
      .catch(() => EMPTY_LIST)
      .finally(() => {
        if (commandsPromiseRef.current?.promise === promise) commandsPromiseRef.current = null
      })
    commandsPromiseRef.current = { sessionId: targetSession, promise }
    return promise
  }, [isAgentChat, sessionId, actions, mountedRef, sessionIdRef])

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
  }, [sessionId, actions, mountedRef, sessionIdRef])

  const refreshClassicControlsRef = useRef(refreshClassicControls)
  refreshClassicControlsRef.current = refreshClassicControls
  const ensureClassicCommandsRef = useRef(ensureClassicCommands)
  ensureClassicCommandsRef.current = ensureClassicCommands
  const ensureClassicSkillsRef = useRef(ensureClassicSkills)
  ensureClassicSkillsRef.current = ensureClassicSkills

  useEffect(() => {
    classicCommandsRef.current = EMPTY_LIST
    commandsLoadedForRef.current = null
    commandsPromiseRef.current = null
    skillsLoadedForRef.current = null
    skillsPromiseRef.current = null
    fileQuerySeq.current += 1
    setClassicCommands(EMPTY_LIST)
    setClassicSkills(EMPTY_LIST)
    setClassicFiles(EMPTY_LIST)
    if (!needsControls || !sessionId) {
      if (!hasExternalControls) setClassicControls(null)
      return undefined
    }
    refreshClassicControlsRef.current()
    const offFeed = feed?.on?.((event, data) => {
      if (event === 'live' || event === 'revision' || (event === 'hello' && data?.resumed !== true)) refreshClassicControlsRef.current()
    })
    return () => { offFeed?.() }
  }, [needsControls, hasExternalControls, sessionId, feed, setClassicControls])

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
      setReferenceTrigger({ start, end })
      setDismissedKey(null)
      setMenuIndex(0)
      field.current?.focus?.({ preventScroll: true })
    })
  }, [feed, sessionId, inputActions, textRef, field])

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
  }, [isAgentChat, disabled, actions, sessionId, chatKey, setClassicControls, mountedRef, sessionIdRef, chatKeyRef, setError])

  const openModelPicker = useCallback(() => {
    if (disabled) return
    if (typeof openModelRef.current === 'function') {
      openModelRef.current()
      return
    }
    const triggerBtn = field.current?.closest?.('[data-bt-composer]')?.querySelector?.('[data-classic-controls] [data-model-menu], [data-classic-controls] .bt-model-trigger-compact')
    triggerBtn?.focus?.()
    triggerBtn?.click?.()
  }, [disabled, field])

  const openPermissionPicker = useCallback(() => {
    if (disabled) return
    if (typeof openPermissionRef.current === 'function') {
      openPermissionRef.current()
      return
    }
    const triggerBtn = field.current?.closest?.('[data-bt-composer]')?.querySelector?.('[data-classic-controls] .dsb-perm-btn')
    triggerBtn?.focus?.()
    triggerBtn?.click?.()
  }, [disabled, field])

  const openFilePicker = useCallback(() => {
    if (disabled) return
    fileInput.current?.click?.()
  }, [disabled, fileInput])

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
  }, [disabled, sessionFeedbackBusy, sessionId, actions, runClassicCommand, mountedRef, sessionIdRef])

  // Composer trigger menus: "+ → Reference a chat", "@mention" / "@file", and "/command" (+ skills/files).
  const rawTrigger = disabled ? null : (referenceTrigger
    ? { kind: 'reference', start: referenceTrigger.start, end: referenceTrigger.end, query: '' }
    : activeComposerTrigger(text, caret, { fileMentions: true }))
  const triggerKey = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}` : null
  const trigger = rawTrigger && dismissedKey !== triggerKey ? rawTrigger : null

  useEffect(() => {
    if (trigger?.kind !== 'command') return
    if (isAgentChat) void ensureClassicCommandsRef.current()
    void ensureClassicSkillsRef.current()
  }, [isAgentChat, sessionId, trigger?.kind])

  useEffect(() => {
    if (!trigger || (trigger.kind !== 'mention' && !(isAgentChat && trigger.kind === 'command'))) return undefined
    if (typeof actions?.sessionFiles !== 'function') return undefined
    const targetSessionId = sessionId
    const seq = ++fileQuerySeq.current
    void Promise.resolve(actions.sessionFiles(targetSessionId, trigger.query ?? ''))
      .then((res) => {
        if (mountedRef.current && fileQuerySeq.current === seq && sessionIdRef.current === targetSessionId && Array.isArray(res?.files)) {
          setClassicFiles(res.files)
        }
      })
      .catch(() => {})
    return () => { fileQuerySeq.current += 1 }
  }, [isAgentChat, sessionId, trigger?.kind, trigger?.query, actions, mountedRef, sessionIdRef])

  const planActive = Boolean(classicControls?.plan && (classicControls.plan.pending ? !classicControls.plan.active : classicControls.plan.active))
  const classicCatalog = useMemo(() => ({
    commands: isAgentChat ? classicCommands : EMPTY_LIST,
    skills: classicSkills,
    files: classicFiles,
    planActive,
  }), [isAgentChat, classicCommands, classicSkills, classicFiles, planActive])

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

  const menuBreadcrumb = useMemo(() => {
    if (trigger?.kind !== 'mention' || typeof trigger.query !== 'string') return ''
    const slash = trigger.query.lastIndexOf('/')
    return slash >= 0 ? trigger.query.slice(0, slash + 1) : ''
  }, [trigger?.kind, trigger?.query])

  const closeMenu = () => {
    if (referenceTrigger) setReferenceTrigger(null)
    else if (triggerKey) setDismissedKey(triggerKey)
  }

  const resetMenuState = useCallback(() => {
    setReferenceTrigger(null)
    setDismissedKey(null)
  }, [])

  const selectMenuItem = (item, { via = 'click' } = {}) => {
    if (!item || !trigger) return
    if (item.key === 'cmd:new-part') {
      const { text: effectiveText } = applyTriggerText(text, trigger, '/new-part')
      setReferenceTrigger(null)
      if (triggerKey) setDismissedKey(triggerKey)
      void onExecuteNewPart?.(effectiveText)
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
      textRef.current = nextText
      setText(nextText)
      setCaret(nextCaret)
      const focusCaret = () => {
        field.current?.focus?.({ preventScroll: true })
        field.current?.setSelectionRange?.(nextCaret, nextCaret)
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusCaret)
      else focusCaret()
      return
    }
    const { text: nextText, caret: nextCaret } = applyTriggerText(text, trigger, '')
    textRef.current = nextText
    setText(nextText)
    setCaret(nextCaret)
    setError(null)
    const originChatKey = chatKey
    try {
      void Promise.resolve(item.run?.()).catch((failure) => {
        if (mountedRef.current && chatKeyRef.current === originChatKey) {
          setError(hostText(failure?.message ?? String(failure)))
        }
      })
    } catch (failure) {
      if (mountedRef.current && chatKeyRef.current === originChatKey) {
        setError(hostText(failure?.message ?? String(failure)))
      }
    }
  }

  const menuLabel = trigger?.kind === 'command' ? t('Commands')
    : trigger?.kind === 'reference' ? t('Reference a chat')
      : isAgentChat ? t('Workspace files') : t('Mention a Bot')

  return {
    classicControls,
    setClassicControls,
    classicCommandsRef,
    commandsLoadedForRef,
    runningCommandForRef,
    ensureClassicCommands,
    runClassicCommand,
    openModelRef,
    openPermissionRef,
    openModelPicker,
    openPermissionPicker,
    openFilePicker,
    openSessionFeedback,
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
  }
}
