// Compact floating Quick Assistant view loaded inside the dedicated always-on-top window
// (`/?view=quick-assistant`). Shares the live DSH Host session history with the main window.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { appearanceCss } from '../../../ds-bot/src/client/appearance.js'
import { MarkdownText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  LockIcon,
  PinMarkIcon,
  SendIcon,
  StopIcon,
} from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { applyFrame, emptyLog, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import {
  formatBindingCaps,
  isMacPlatform,
} from '../../../ds-bot/src/client/shortcuts-model.js'
import { currentPart, stripToolCallTags } from '../../../ds-bot/src/client/text.js'
import { readSavedPrefs } from '../../../ds-bot/src/client/team-core/store.js'
import { allThemes, SERIF_REPLIES, themeCss, themesOf } from '../../../ds-bot/src/client/themes.js'
import { PopoverMenu, useAnchoredMenu, useScrollFade } from '../../../ds-bot/src/client/ui/popover.js'
import { contentParts } from '../../../ds-bot/src/client/user-message.js'
import { readAppearance } from '../../../ds-bot/src/shared/appearance.js'
import { openFeed, openSessionFollow } from './api.js'
import { paintMode } from './mode.js'
import './quick-assistant.css'

const SERIF_REPLIES_RULE = SERIF_REPLIES.slice(SERIF_REPLIES.lastIndexOf('{'))
const LAST_BOT_KEY = 'ds-bot:quick-assistant-bot'
const MAX_VISIBLE_TURNS = 12
const DEFAULT_QUICK_ASSISTANT_BINDING = Object.freeze({
  code: 'Space',
  mod: false,
  ctrl: false,
  alt: true,
  shift: true,
})

function textFromAssistantContent(content) {
  if (typeof content === 'string') return stripToolCallTags(content).trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
    .map(block => stripToolCallTags(block.text).trim())
    .filter(Boolean)
    .join('\n\n')
}

function textFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return stripToolCallTags(parts.join(''))
}

function isWritingSettled(log) {
  const writing = log?.writing
  if (!writing) return true
  const events = Array.isArray(log?.events) ? log.events : []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if ((ev?.seq ?? -1) <= (writing.startedAfterSeq ?? -1)) break
    if ((ev?.type === 'assistant/message' || ev?.type === 'assistant/attempt')
      && ev.data?.turn === writing.turn && ev.data?.step === writing.step) return true
  }
  return false
}

/**
 * Extracts compact user + assistant message turns from a DSH SessionLog for quick viewing,
 * matching the real DSH SessionLog event contract (`session-transcript.js`).
 */
export function extractQuickTurns(log) {
  const turns = []
  const events = Array.isArray(log?.events) ? log.events : []
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'user/message') {
      if (ev.data?.source?.kind !== 'user') continue
      const rawContent = ev.data?.content
      const text = Array.isArray(rawContent)
        ? contentParts(rawContent).text.trim()
        : (typeof rawContent === 'string' ? rawContent.trim() : '')
      if (text) turns.push({ id: `u-${ev.seq ?? turns.length}`, role: 'user', text })
    } else if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content ?? ev.data?.content
      const text = textFromAssistantContent(content)
      if (text) turns.push({ id: `a-${ev.seq ?? turns.length}`, role: 'assistant', text })
    }
  }
  const streaming = textFromBlocks(writingBlocks(log))
  const isStreaming = Boolean(log?.writing) && !isWritingSettled(log)
  const trimmed = turns.slice(-MAX_VISIBLE_TURNS)
  if (isStreaming) {
    trimmed.push({
      id: `stream-${log.writing?.attemptId ?? 'live'}`,
      role: 'assistant',
      text: streaming,
      streaming: true,
    })
  }
  return trimmed
}

function formatHintCaps(binding, mac) {
  const caps = formatBindingCaps(binding, mac)
  if (!mac) return caps
  return caps.map((cap) => {
    if (cap === '⌥') return 'Option'
    if (cap === '⇧') return 'Shift'
    if (cap === '⌘') return 'Cmd'
    if (cap === '⌃') return 'Ctrl'
    return cap
  })
}

function readSavedBotId() {
  try { return globalThis.localStorage?.getItem(LAST_BOT_KEY) ?? '' } catch { return '' }
}

function saveBotId(botId) {
  try {
    if (botId) globalThis.localStorage?.setItem(LAST_BOT_KEY, botId)
  } catch { /* storage unavailable */ }
}

function resolveDarkForMode(mode) {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  try {
    return Boolean(globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches)
  } catch {
    return false
  }
}

function registeredBindingOf(state) {
  const item = state?.items?.['quick-assistant']
  if (!item || item.registered !== true) return null
  return item.binding ?? null
}

export function QuickAssistantApp({
  bridge = globalThis.dsBotApp,
  rpc = call,
  followSession = openSessionFollow,
  followFeed = openFeed,
  applyMode = paintMode,
  feedDebounceMs = 250,
} = {}) {
  const mac = isMacPlatform()
  const [roster, setRoster] = useState(null)
  const [selectedBotId, setSelectedBotId] = useState(() => readSavedBotId())
  const [allowPrivateSelection, setAllowPrivateSelection] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [shortcutBinding, setShortcutBinding] = useState(() => (
    typeof bridge?.globalShortcuts?.getState === 'function' ? null : DEFAULT_QUICK_ASSISTANT_BINDING
  ))
  const [sessionLog, setSessionLog] = useState(() => emptyLog())
  const [streamError, setStreamError] = useState('')
  const [streamLost, setStreamLost] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [copiedId, setCopiedId] = useState(null)

  const inputRef = useRef(null)
  const threadRef = useRef(null)
  const logRef = useRef(sessionLog)
  logRef.current = sessionLog
  const activeSessionRef = useRef('')
  const followHandleRef = useRef(null)
  const resyncRef = useRef(false)
  const streamTerminalRef = useRef(false)
  const sendSeqRef = useRef(0)
  const selectSeqRef = useRef(0)
  const pendingPrivateTargetRef = useRef(false)
  const isPrivateBotRef = useRef(false)
  const pendingRetryRef = useRef(null)
  const copyTimerRef = useRef(null)
  const mountedRef = useRef(true)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const botMenu = useAnchoredMenu(220, 'left')

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
  }, [])

  // Load initial team roster & listen for real DSH feed SSE events (`revision`, `live`, `hello`).
  useEffect(() => {
    let alive = true
    let stateSeq = 0
    let debounceTimer = null
    const loadState = () => {
      const reqSeq = ++stateSeq
      Promise.resolve(rpc('state')).then((next) => {
        if (!alive || reqSeq !== stateSeq || !next || typeof next !== 'object') return
        setRoster(next)
      }).catch(() => {})
    }
    const scheduleLoadState = () => {
      if (feedDebounceMs <= 0) {
        loadState()
        return
      }
      if (debounceTimer !== null) return
      debounceTimer = setTimeout(() => {
        debounceTimer = null
        loadState()
      }, feedDebounceMs)
    }
    loadState()
    const stopFeed = typeof followFeed === 'function'
      ? followFeed((event, data) => {
        if (event === 'hello' && data?.resumed !== true) {
          if (debounceTimer !== null) {
            clearTimeout(debounceTimer)
            debounceTimer = null
          }
          loadState()
        } else if (event === 'revision' || event === 'live') {
          scheduleLoadState()
        }
      })
      : undefined
    return () => {
      alive = false
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      if (typeof stopFeed === 'function') stopFeed()
    }
  }, [rpc, followFeed, feedDebounceMs])

  // Sync team theme, accent, fonts, appearance mode, and Electron window background.
  // Warm up from saved prefs until `roster` arrives so colors and fonts match the main window.
  const effectivePrefs = useMemo(() => roster?.prefs ?? readSavedPrefs() ?? {}, [roster?.prefs])
  const themeMode = readAppearance(effectivePrefs?.appearance).mode
  const themeStyleRef = useRef(null)
  useEffect(() => {
    if (typeof document === 'undefined' || !document.head) return undefined
    const style = document.createElement('style')
    style.dataset.btQaTheme = ''
    document.head.appendChild(style)
    themeStyleRef.current = style
    return () => {
      style.remove()
      if (themeStyleRef.current === style) themeStyleRef.current = null
    }
  }, [])
  useEffect(() => {
    const style = themeStyleRef.current
    if (!style) return
    const theme = themesOf(effectivePrefs)[effectivePrefs?.theme] ?? allThemes().deepseek
    const serifQaCss = theme?.css?.includes(SERIF_REPLIES)
      ? `\n.bt-qa-prose,.bt-qa-prose .bt-md,.bt-qa-prose .bt-md :is(h1,h2,h3,h4,h5,h6,th,td)${SERIF_REPLIES_RULE}`
      : ''
    style.textContent = `${themeCss(theme, effectivePrefs?.accent)}${serifQaCss}\n${appearanceCss({
      appearance: effectivePrefs?.appearance,
      theme,
      fonts: true,
      safe: false,
    })}`
  }, [effectivePrefs])
  useEffect(() => {
    if (typeof applyMode === 'function') applyMode(themeMode)
    const syncBg = () => {
      const dark = resolveDarkForMode(themeMode)
      bridge?.quickAssistant?.setTheme?.(dark ? 'dark' : 'light')
    }
    syncBg()
    if (themeMode !== undefined) return undefined
    const media = typeof globalThis.matchMedia === 'function'
      ? globalThis.matchMedia('(prefers-color-scheme: dark)')
      : null
    if (!media || typeof media.addEventListener !== 'function') return undefined
    media.addEventListener('change', syncBg)
    return () => { media.removeEventListener('change', syncBg) }
  }, [themeMode, applyMode, bridge])

  const reconnectStream = useCallback(() => {
    const handle = followHandleRef.current
    if (!handle || typeof handle.reopen !== 'function') return
    resyncRef.current = true
    streamTerminalRef.current = false
    setStreamError('')
    setStreamLost(false)
    handle.reopen()
  }, [])

  // Sync pin state, global shortcut display hint, and auto-focus on window show.
  // When hidden or re-opened unpinned, reset back to the last non-private / Main Bot so a
  // private Bot never unexpectedly pops up or flashes over a shared screen.
  useEffect(() => {
    const qa = bridge?.quickAssistant
    const gs = bridge?.globalShortcuts
    let alive = true
    if (typeof qa?.getState === 'function') {
      Promise.resolve(qa.getState()).then((s) => {
        if (alive && s && typeof s.pinned === 'boolean') setPinned(s.pinned)
      }).catch(() => {})
    }
    if (typeof gs?.getState === 'function') {
      Promise.resolve(gs.getState()).then((s) => {
        if (!alive || !s || typeof s !== 'object') return
        setShortcutBinding(registeredBindingOf(s))
      }).catch(() => {})
    }
    const offShown = qa?.onShown?.((s) => {
      pendingRetryRef.current = null
      const isPinned = typeof s?.pinned === 'boolean' ? s.pinned : pinnedRef.current
      if (typeof s?.pinned === 'boolean') setPinned(s.pinned)
      if (!isPinned) {
        selectSeqRef.current += 1
        pendingPrivateTargetRef.current = false
        setAllowPrivateSelection(false)
        setSelectedBotId(readSavedBotId())
      }
      if (streamTerminalRef.current) reconnectStream()
      focusInput()
    })
    const offState = qa?.onState?.((s) => {
      const isPinned = typeof s?.pinned === 'boolean' ? s.pinned : pinnedRef.current
      if (typeof s?.pinned === 'boolean') setPinned(s.pinned)
      if (s?.visible === false) {
        pendingRetryRef.current = null
        if (!isPinned) {
          selectSeqRef.current += 1
          pendingPrivateTargetRef.current = false
          setAllowPrivateSelection(false)
          setSelectedBotId(readSavedBotId())
        }
      }
    })
    const offGlobal = gs?.onChange?.((s) => {
      if (s && typeof s === 'object') setShortcutBinding(registeredBindingOf(s))
    })
    focusInput()
    return () => {
      alive = false
      if (typeof offShown === 'function') offShown()
      if (typeof offState === 'function') offState()
      if (typeof offGlobal === 'function') offGlobal()
    }
  }, [bridge, focusInput, reconnectStream])

  // Resolve available Bots and active Bot (defaulting to last non-private Bot or Main Bot).
  const bots = useMemo(() => {
    const list = Array.isArray(roster?.bots)
      ? roster.bots
      : roster?.byId ? Object.values(roster.byId) : []
    const mainId = roster?.mainBotId
    return [...list].sort((a, b) => {
      if (a.id === mainId) return -1
      if (b.id === mainId) return 1
      return String(a.name ?? '').localeCompare(String(b.name ?? ''))
    })
  }, [roster])

  const activeBot = useMemo(() => {
    if (bots.length === 0) return null
    const found = bots.find(b => b.id === selectedBotId)
    if (found && (allowPrivateSelection || found.private !== true)) return found
    const main = roster?.mainBotId ? bots.find(b => b.id === roster.mainBotId && b.private !== true) : null
    return main ?? bots.find(b => b.private !== true) ?? bots[0]
  }, [bots, selectedBotId, allowPrivateSelection, roster?.mainBotId])

  const isPrivateBot = activeBot?.private === true
  isPrivateBotRef.current = isPrivateBot

  // Enable OS screen-capture protection while viewing a private Bot in the floating window.
  useEffect(() => {
    void Promise.resolve(bridge?.quickAssistant?.setContentProtection?.(isPrivateBot)).catch(() => {})
  }, [bridge, isPrivateBot])

  const activeSessionId = useMemo(() => (activeBot ? currentPart(activeBot) : ''), [activeBot])
  activeSessionRef.current = activeSessionId

  // Follow the active Bot's live DSH Session stream so replies stream in real time
  // and persist in the shared conversation history.
  useEffect(() => {
    sendSeqRef.current += 1
    pendingRetryRef.current = null
    resyncRef.current = false
    streamTerminalRef.current = false
    const freshLog = emptyLog()
    logRef.current = freshLog
    setSending(false)
    setSessionLog(freshLog)
    setSendError('')
    setStreamError('')
    setStreamLost(false)
    followHandleRef.current = null
    if (!activeSessionId || typeof followSession !== 'function') return undefined
    const handle = followSession({
      sessionId: activeSessionId,
      max: 40,
      after: () => (resyncRef.current ? -1 : logRef.current.cursor),
    }, (event, data) => {
      if (event === 'frame') {
        resyncRef.current = false
        streamTerminalRef.current = false
        setStreamLost(false)
        setStreamError('')
        const prevCursor = typeof logRef.current?.cursor === 'number' ? logRef.current.cursor : -1
        const { log: nextLog, reopen } = applyFrame(logRef.current, data)
        logRef.current = nextLog
        if (pendingRetryRef.current?.sessionId === activeSessionId) {
          const nextEvents = Array.isArray(nextLog?.events) ? nextLog.events : []
          for (let i = nextEvents.length - 1; i >= 0; i -= 1) {
            const ev = nextEvents[i]
            if (typeof ev?.seq === 'number' && ev.seq <= prevCursor) break
            if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'user') continue
            const rawContent = ev.data?.content
            const evText = Array.isArray(rawContent)
              ? contentParts(rawContent).text.trim()
              : (typeof rawContent === 'string' ? rawContent.trim() : '')
            if (evText === pendingRetryRef.current.text) {
              pendingRetryRef.current = null
              break
            }
          }
        }
        setSessionLog(nextLog)
        if (reopen) handle.reopen()
      } else if (event === 'error') {
        if (data?.code === 'bot/stale' && !resyncRef.current) {
          resyncRef.current = true
          handle.reopen()
          return
        }
        streamTerminalRef.current = true
        setStreamLost(false)
        if (logRef.current.writing) {
          const settledLog = { ...logRef.current, writing: null }
          logRef.current = settledLog
          setSessionLog(settledLog)
        }
        const message = typeof data?.message === 'string' && data.message.trim() !== ''
          ? data.message
          : t('Connection lost. Reconnect now')
        setStreamError(message)
      } else if (event === 'lost') {
        setStreamLost(true)
      }
    })
    followHandleRef.current = handle
    return () => {
      if (followHandleRef.current === handle) followHandleRef.current = null
      handle.close()
    }
  }, [activeSessionId, followSession])

  const logMatchesSession = Boolean(activeSessionId) && sessionLog?.header?.id === activeSessionId
  const turns = useMemo(() => (logMatchesSession ? extractQuickTurns(sessionLog) : []), [logMatchesSession, sessionLog])
  const isGenerating = logMatchesSession && Boolean(sessionLog?.writing) && !isWritingSettled(sessionLog)

  useScrollFade(threadRef, { syncKey: activeSessionId })

  useEffect(() => {
    const el = threadRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [turns.length, turns[turns.length - 1]?.text])

  // Escape dismisses the floating window only when no higher-priority layer (such as the
  // Bot selector PopoverMenu at ESCAPE_PRIORITY.MENU) is open.
  useEscape(() => {
    bridge?.quickAssistant?.hide?.()
  }, true, { priority: ESCAPE_PRIORITY.PANEL })

  const selectBot = (bot) => {
    const botId = typeof bot === 'string' ? bot : bot?.id
    if (!botId) return
    const isPrivate = bot?.private === true
    const seq = ++selectSeqRef.current
    pendingPrivateTargetRef.current = isPrivate
    botMenu.close()
    const commit = () => {
      if (!mountedRef.current || selectSeqRef.current !== seq) {
        if (isPrivate && mountedRef.current && !isPrivateBotRef.current && !pendingPrivateTargetRef.current) {
          void Promise.resolve(bridge?.quickAssistant?.setContentProtection?.(false)).catch(() => {})
        }
        return
      }
      setAllowPrivateSelection(isPrivate)
      setSelectedBotId(botId)
      // Never persist private Bots to localStorage so global hotkey never auto-exposes them.
      if (!isPrivate) saveBotId(botId)
      focusInput()
    }
    if (isPrivate && typeof bridge?.quickAssistant?.setContentProtection === 'function') {
      // Wait for OS screen-capture protection to take effect before rendering the private Bot.
      const pending = bridge.quickAssistant.setContentProtection(true)
      if (pending && typeof pending.then === 'function') {
        pending.then(commit, commit)
        return
      }
    }
    commit()
  }

  const togglePin = () => {
    const next = !pinned
    setPinned(next)
    Promise.resolve(bridge?.quickAssistant?.setPinned?.(next)).then((res) => {
      if (res && typeof res.pinned === 'boolean') setPinned(res.pinned)
    }).catch(() => {})
  }

  const openInMain = () => {
    bridge?.quickAssistant?.openInMain?.(activeSessionId || '')
  }

  const hideWindow = () => {
    bridge?.quickAssistant?.hide?.()
  }

  const copyReply = (id, text) => {
    Promise.resolve(writeClipboard(text)).then(() => {
      if (!mountedRef.current) return
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      setCopiedId(id)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        if (mountedRef.current) setCopiedId(prev => (prev === id ? null : prev))
      }, 1500)
    }).catch(() => {})
  }

  const sendPrompt = async () => {
    const text = draft.trim()
    const targetSessionId = activeSessionId
    if (!text || !targetSessionId || sending) return
    const seq = ++sendSeqRef.current
    const prev = pendingRetryRef.current
    const isRetry = Boolean(prev && prev.sessionId === targetSessionId && prev.text === text)
    const requestId = isRetry
      ? prev.requestId
      : `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const attempt = { sessionId: targetSessionId, text, requestId }
    pendingRetryRef.current = attempt
    setSending(true)
    setSendError('')
    setDraft('')
    try {
      const payload = isRetry
        ? { sessionId: targetSessionId, text, requestId }
        : { sessionId: targetSessionId, text, requestId, fresh: true }
      const ok = await rpc('send', payload)
      if (ok !== true) throw new Error(t('Request failed'))
      if (pendingRetryRef.current === attempt) pendingRetryRef.current = null
    } catch (error) {
      if (mountedRef.current && sendSeqRef.current === seq && activeSessionRef.current === targetSessionId) {
        setDraft(prev => (prev === '' ? text : prev))
        setSendError(error instanceof Error ? error.message : t('Request failed'))
      }
    } finally {
      if (mountedRef.current && sendSeqRef.current === seq) {
        setSending(false)
        focusInput()
      }
    }
  }

  const stopGenerating = () => {
    if (!activeBot?.id) return
    void Promise.resolve(rpc('stop-chat', { botId: activeBot.id })).catch(() => {})
  }

  const onComposerKeyDown = (event) => {
    if (isImeComposing(event)) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendPrompt()
    }
  }

  const botName = activeBot?.name ?? t('Main Bot')
  const hintCaps = formatHintCaps(shortcutBinding, mac)

  return h('main', { className: 'bt-qa-shell', 'data-quick-assistant': '', 'data-private': isPrivateBot ? 'true' : undefined },
    h('header', { className: 'bt-qa-header' },
      h('button', {
        ref: botMenu.button,
        type: 'button',
        className: 'bt-qa-bot-pill',
        'aria-haspopup': 'menu',
        'aria-expanded': botMenu.isOpen,
        'aria-label': t('Switch Bot'),
        onClick: () => (botMenu.isOpen ? botMenu.close() : botMenu.open()),
      },
      h(BotMark, { bot: activeBot ?? { id: 'main', name: botName }, size: 20 }),
      h('span', { className: 'bt-qa-bot-name' }, botName),
      isPrivateBot
        ? h('span', { className: 'bt-qa-private-badge', title: t('Private') },
          h(LockIcon),
          h('span', null, t('Private')))
        : null,
      h('span', { className: 'bt-qa-chevron', 'aria-hidden': true }, h(ChevronDownIcon))),
      h('div', { className: 'bt-qa-actions' },
        h('button', {
          type: 'button',
          className: 'bt-qa-btn',
          'data-active': String(pinned),
          'aria-pressed': pinned,
          title: pinned ? t('Unpin') : t('Keep open when unfocused'),
          onClick: togglePin,
        },
        h(PinMarkIcon),
        h('span', null, t('Pin'))),
        h('button', {
          type: 'button',
          className: 'bt-qa-btn',
          onClick: openInMain,
        },
        h('span', null, t('Open in DS Bot')),
        h(ArrowUpRightIcon)),
        h('button', {
          type: 'button',
          className: 'bt-qa-close',
          'aria-label': t('Close'),
          onClick: hideWindow,
        },
        h('span', { className: 'bt-qa-keycap' }, 'Esc'),
        h(CloseIcon)))),

    h(PopoverMenu, {
      menuRef: botMenu.menu,
      place: botMenu.shownPlace,
      leaving: botMenu.leaving,
      label: t('Switch Bot'),
    },
    bots.map(bot => h('button', {
      key: bot.id,
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': bot.id === activeBot?.id,
      className: 'bt-qa-menu-item',
      onClick: () => selectBot(bot),
    },
    h('span', { className: 'bt-qa-menu-item-left' },
      h(BotMark, { bot, size: 18 }),
      h('span', { className: 'bt-qa-menu-item-name' }, bot.name),
      bot.private === true
        ? h('span', { className: 'bt-qa-private-badge' }, h(LockIcon), h('span', null, t('Private')))
        : null),
    bot.id === activeBot?.id ? h(CheckIcon) : null))),

    h('section', { ref: threadRef, className: 'bt-qa-thread', 'aria-live': 'polite' },
      turns.length === 0
        ? h('div', { className: 'bt-qa-empty' },
          h(BotMark, { bot: activeBot ?? { id: 'main', name: botName }, size: 36 }),
          h('div', { className: 'bt-qa-empty-title' }, t('Ask {name} anything…', { name: botName })))
        : turns.map(turn => (turn.role === 'user'
          ? h('div', { key: turn.id, className: 'bt-qa-user-row' },
            h('div', { className: 'bt-qa-user-bubble' }, turn.text))
          : h('div', { key: turn.id, className: 'bt-qa-bot-turn' },
            turn.text
              ? h('div', { className: 'bt-qa-prose' },
                h(MarkdownText, { text: turn.text }))
              : h('div', { className: 'bt-qa-streaming-dot' }, '…'),
            !turn.streaming && turn.text
              ? h('div', { className: 'bt-qa-copy-row' },
                h('button', {
                  type: 'button',
                  className: 'bt-qa-copy-btn',
                  onClick: () => copyReply(turn.id, turn.text),
                },
                copiedId === turn.id ? h(CheckIcon) : h(CopyIcon),
                h('span', null, copiedId === turn.id ? t('Copied') : t('Copy'))))
              : null))),
      streamLost ? h('div', { className: 'bt-qa-status', role: 'status' }, t('Reconnecting…')) : null,
      streamError
        ? h('div', { className: 'bt-qa-error bt-qa-error-row', role: 'alert' },
          h('span', null, streamError),
          h('button', {
            type: 'button',
            className: 'bt-qa-retry-btn',
            onClick: reconnectStream,
          }, t('Reconnect')))
        : null,
      sendError ? h('div', { className: 'bt-qa-error', role: 'alert' }, sendError) : null),

    h('footer', { className: 'bt-qa-footer' },
      h('div', { className: 'bt-qa-composer' },
        h('textarea', {
          ref: inputRef,
          rows: 1,
          className: 'bt-qa-input',
          value: draft,
          placeholder: t('Ask {name} anything…', { name: botName }),
          'aria-label': t('Ask {name} anything…', { name: botName }),
          onChange: (event) => {
            setDraft(event.target.value)
          },
          onKeyDown: onComposerKeyDown,
        }),
        isGenerating
          ? h('button', {
            type: 'button',
            className: 'bt-qa-send bt-qa-stop',
            onClick: stopGenerating,
          },
          h(StopIcon),
          h('span', null, t('Stop')))
          : h('button', {
            type: 'button',
            className: 'bt-qa-send',
            disabled: sending || draft.trim() === '' || !activeSessionId,
            onClick: () => { void sendPrompt() },
          },
          h('span', null, t('Send')),
          h(SendIcon))),

      h('div', { className: 'bt-qa-hints' },
        hintCaps.length > 0
          ? h(Fragment, null,
            hintCaps.map((cap, index) => h(Fragment, { key: `${cap}-${index}` },
              index > 0 ? h('span', null, '+') : null,
              h('span', { className: 'bt-qa-keycap' }, cap))),
            h('span', null, t('to toggle')),
            h('span', { className: 'bt-qa-sep', 'aria-hidden': true }, '·'))
          : null,
        h('span', { className: 'bt-qa-keycap' }, 'Esc'),
        h('span', null, t('to hide')))))
}
