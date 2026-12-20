// Compact floating Quick Assistant view loaded inside the dedicated always-on-top window
// (`/?view=quick-assistant`). Shares the live DSH Host session history with the main window.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { MarkdownText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CloseIcon, CopyIcon, PinMarkIcon, StopIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { applyFrame, emptyLog, writingBlocks } from '../../../ds-bot/src/client/session-log.js'
import {
  formatBindingCaps,
  isMacPlatform,
} from '../../../ds-bot/src/client/shortcuts-model.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { openFeed, openSessionFollow } from './api.js'
import './quick-assistant.css'

const LAST_BOT_KEY = 'ds-bot:quick-assistant-bot'
const MAX_VISIBLE_TURNS = 12
const DEFAULT_QUICK_ASSISTANT_BINDING = Object.freeze({
  code: 'Space',
  mod: false,
  ctrl: false,
  alt: true,
  shift: true,
})

function ChevronDownSvg() {
  return h('svg', { className: 'bt-qa-chevron', viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', {
      fillRule: 'evenodd',
      d: 'M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z',
      clipRule: 'evenodd',
    }))
}

function ExternalLinkSvg() {
  return h('svg', { width: 12, height: 12, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', {
      fillRule: 'evenodd',
      d: 'M4.25 5.5a.75.75 0 00-.75.75v8.5c0 .414.336.75.75.75h8.5a.75.75 0 00.75-.75v-4a.75.75 0 011.5 0v4A2.25 2.25 0 0112.75 17h-8.5A2.25 2.25 0 012 14.75v-8.5A2.25 2.25 0 014.25 4h5a.75.75 0 010 1.5h-5z',
      clipRule: 'evenodd',
    }),
    h('path', {
      fillRule: 'evenodd',
      d: 'M6.194 12.753a.75.75 0 001.06.053L16.5 4.44v2.81a.75.75 0 001.5 0v-4.5a.75.75 0 00-.75-.75h-4.5a.75.75 0 000 1.5h2.553l-9.056 8.194a.75.75 0 00-.053 1.06z',
      clipRule: 'evenodd',
    }))
}

function SendPaperPlaneSvg() {
  return h('svg', { width: 13, height: 13, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', {
      d: 'M3.105 2.289a.75.75 0 00-.826.95l1.414 4.925A1.5 1.5 0 005.135 9.25h6.115a.75.75 0 010 1.5H5.135a1.5 1.5 0 00-1.442 1.086l-1.414 4.926a.75.75 0 00.826.95 28.896 28.896 0 0015.293-7.154.75.75 0 000-1.115A28.897 28.897 0 003.105 2.289z',
    }))
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (typeof part.content === 'string') parts.push(part.content)
  }
  return parts.join('\n').trim()
}

function textFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Extracts compact user + assistant message turns from a DSH SessionLog for quick viewing.
 */
export function extractQuickTurns(log) {
  const turns = []
  const events = Array.isArray(log?.events) ? log.events : []
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    const payload = ev.data ?? ev.payload ?? ev
    const type = ev.type ?? payload?.type
    if (type === 'user/message' || type === 'user-message' || (type === 'message' && payload?.role === 'user')) {
      const text = textFromContent(payload.content ?? payload.text ?? '')
      if (text) turns.push({ id: `u-${ev.seq ?? turns.length}`, role: 'user', text })
    } else if (type === 'assistant/message' || type === 'assistant-message' || (type === 'message' && payload?.role === 'assistant')) {
      const text = textFromContent(payload.content ?? payload.blocks ?? payload.text ?? '')
      if (text) turns.push({ id: `a-${ev.seq ?? turns.length}`, role: 'assistant', text })
    }
  }
  const streaming = textFromBlocks(writingBlocks(log))
  const isStreaming = Boolean(log?.writing)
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

export function QuickAssistantApp({
  bridge = globalThis.dsBotApp,
  rpc = call,
  followSession = openSessionFollow,
  followFeed = openFeed,
} = {}) {
  const mac = isMacPlatform()
  const [roster, setRoster] = useState(null)
  const [selectedBotId, setSelectedBotId] = useState(() => readSavedBotId())
  const [pinned, setPinned] = useState(false)
  const [shortcutBinding, setShortcutBinding] = useState(DEFAULT_QUICK_ASSISTANT_BINDING)
  const [sessionLog, setSessionLog] = useState(() => emptyLog())
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [copiedId, setCopiedId] = useState(null)

  const inputRef = useRef(null)
  const threadRef = useRef(null)
  const logRef = useRef(sessionLog)
  logRef.current = sessionLog
  const activeSessionRef = useRef('')
  const sendSeqRef = useRef(0)
  const copyTimerRef = useRef(null)
  const mountedRef = useRef(true)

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

  // Load initial team roster & listen for roster updates on the shared DSH feed.
  useEffect(() => {
    let alive = true
    const loadState = () => {
      Promise.resolve(rpc('state')).then((next) => {
        if (!alive || !next || typeof next !== 'object') return
        setRoster(next)
      }).catch(() => {})
    }
    loadState()
    const stopFeed = typeof followFeed === 'function'
      ? followFeed((event) => {
        if (event === 'state' || event === 'change' || event === 'hello') loadState()
      })
      : undefined
    return () => {
      alive = false
      if (typeof stopFeed === 'function') stopFeed()
    }
  }, [rpc, followFeed])

  // Sync pin state, global shortcut display hint, and auto-focus on window show.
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
        if (!alive || !s?.items?.['quick-assistant']) return
        setShortcutBinding(s.items['quick-assistant'].binding)
      }).catch(() => {})
    }
    const offShown = qa?.onShown?.((s) => {
      if (typeof s?.pinned === 'boolean') setPinned(s.pinned)
      focusInput()
    })
    const offState = qa?.onState?.((s) => {
      if (typeof s?.pinned === 'boolean') setPinned(s.pinned)
    })
    const offGlobal = gs?.onChange?.((s) => {
      if (s?.items?.['quick-assistant']) setShortcutBinding(s.items['quick-assistant'].binding)
    })
    focusInput()
    return () => {
      alive = false
      if (typeof offShown === 'function') offShown()
      if (typeof offState === 'function') offState()
      if (typeof offGlobal === 'function') offGlobal()
    }
  }, [bridge, focusInput])

  // Resolve available Bots and active Bot (defaulting to last-used or Main Bot).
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
    if (found) return found
    const main = roster?.mainBotId ? bots.find(b => b.id === roster.mainBotId) : null
    return main ?? bots[0]
  }, [bots, selectedBotId, roster?.mainBotId])

  const activeSessionId = useMemo(() => (activeBot ? currentPart(activeBot) : ''), [activeBot])
  activeSessionRef.current = activeSessionId

  // Follow the active Bot's live DSH Session stream so replies stream in real time
  // and persist in the shared conversation history.
  useEffect(() => {
    sendSeqRef.current += 1
    setSending(false)
    setSessionLog(emptyLog())
    setSendError('')
    if (!activeSessionId || typeof followSession !== 'function') return undefined
    const handle = followSession({
      sessionId: activeSessionId,
      max: 40,
      after: () => logRef.current.cursor,
    }, (event, data) => {
      if (event === 'frame') {
        const { log: nextLog, reopen } = applyFrame(logRef.current, data)
        logRef.current = nextLog
        setSessionLog(nextLog)
        if (reopen) handle.reopen()
      }
    })
    return () => { handle.close() }
  }, [activeSessionId, followSession])

  const turns = useMemo(() => extractQuickTurns(sessionLog), [sessionLog])
  const isGenerating = Boolean(sessionLog?.writing)

  useEffect(() => {
    const el = threadRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [turns.length, turns[turns.length - 1]?.text])

  // Escape dismisses the floating window (unless already handled or the Bot selector menu is open).
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.key !== 'Escape' || isImeComposing(event)) return
      if (botMenu.open) {
        botMenu.close()
        return
      }
      event.preventDefault()
      bridge?.quickAssistant?.hide?.()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [bridge, botMenu])

  const selectBot = (botId) => {
    setSelectedBotId(botId)
    saveBotId(botId)
    botMenu.close()
    focusInput()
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
    setSending(true)
    setSendError('')
    setDraft('')
    try {
      const requestId = `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const ok = await rpc('send', { sessionId: targetSessionId, text, requestId, fresh: true })
      if (ok !== true) throw new Error(t('Request failed'))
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

  return h('main', { className: 'bt-qa-shell', 'data-quick-assistant': '' },
    h('header', { className: 'bt-qa-header' },
      h('button', {
        ref: botMenu.button,
        type: 'button',
        className: 'bt-qa-bot-pill',
        'aria-haspopup': 'menu',
        'aria-expanded': botMenu.open,
        'aria-label': t('Switch Bot'),
        onClick: () => botMenu.toggle(),
      },
      h(BotMark, { bot: activeBot ?? { id: 'main', name: botName }, size: 20 }),
      h('span', { className: 'bt-qa-bot-name' }, botName),
      h(ChevronDownSvg)),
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
        h(ExternalLinkSvg)),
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
      place: botMenu.place,
      leaving: botMenu.leaving,
      label: t('Switch Bot'),
    },
    bots.map(bot => h('button', {
      key: bot.id,
      type: 'button',
      role: 'menuitemradio',
      'aria-checked': bot.id === activeBot?.id,
      className: 'bt-qa-menu-item',
      onClick: () => selectBot(bot.id),
    },
    h('span', { className: 'bt-qa-menu-item-left' },
      h(BotMark, { bot, size: 18 }),
      h('span', { className: 'bt-qa-menu-item-name' }, bot.name)),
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
          onChange: event => setDraft(event.target.value),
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
          h(SendPaperPlaneSvg))),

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
