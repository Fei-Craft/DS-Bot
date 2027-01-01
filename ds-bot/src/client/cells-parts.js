// Shared transcript message/event/activity primitives used by both `cells.js`
// and lazy-loaded `tool-cell.js` (extracted so the frontend module graph stays acyclic).
import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MarkdownText, writeClipboard } from './dsh-primitives.js'
import { inkText } from '../shared/inks.js'
import { stripLiveVoiceHeader } from '../shared/live-voice-header.js'
import { linkMentions, normalizeFileLinks, mentionTarget, stripToolCallTags, elapsedLabel, clockLabel } from './text.js'
import { messageAnchor, sessionEventMessageId } from './message-jump.js'
import { SmileIcon, ReplyIcon, DotsIcon, CheckIcon, DownloadIcon, CopyIcon, EyeIcon, HideIcon, StopIcon, VolumeIcon } from './icons.js'
import { speechController } from './speech.js'
import { detectSecrets, projectSecretsToSlice } from '../shared/secret-mask.js'
import { ChangesCard } from './changes-card.js'
import { colorOf, toolState, BotMark, RoomAvatar } from './mark.js'
import { syncHostAncestors } from './chat-room.js'
import { mdLabels, t } from './i18n.js'
import { presentedFiles } from '../shared/presented-files.js'
import { metaToolTextName } from '../shared/meta-tools.js'
import { FOLD_AT, useFold } from './fold.js'
import { ReplyGuide } from './reading.js'
import { noHover, useViewport, viewBottom } from './motion.js'
import { HoverTip, createHoverGroup } from './ui/hover.js'
import { PresentedFiles, SendState, ViaTag } from './user-message.js'
import { firstPendingLegacyKey, readReactionsFor } from './reaction-key.js'
import { layoutOf } from './themes.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { messagePopupRoot } from './popup-ownership.js'
import { memo } from './memo.js'

const useNullUi = () => null
const EMPTY_PICKED = []

export const sameStringList = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => item === b[i]))
const sameLegacyEntry = (a, b) => {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (a.key !== b.key || a.offset !== b.offset || a.count !== b.count) return false
  if (a.targets === b.targets) return true
  if (!Array.isArray(a.targets) || !Array.isArray(b.targets) || a.targets.length !== b.targets.length) return false
  return a.targets.every((target, i) => (
    target.key === b.targets[i].key
    && target.offset === b.targets[i].offset
    && target.count === b.targets[i].count
  ))
}
const sameLegacyList = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameLegacyEntry(item, b[i])))
export const countBubbleTexts = texts => texts.map(stripToolCallTags).filter(text => text.trim() !== '').length

// Compare only the bot identity fields `linkMentions` reads so an unrelated bot's status,
// tail, task, or unread update never invalidates every Bubble in an open transcript.
export const sameMentionBots = (a, b) => {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (!x || !y || x.id !== y.id || x.name !== y.name || x.sessionId !== y.sessionId || x.createdAt !== y.createdAt || x.mentionNames !== y.mentionNames) return false
  }
  return true
}

const sameBubbles = (a, b) => sameStringList(a.texts, b.texts)
  && a.selfId === b.selfId
  && a.actions === b.actions
  && a.streaming === b.streaming
  && a.lang === b.lang
  && a.sessionId === b.sessionId
  && a.anchorSessionId === b.anchorSessionId
  && a.anchor === b.anchor
  && a.turn === b.turn
  && a.messageId === b.messageId
  && a.msgKey === b.msgKey
  && sameLegacyList(a.legacyMsgKeys, b.legacyMsgKeys)
  && a.useUi === b.useUi
  && a.lead === b.lead
  && a.mentions === b.mentions
  && a.fold === b.fold
  && a.whole === b.whole
  && a.time === b.time
  && a.tooltipTime === b.tooltipTime
  && a.mentionTime === b.mentionTime
  && sameStringList(a.mentionTimesByText, b.mentionTimesByText)
  && a.mentionRefsByText === b.mentionRefsByText
  && a.textInteractionSource === b.textInteractionSource
  && sameMentionBots(a.roster?.bots, b.roster?.bots)
  && a.roster?.byId?.[a.selfId]?.name === b.roster?.byId?.[b.selfId]?.name
  && a.roster?.prefs?.deepseekServices === b.roster?.prefs?.deepseekServices
  && a.roster?.prefs?.voice === b.roster?.prefs?.voice

// `lead` (a sender avatar in group chats) sits beside the last bubble, in the same
// row, so it lines up with the bubble whether or not reactions hang below it.
// `fold`: past what a bubble folds (fold.js); `whole`: the last text is only the start
// of its message (see useFold). `time` is the reply's exact time: its tooltip rides the
// visible bubble and the empty strip under the stack keeps the hover corridor; a caller
// whose own head already carries the time (the flat speaker line, the group name row) leaves it unset.
export const Bubbles = memo(function Bubbles({ texts, roster, selfId, actions, streaming, sessionId, anchorSessionId, anchor = true, turn, messageId, msgKey, legacyMsgKeys, useUi, lead, mentions, lang, fold = FOLD_AT, whole, time, tooltipTime = time, mentionTime = time, mentionTimesByText, mentionRefsByText, textInteractionSource }) {
  const onClick = (event) => {
    const target = mentionTarget(event)
    if (target === null) return
    event.preventDefault()
    event.stopPropagation()
    actions.openSession(target)
  }
  const cleaned = (Array.isArray(texts) ? texts : []).map((text, sourceIndex) => ({ text: stripToolCallTags(text), sourceIndex })).filter(({ text }) => text.trim() !== '')
  const useReadUi = useUi ?? useNullUi
  // Select direct store references / primitives so `useSyncExternalStore` never sees a freshly allocated snapshot.
  const ownReactions = useReadUi(state => (msgKey ? state?.reactions?.[msgKey] ?? null : null))
  const firstLegacyKey = useReadUi(state => (msgKey ? firstPendingLegacyKey(state?.reactions, msgKey, legacyMsgKeys) : null))
  const allReactions = useReadUi(state => (firstLegacyKey ? state?.reactions ?? null : null))
  const reactions = useMemo(
    () => (firstLegacyKey ? readReactionsFor(allReactions, msgKey, legacyMsgKeys) : ownReactions),
    [firstLegacyKey, allReactions, ownReactions, msgKey, legacyMsgKeys],
  )
  useEffect(() => {
    if (firstLegacyKey && msgKey) actions?.migrateReactions?.(msgKey, legacyMsgKeys)
  }, [firstLegacyKey, msgKey, legacyMsgKeys, actions])
  return h('div', { className: 'bt-astack', 'data-lead': lead ? '' : undefined, ...(anchor ? messageAnchor(anchorSessionId ?? sessionId, turn, 'response', messageId) : undefined), onClickCapture: onClick },
    cleaned.map(({ text, sourceIndex }, index) => {
      const first = index === 0
      const last = index === cleaned.length - 1
      const textTime = mentionTimesByText === undefined ? mentionTime : mentionTimesByText[sourceIndex]
      const perTextTime = mentionTimesByText?.[sourceIndex]
      const bubbleTime = perTextTime !== undefined && Number.isFinite(perTextTime) ? perTextTime : tooltipTime
      return h(Bubble, {
        key: index, text, index, first, last, roster, selfId, actions, sessionId, imageSessionId: anchorSessionId ?? sessionId, msgKey, legacyMsgKeys, mentions, fold, textInteractionSource, lang,
        time: Number.isFinite(bubbleTime) ? bubbleTime : undefined,
        mentionTime: textTime,
        mentionRefs: mentionRefsByText?.[sourceIndex] ?? undefined,
        picked: msgKey ? reactions?.[index] ?? EMPTY_PICKED : EMPTY_PICKED,
        live: streaming && last,
        lead: lead && last ? lead : null,
        whole: last ? whole : undefined,
      })
    }),
    Number.isFinite(time) ? h('div', { className: 'bt-utime', title: clockLabel(time) }) : null)
}, sameBubbles, 'Bubbles')

// A folded message's last code block shows only its start; DS Bot draws its own
// copy control for it, bound to the whole block. DSH's and the app's copy
// buttons live in the block's banner and their markup differs, so none of
// theirs is intercepted or cloned.
function FoldCodeCopy({ code, actions }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      if (typeof code === 'function' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        // Safari needs the clipboard write inside the click, before the attachment loads.
        const text = Promise.resolve().then(code).then(value => new Blob([value], { type: 'text/plain' }))
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })])
      } else {
        const text = typeof code === 'function' ? await code() : code
        if (!await writeClipboard(text)) throw new Error('Could not copy the code block')
      }
      setCopied(true); setTimeout(() => setCopied(false), 1000)
    } catch (error) { actions?.reportError?.(error, 'copy') }
  }
  return h('button', { type: 'button', className: 'bt-tool bt-fold-copy', 'aria-label': copied ? t('Copied') : t('Copy'), title: copied ? t('Copied') : t('Copy'), onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon))
}

// A folded message's last code block shows only its start. The start is not
// given to the host's Markdown — its block would carry a copy bound to the
// part shown — so DS Bot draws the part itself, with a copy bound to the
// whole block. `body` renders the markdown before the block.
const foldArea = (body, code, codeHead, actions, uiPlaceholder) => {
  if (code !== undefined) {
    return h('div', { className: 'bt-fold-code' },
      body,
      h('pre', { className: 'bt-fold-pre' }, h('code', null, codeHead)),
      h(FoldCodeCopy, { code, actions }))
  }
  if (uiPlaceholder !== undefined && body === null) {
    return h('div', { className: 'bt-fold-note' }, uiPlaceholder.title || t('Interactive view'))
  }
  return body
}

const sameBubble = (a, b) => a.text === b.text
  && a.index === b.index
  && a.first === b.first
  && a.last === b.last
  && a.selfId === b.selfId
  && a.lang === b.lang
  && a.actions === b.actions
  && a.sessionId === b.sessionId
  && a.imageSessionId === b.imageSessionId
  && a.msgKey === b.msgKey
  && sameLegacyList(a.legacyMsgKeys, b.legacyMsgKeys)
  && a.mentions === b.mentions
  && a.time === b.time
  && a.mentionTime === b.mentionTime
  && a.mentionRefs === b.mentionRefs
  && a.fold === b.fold
  && sameStringList(a.picked, b.picked)
  && a.live === b.live
  && a.lead === b.lead
  && a.whole === b.whole
  && a.textInteractionSource === b.textInteractionSource
  && sameMentionBots(a.roster?.bots, b.roster?.bots)
  && a.roster?.byId?.[a.selfId]?.name === b.roster?.byId?.[b.selfId]?.name
  && a.roster?.prefs?.deepseekServices === b.roster?.prefs?.deepseekServices
  && a.roster?.prefs?.voice === b.roster?.prefs?.voice

// `lang` is compared in `sameBubble` to invalidate memoization on language switches;
// `mdLabels()` is already content-addressed per language so Bubble reads it directly.
const Bubble = memo(function Bubble({ text, index, first = true, last = true, roster, selfId, actions, sessionId, imageSessionId, msgKey, legacyMsgKeys, mentions, fold, picked, live, lead, whole, time, mentionTime, mentionRefs, textInteractionSource }) {
  const { shown, folded, fade = true, uiPlaceholder, control, code, codeHead, shownMentionRefs } = useFold(text, { limit: fold, whole, live, mentionRefs })
  const key = msgKey ? `${msgKey}:${index}` : undefined
  // `mdLabels()` is already content-addressed per language; reading it directly avoids
  // freezing labels at mount time for callers that do not pass `lang`, while `sameBubble`
  // still invalidates memoization when `lang` changes.
  const labels = mdLabels()
  const linked = useMemo(() => normalizeFileLinks(linkMentions(shown, roster.bots, selfId, mentionTime, shownMentionRefs)), [shown, roster.bots, selfId, mentionTime, shownMentionRefs])
  const openFile = useMemo(() => (typeof actions?.openFile === 'function'
    ? target => actions.openFile(typeof target === 'string'
      ? { path: target, sessionId, ...(selfId ? { botId: selfId } : {}) }
      : { ...target, sessionId: target?.sessionId ?? sessionId, ...(selfId && !target?.botId ? { botId: selfId } : {}) })
    : undefined), [actions, sessionId, selfId])
  const openPreviewUrl = useMemo(() => (typeof actions?.browserOpenUrl === 'function' && selfId
    ? url => actions.browserOpenUrl(selfId, url)
    : undefined), [actions, selfId])
  const revealFolder = useMemo(() => (typeof actions?.revealFolder === 'function'
    ? target => actions.revealFolder(typeof target === 'string'
      ? { path: target, sessionId }
      : { ...target, sessionId: target?.sessionId ?? sessionId })
    : undefined), [actions, sessionId])
  const mediaSessionId = imageSessionId ?? sessionId
  const body = useMemo(
    () => (linked === '' ? null : h(MarkdownText, {
      text: linked,
      streaming: live,
      labels,
      variant: 'compact',
      fileMentions: mentions,
      ...(mediaSessionId ? { sessionId: mediaSessionId } : {}),
      ...(selfId ? { botId: selfId } : {}),
      ...(openFile ? { onOpenFile: openFile } : {}),
      ...(revealFolder ? { onRevealFolder: revealFolder } : {}),
      ...(openPreviewUrl ? { onOpenPreview: openPreviewUrl } : {}),
    })),
    [linked, live, labels, mentions, mediaSessionId, selfId, openFile, revealFolder, openPreviewUrl],
  )
  const row = useRef(null)
  // Touch has no hover: a tap on the bubble opens its tools, a tap elsewhere
  // closes them. Interactive targets keep their own meaning.
  const [toolsOpen, setToolsOpen] = useState(false)
  useDismiss(toolsOpen, () => setToolsOpen(false), [row])
  const tapTools = (event) => {
    if (!noHover() || event.target instanceof Element && event.target.closest('a,button,input,textarea,select,pre,code,[role=button],[role=link]')) return
    setToolsOpen(value => !value)
  }
  const bubble = useRef(null)
  const area = foldArea(body, code, codeHead, actions, uiPlaceholder)
  return h('div', {
    ref: row,
    className: 'bt-msg',
    'data-first': first ? '' : undefined,
    'data-last': last ? '' : undefined,
    'data-join-top': first ? undefined : '',
    'data-join-bottom': last ? undefined : '',
    onClick: tapTools,
  },
    h('div', { className: 'bt-msg-line' },
      lead,
      h('div', { ref: bubble, className: 'bt-bubble', title: Number.isFinite(time) ? clockLabel(time) : undefined, 'data-folded': folded || undefined, 'data-text-interaction-source': textInteractionSource ? '' : undefined },
        control && fade ? h('div', { className: 'bt-fold-body' }, area) : area,
        control),
      h(ReplyGuide, { box: bubble, active: !live && !folded }),
      live ? null : h(MessageTools, { text: folded ? text : shown, fullText: text, msgKey: key ?? `${sessionId ?? ''}:${index}`, name: roster.byId[selfId]?.name ?? t('Bot'), sessionId, roster, react: key ? emoji => actions.toggleReaction(msgKey, index, emoji, legacyMsgKeys) : undefined, actions, open: toolsOpen })),
    picked.length ? h('div', { className: 'bt-reacts' }, picked.map(emoji => h('button', {
      key: emoji, type: 'button', className: 'bt-react', 'aria-label': t('Remove reaction {emoji}', { emoji }), onClick: () => actions.toggleReaction(msgKey, index, emoji, legacyMsgKeys),
    }, emoji))) : null)
}, sameBubble, 'Bubble')

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏']
// Shared warm-up group across message hover toolbars so moving between adjacent action
// icons shows tooltips with 0ms delay once warmed up.
const MSG_TOOLS_HOVER_GROUP = createHoverGroup()
// Half the reaction strip: six 32px buttons at 2px gaps plus its own padding and
// the 8px margin it keeps from the screen edge.
const STRIP_HALF = (REACTIONS.length * 34 + 10) / 2 + 8

// Closes a popover on a press outside the given elements or on Escape.
function useDismiss(open, close, refs) {
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (refs.some(ref => ref.current?.contains(event.target))) return
      close()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('touchstart', onDown)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('touchstart', onDown) }
  }, [open])
  useEscape(() => close(true), open, { priority: ESCAPE_PRIORITY.MENU })
}

// Single-message read-aloud toggle shared by Bot bubbles (MessageTools) and
// Classic assistant rows. Uses the app-wide speechController so only one message
// (or Live session) speaks at a time.
const hasSpeakableText = text => typeof text === 'string' && text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>|~[\]()]/g, ' ').trim() !== ''

export function ReadAloudButton({ readKey, text, roster, actions, className = 'bt-tool', hoverGroup = MSG_TOOLS_HOVER_GROUP, disabled = false }) {
  const [playback, setPlayback] = useState(() => speechController.getSnapshot())
  useEffect(() => {
    setPlayback(speechController.getSnapshot())
    return speechController.subscribe(() => setPlayback(speechController.getSnapshot()))
  }, [])
  const speakable = useMemo(() => hasSpeakableText(text), [text])
  if (!speakable) return null
  const active = playback.activeKey === readKey && playback.status !== 'idle'
  const label = active ? t('Stop reading') : t('Read aloud')
  const toggle = () => {
    speechController.toggleMessage({
      key: readKey,
      text,
      prefs: roster?.prefs,
      synthesizeSpeech: actions?.synthesizeSpeech,
      synthesizeVoice: actions?.synthesizeVoice,
      onError: message => actions?.notice?.(t(message), { tone: 'warn' }),
    })
  }
  const btn = h('button', {
    type: 'button',
    className,
    'data-reading': active ? '' : undefined,
    'aria-label': label,
    'aria-pressed': active,
    onClick: toggle,
  }, active ? h(StopIcon) : h(VolumeIcon))
  return hoverGroup ? h(HoverTip, { label, group: hoverGroup, disabled }, btn) : btn
}

// The hover toolbar beside a reply bubble: Read aloud, Add reaction, Reply, More. `open` is
// the touch fallback: a tap on the bubble toggles it (see Bubble).
function MessageTools({ text, fullText = text, msgKey, name, sessionId, roster, react, actions, open: tapped }) {
  // The anchor element is kept, not its rect: the visible viewport can move
  // (on-screen keyboard) while the popover is open.
  const [panel, setPanel] = useState(null)
  const [copied, setCopied] = useState(false)
  const tools = useRef(null)
  const pop = useRef(null)
  const popupRoot = panel === null ? null : messagePopupRoot(panel.node)
  const scoped = panel !== null && popupRoot !== panel.node.ownerDocument.body
  const tick = useViewport(panel !== null)
  const close = (restoreFocus = false) => {
    if (restoreFocus && scoped) panel.node.focus({ preventScroll: true })
    setPanel(null)
  }
  useDismiss(panel !== null, close, [tools, pop])
  const open = (kind, event) => { if (panel?.kind === kind) { close(true); return } setPanel({ kind, node: event.currentTarget }) }
  useLayoutEffect(() => {
    if (scoped) pop.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
  }, [scoped, panel])
  const onMenuKeyDown = scoped ? (event) => {
    // DSH's parent modal leaves Tab handling to the active menu.
    if (!['Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Tab') { close(true); return }
    const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]')]
    const index = items.indexOf(event.target)
    const delta = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + delta + items.length) % items.length
    items[next]?.focus()
  } : undefined
  const place = useMemo(() => {
    if (!panel) return null
    const rect = panel.node.getBoundingClientRect()
    const below = rect.bottom + 220 < viewBottom()
    return panel.kind === 'react'
      // The strip hangs off its center anchor: clamp the center so the strip
      // itself stays inside the viewport.
      ? { left: Math.min(Math.max(rect.left + rect.width / 2, STRIP_HALF), window.innerWidth - STRIP_HALF), top: rect.top - 6, '--bt-origin': 'bottom center' }
      : { left: Math.min(rect.left, window.innerWidth - 208), ...(below ? { top: rect.bottom + 4 } : { bottom: viewBottom() - rect.top + 4, '--bt-origin': 'bottom left' }) }
  }, [panel, tick])
  const copy = async () => {
    try {
      if (!await writeClipboard(text)) throw new Error(t('Could not copy the message'))
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    } catch (error) {
      actions?.reportError?.(error, 'copy')
    }
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }))
    const link = Object.assign(document.createElement('a'), { href: url, download: `${name}-message.md` })
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const item = (label, Icon, run) => h('button', { key: label, type: 'button', role: 'menuitem', onClick: () => { close(true); run() } }, h(Icon), label)
  return h('div', { ref: tools, className: 'bt-tools', 'data-open': panel !== null || tapped || undefined },
    h(ReadAloudButton, { readKey: msgKey ?? `msg:${sessionId ?? ''}:${name}:${text.slice(0, 24)}`, text: fullText, roster, actions, disabled: panel !== null }),
    react ? h(HoverTip, { label: t('Add reaction'), group: MSG_TOOLS_HOVER_GROUP, disabled: panel !== null },
      h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('Add reaction'), 'aria-expanded': panel?.kind === 'react', onClick: event => open('react', event) }, h(SmileIcon))) : null,
    sessionId ? h(HoverTip, { label: t('Reply'), group: MSG_TOOLS_HOVER_GROUP, disabled: panel !== null },
      h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('Reply'), onClick: () => actions.quote(sessionId, text) }, h(ReplyIcon))) : null,
    h(HoverTip, { label: copied ? t('Copied') : t('More'), group: MSG_TOOLS_HOVER_GROUP, disabled: panel !== null },
      h('button', { type: 'button', className: 'bt-tool', 'aria-label': t('More message actions'), 'aria-haspopup': 'menu', 'aria-expanded': panel?.kind === 'more', onClick: event => open('more', event) }, copied ? h(CheckIcon) : h(DotsIcon))),
    panel?.kind === 'react' ? createPortal(h('div', { ref: pop, className: 'bt-react-strip', role: 'menu', 'aria-label': t('Reactions'), style: place, onKeyDown: onMenuKeyDown },
      REACTIONS.map(emoji => h('button', { key: emoji, type: 'button', role: 'menuitem', 'aria-label': emoji, onClick: () => { close(true); react(emoji) } }, emoji))), popupRoot) : null,
    panel?.kind === 'more' ? createPortal(h('div', { ref: pop, className: 'bt-menu', role: 'menu', 'aria-label': t('Message actions'), style: place, onKeyDown: onMenuKeyDown },
      item(t('Copy'), CopyIcon, copy), item(t('Download'), DownloadIcon, download)), popupRoot) : null)
}

export const eventText = text => h('div', { className: 'bt-event' }, text)

export function EventLine({ prefix, bots, joiner = t('and'), onOpen, whole = false }) {
  if (whole && bots.length === 1) {
    return h('div', { className: 'bt-event' },
      h('button', { type: 'button', className: 'bt-event-whole', title: bots[0].name, onClick: () => onOpen?.(bots[0]) },
        h('span', null, prefix), h(BotMark, { bot: bots[0], size: 16 }), h('span', { className: 'bt-event-name' }, bots[0].name)))
  }
  const parts = []
  parts.push(h('span', { key: 'p' }, prefix))
  bots.forEach((bot, index) => {
    if (index > 0) parts.push(h('span', { key: `j${index}` }, joiner))
    parts.push(h('button', { key: bot.id ?? index, type: 'button', onClick: () => onOpen?.(bot) },
      h(BotMark, { bot, size: 16 }), bot.name))
  })
  return eventText(parts)
}

const CHAIN_BREAK_SEL = '.bt-group-msg, .bt-umsg, .bt-urow, [data-bt-flow-kind=user], [data-bt-flow-kind=command-input], .bt-q-inline, .bt-event, .bt-time-sep, .bt-new-sep, .bt-part-line, .bt-btw-card, .bt-learn-card'
export function syncGroupChains(flow) {
  const items = [...flow.querySelectorAll(CHAIN_BREAK_SEL)]
  for (let i = 0; i < items.length; i += 1) {
    const curr = items[i]
    if (!curr.classList.contains('bt-group-msg')) continue
    const prev = items[i - 1]
    const next = items[i + 1]
    const botId = curr.dataset.botId
    const chainPrev = Boolean(botId && prev?.classList.contains('bt-group-msg') && prev.dataset.botId === botId)
    const chainNext = Boolean(botId && next?.classList.contains('bt-group-msg') && next.dataset.botId === botId)
    if (chainPrev) curr.dataset.chainPrev = ''; else delete curr.dataset.chainPrev
    if (chainNext) curr.dataset.chainNext = ''; else delete curr.dataset.chainNext
    // Only stamp host ancestors when the turn wrapper is missing `data-bt-group-key`
    // (avoid O(M^2) full-scroller queries across every existing message on each append).
    let turn = curr.closest('[data-bt-group-key]')
    if (!turn) {
      syncHostAncestors(curr)
      turn = curr.closest('[data-bt-group-key]')
    }
    if (turn) {
      if (chainPrev) turn.dataset.btChainPrev = ''; else delete turn.dataset.btChainPrev
      if (chainNext) turn.dataset.btChainNext = ''; else delete turn.dataset.btChainNext
    }
  }
}

const pendingFlows = new WeakSet()
function scheduleGroupChains(flow) {
  if (!flow || pendingFlows.has(flow)) return
  pendingFlows.add(flow)
  queueMicrotask(() => {
    pendingFlows.delete(flow)
    if (flow.isConnected !== false) syncGroupChains(flow)
  })
}

// One Bot message inside a group chat: avatar, name (with its group role), when it ran
// and how long it took, bubble. The flat layout moves the avatar from beside the last
// bubble to the head of the name row, so the text below runs the whole width.
// The host's checks on a final reply, as lines under it. A marker only tells the
// reader; it never asks the Bot to do anything again.
export function claimLines(claims) {
  if (claims === undefined || claims === null) return []
  const lines = []
  if (claims.inProgress === true) {
    lines.push({
      kind: 'inProgress',
      text: t('No background work detected'),
      detail: t('DS Bot has no recorded tool call or active background task for this reply.'),
    })
  }
  for (const path of claims.missingFiles ?? []) lines.push({ kind: 'file', text: t('File not found: {path}', { path }) })
  return lines
}

export function GroupMessage({ bot, text, texts = [text], files = [], openFile, room, sessionId, roster, actions, msgKey, legacyMsgKeys, useUi, whole, time, duration, claims, changes, locale, anchorSessionId, turn, messageId, messageIds, mentionRefs, mentionRefsByText, mentionTimesByText }) {
  const safeBot = bot && typeof bot === 'object' ? bot : { id: '', name: t('a Bot'), color: 'gray' }
  const ref = useRef(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el?.closest) return undefined
    syncHostAncestors(el)
    const flow = el.closest('[data-bt-flow]')
    if (!flow) return undefined
    scheduleGroupChains(flow)
    return () => scheduleGroupChains(flow)
  }, [safeBot.id])
  const lead = useMemo(
    () => h('button', { type: 'button', className: 'bt-lead', 'aria-label': t("Open {name}'s chat", { name: safeBot.name }), onClick: () => safeBot.id && actions.openSession(safeBot.id) },
      h(BotMark, { bot: safeBot, size: 22 })),
    [safeBot.id, safeBot.name, safeBot.color, safeBot.avatar?.shape, safeBot.avatar?.color, safeBot.avatar?.image, actions, locale],
  )
  const flat = layoutOf(roster?.prefs) === 'flat'
  const took = Number.isFinite(duration) && duration >= 1000 ? elapsedLabel(duration) : undefined
  // The Reply tool quotes into the composer of the chat on screen: a group that has split
  // its public chat keeps going in a new Session, while its room id stays the same.
  const quoteSession = sessionId ?? room?.sessionId ?? room?.id
  const visibleTexts = (Array.isArray(texts) ? texts : []).filter(entry => typeof entry === 'string' && entry !== '')
  const safeFiles = Array.isArray(files) ? files.filter(file => file !== null && typeof file === 'object') : []
  const fileList = presentedFiles(safeFiles).filter(file => file !== null && typeof file === 'object')
  const filesOnly = visibleTexts.length === 0 && fileList.length > 0
  const fileCards = fileList.length > 0 ? h(PresentedFiles, { files: fileList, openFile, actions }) : null
  return h('div', { ref, className: 'bt-group-msg', 'data-bot-id': safeBot.id, ...messageAnchor(anchorSessionId, turn, 'response', messageId, messageIds) },
    h('span', { className: 'bt-group-name', title: Number.isFinite(time) ? clockLabel(time) : undefined, style: flat ? undefined : { color: inkText(colorOf(safeBot)) } }, flat ? lead : null, safeBot.name,
      room?.admin === safeBot.id ? h('span', { className: 'bt-group-role' }, t('Admin')) : null,
      took ? h('span', { className: 'bt-group-took', title: t('Ran for {duration}', { duration: took }) }, took) : null),
    filesOnly
      ? (flat ? fileCards : h('div', { className: 'bt-pfiles-row' }, lead, fileCards))
      : h(Fragment, null,
        h(Bubbles, { texts: visibleTexts, roster, selfId: safeBot.id, actions, sessionId: quoteSession, anchorSessionId, anchor: anchorSessionId === undefined, msgKey, legacyMsgKeys, useUi, lead: flat ? null : lead, whole, tooltipTime: Number.isFinite(time) ? time : undefined, mentionTime: time, mentionTimesByText, mentionRefsByText: mentionRefsByText ?? (mentionRefs === undefined ? undefined : [mentionRefs]), textInteractionSource: true }),
        fileCards),
    changes === undefined ? null : h(ChangesCard, { changes, actions }),
    claimLines(claims).map(line => h('div', { key: line.kind + line.text, className: `bt-claim bt-claim-${line.kind}`, role: 'status', title: line.detail ?? undefined }, line.text)))
}

// A centered event line that names a group chat and opens it.
export function GroupEvent({ prefix, room, name, roster, actions }) {
  return h('div', { className: 'bt-event' },
    h('span', null, prefix),
    room ? h('button', { type: 'button', onClick: () => actions.openSession(room.id) }, h(RoomAvatar, { room, roster, size: 16 }), room.name)
      : name ? h('span', null, name) : null)
}

function MaskedUserInline({ text, spans, revealed: controlledRevealed = null, onToggle = null }) {
  const [localRevealed, setLocalRevealed] = useState(() => new Set())
  useEffect(() => {
    setLocalRevealed(prev => (prev.size === 0 ? prev : new Set()))
  }, [text])
  const revealed = controlledRevealed instanceof Set ? controlledRevealed : localRevealed
  const toggle = (key) => {
    if (typeof onToggle === 'function') { onToggle(key); return }
    setLocalRevealed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const nodes = []
  let cursor = 0
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]
    if (span.start > cursor) nodes.push(h(Fragment, { key: `t:${i}` }, text.slice(cursor, span.start)))
    const isOpen = revealed.has(span.key)
    const label = isOpen ? t('Hide secret') : t('Reveal secret')
    nodes.push(h('span', {
      key: `s:${span.key}:${i}`,
      className: `dsb-secret${isOpen ? ' is-revealed' : ''}`,
      'data-secret-masked': isOpen ? undefined : '',
    },
    h('span', { className: 'dsb-secret-val' }, isOpen ? span.raw : span.masked),
    h('button', {
      type: 'button',
      className: 'dsb-secret-toggle',
      'aria-pressed': isOpen,
      'aria-label': label,
      title: label,
      onClick: (event) => { event.stopPropagation(); toggle(span.key) },
    }, isOpen ? h(HideIcon) : h(EyeIcon))))
    cursor = span.end
  }
  if (cursor < text.length) nodes.push(h(Fragment, { key: 't:end' }, text.slice(cursor)))
  return h('div', { className: 'bt-umasked', style: { whiteSpace: 'pre-wrap' } }, nodes)
}

export function EarlierUser({ row, sessionId, roster, actions, renderUserAttachments, renderUserText }) {
  const rawText = row.text ?? ''
  const fullText = stripLiveVoiceHeader(rawText)
  const rowMentionRefs = fullText === rawText ? row.mentionRefs : undefined
  const customRender = typeof renderUserText === 'function'
    ? renderUserText
    : (typeof actions?.renderUserText === 'function' ? actions.renderUserText : null)
  const fullSecrets = useMemo(() => detectSecrets(fullText), [fullText])
  // Disable markdown code-fence folding whenever credentials are present or the own-window
  // user renderer handles the bubble, so folded fenced code can never bypass masking.
  const { shown, folded, fade = true, uiPlaceholder, control, code, codeHead, shownMentionRefs } = useFold(fullText, {
    markdown: customRender === null && fullSecrets.length === 0,
    mentionRefs: rowMentionRefs,
    // Desktop's UserMessageText only recognizes column-0 blockquotes (`^>`).
    compactQuotes: customRender !== null ? 'column0' : false,
  })
  const [revealedSecrets, setRevealedSecrets] = useState(() => new Set())
  useEffect(() => {
    setRevealedSecrets(prev => (prev.size === 0 ? prev : new Set()))
  }, [fullText])
  const toggleSecret = (key) => {
    setRevealedSecrets((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const secretSpans = useMemo(
    () => (fullSecrets.length > 0 ? projectSecretsToSlice(fullText, shown, fullSecrets) : []),
    [fullText, shown, fullSecrets],
  )
  const body = fullText && shown !== ''
    ? (customRender !== null
      ? h('div', { className: 'bt-umasked', style: { whiteSpace: 'pre-wrap' } },
        customRender({
          text: shown,
          fullText,
          time: row.time,
          mentionRefs: shownMentionRefs,
          sessionId,
          roster,
          actions,
          revealedSecrets,
          onToggleSecret: toggleSecret,
        }))
      : secretSpans.length > 0
        ? h(MaskedUserInline, { text: shown, spans: secretSpans, revealed: revealedSecrets, onToggle: toggleSecret })
        : h('div', { onClick: event => {
          const target = mentionTarget(event)
          if (target === null) return
          event.preventDefault()
          actions.openSession(target)
        } }, h(MarkdownText, { text: linkMentions(shown, roster.bots, undefined, row.time, shownMentionRefs), labels: mdLabels(), variant: 'compact' })))
    : null
  const area = foldArea(body, code, codeHead, actions, uiPlaceholder)
  const hasRich = typeof renderUserAttachments === 'function' && ((row.imageRefs?.length ?? 0) > 0 || (row.fileRefs?.length ?? 0) > 0)
  const attachments = hasRich ? renderUserAttachments(row) : null
  const fileNames = !hasRich && Array.isArray(row.fileRefs) && row.fileRefs.length > 0
    ? row.fileRefs.map(file => file.name).filter(Boolean).join(', ')
    : ''
  const showBubble = Boolean(body || code !== undefined || uiPlaceholder !== undefined || (!hasRich && (row.images || fileNames)))
  const bubble = showBubble ? h('div', { className: 'bt-ububble', 'data-folded': folded || undefined, 'data-text-interaction-source': body || code !== undefined ? '' : undefined },
    control && fade ? h('div', { className: 'bt-fold-body' }, area) : area,
    control,
    !hasRich && row.images ? h('span', { className: 'bt-uimages', 'data-text-interaction-exclude': '' }, row.images === 1 ? t('1 image') : t('{count} images', { count: row.images })) : null,
    fileNames ? h('span', { className: 'bt-uimages', 'data-text-interaction-exclude': '' }, fileNames) : null) : null
  return h('div', { className: 'bt-urow', 'data-sending': row.sending, title: Number.isFinite(row.time) ? clockLabel(row.time) : undefined, ...messageAnchor(row.sessionId ?? sessionId, row.turn, 'prompt', sessionEventMessageId(row.seq)) },
    attachments,
    bubble && h('div', { className: 'bt-uline' }, row.sending ? h(SendState, { state: row.sending }) : null, bubble),
    row.via !== undefined ? h('div', { className: 'bt-utime' }, h(ViaTag, { via: row.via })) : null)
}

export function Shimmer({ children }) {
  return h('span', { className: 'bt-shimmer' }, children)
}

// Status phrases. A running tool names what it does; otherwise one
// phrase is drawn from the pool each time the activity changes.
export const PHRASES = {
  thinking: ['Thinking about it', 'Weighing the options', 'Working out a plan', 'Sorting out the details'],
  working: ['On it', 'Busy with it', 'Moving ahead', 'Taking care of it', 'Making headway'],
}
const TOOL_PHRASES = [
  [/^cua(_driver_native__|_run_code|$)|^computer_/, 'Using the computer'],
  [/web_?search|search_?web/i, 'Searching online'],
  [/fetch|browse|browser|web/i, 'Reading a page'],
  [/shell|bash|pwsh|powershell|exec|command|terminal/i, 'Running shell commands'],
  [/^(read|view|cat)\b|read_/i, 'Opening a file'],
  [/grep|glob|list_dir|^ls$|find|search/i, 'Looking through files'],
  [/write|edit|patch|apply|replace/i, 'Writing changes'],
  [/image|photo|draw/i, 'Working on an image'],
]
const GROUP_PHRASES = { create_group: 'Creating a group', update_group: 'Updating the group', delete_group: 'Deleting the group', post_to_group: 'Posting in the group' }
export function toolActivity(name, arg, findBot, self) {
  switch (name) {
    case 'ask_user': return null
    case 'request_secret': return null
    case 'tool_search':
    case 'capabilities': return { label: t('Preparing tools'), state: 'working' }
    case 'list_secrets': return { label: t('Checking the keys'), state: 'searching' }
    case 'ask_user_question': return { label: t('Waiting for your answer'), state: 'alert' }
    case 'group_relay': return { relay: true, state: 'orbit' }
    case 'message_bot':
    case 'delegate_work': {
      const target = findBot(arg('to'))
      return { label: target ? t('Delegating to {name}', { name: target.name }) : t('Delegating to another Bot'), state: 'sending' }
    }
    case 'ask_back':
      return { label: t('Asking a teammate'), state: 'sending' }
    case 'answer_work':
      return { label: t('Answering a teammate'), state: 'sending' }
    case 'cancel_work': {
      const target = findBot(arg('target'))
      return { label: target ? t('Cancelling work for {name}', { name: target.name }) : t('Cancelling delegated work'), state: 'sending' }
    }
    case 'note_bot': {
      const target = findBot(arg('to'))
      return { label: target ? t('Leaving a note for {name}', { name: target.name }) : t('Leaving a note'), state: 'sending' }
    }
    case 'stop_bot': {
      const target = findBot(arg('bot'))
      return { label: target ? t('Stopping {name}', { name: target.name }) : t('Stopping another Bot'), state: 'sending' }
    }
    case 'create_bot': return { label: t('Creating {name}', { name: arg('name') ?? t('a Bot') }), state: 'sending' }
    case 'update_bot': {
      const target = findBot(arg('name')) ?? findBot(arg('bot')) ?? (!arg('bot') ? self : undefined)
      return { label: t('Updating {name}', { name: target?.name ?? t('a Bot') }), state: 'sending' }
    }
    case 'come_back': return { label: t('Setting when to come back'), state: 'working' }
    case 'list_bots': return { label: t('Checking the team'), state: 'searching' }
    case 'read_group_chat': return { label: t('Reading {name}', { name: arg('group') ?? t('a group chat') }), state: 'searching' }
    case 'read_own_chat': return { label: t('Looking back through the chat'), state: 'searching' }
    case 'bot_remember':
    case 'remember': return { label: t('Saving to memory'), state: 'working' }
    case 'bot_forget':
    case 'forget': return { label: t('Updating memory'), state: 'working' }
    case 'bot_recall':
    case 'recall': return { label: t('Checking memory'), state: 'searching' }
    default:
      if (GROUP_PHRASES[name]) return { label: t(GROUP_PHRASES[name]), state: 'sending' }
      const phrase = TOOL_PHRASES.find(([pattern]) => pattern.test(name))?.[1]
      return { label: phrase ? t(phrase) : null, state: toolState(name) }
  }
}

// Map a local CLI activity/status line onto the same quiet status phrases DSH tools use.
export function localActivityNote(raw, fallbackTool) {
  const line = String(raw ?? '').replace(/^\s*▸\s*/, '').replaceAll('`', '').replace(/\s+/g, ' ').trim()
  if (line === '') return fallbackTool ? { label: null, state: fallbackTool === 'read' ? 'searching' : 'working' } : null
  const head = line.split(/[\s:()[\]]+/)[0] ?? ''
  if (metaToolTextName(line) !== undefined) return { label: null, state: 'working' }
  const waitMany = /^waiting on (\d+) subagents\b/i.exec(line)
  if (waitMany) return { label: t('Waiting on {count} subagents', { count: Number(waitMany[1]) }), state: 'waiting', waiting: true }
  const waitOne = /^waiting on subagent(?:\s*[·:]\s*(.+))?$/i.exec(line)
  if (waitOne) {
    const role = waitOne[1]?.trim()
    return { label: role ? t('Waiting on subagent · {role}', { role }) : t('Waiting on subagent'), state: 'waiting', waiting: true }
  }
  if (/^(?:subagent|invoke_subagent|subagent_fork|spawn_(?:sub)?agent|swarm)\b/i.test(head)
    || /^(?:run\s+)?invoke_subagent\b/i.test(line)) {
    const roleMatch = /^subagent\s*\((.+?)\)(?:\s*:|$)/i.exec(line)
    const role = roleMatch?.[1]?.split('·')[0]?.trim()
    return { label: role ? t('Running subagent · {role}', { role }) : t('Running subagent'), state: 'working' }
  }
  if (/^(?:web_?search|search_?web)$/i.test(head)) return { label: t('Searching online'), state: 'searching' }
  if (/^(?:fetch|web_?fetch|browse|browser)$/i.test(head)) return { label: t('Reading a page'), state: 'searching' }
  if (/^(?:run|shell|bash|pwsh|powershell|exec|command|terminal)$/i.test(head)) return { label: t('Running shell commands'), state: 'working' }
  if (/^(?:read|view|cat|open|notebookread)$/i.test(head)) return { label: t('Opening a file'), state: 'searching' }
  if (/^(?:search|grep|glob|list|ls|find|list_dir)$/i.test(head)) return { label: t('Looking through files'), state: 'searching' }
  if (/^(?:edit|write|patch|apply|replace|search_replace|delete|move|update)$/i.test(head)) return { label: t('Writing changes'), state: 'working' }
  return { label: null, state: fallbackTool === 'read' ? 'searching' : 'working' }
}

// What a Bot busy elsewhere is doing: what it said in the step it is on, its running
// call's own description, else the kind of tool and what it works on. `doing` is a work
// entry, or just a tool name.
export function workPhrase(doing) {
  const { tool, said, note, target, switching, folder } = typeof doing === 'string' ? { tool: doing } : doing ?? {}
  if (switching) return folder === true ? t('Switching working folder') : t('Moving to a fresh conversation')
  const safeNote = typeof note === 'string' && metaToolTextName(note.trim()) !== undefined ? undefined : note
  const own = (said || safeNote)?.replace(/[\s.。…]+$/u, '')
  if (own) return own
  if (!tool) return t('Thinking about it')
  const label = toolActivity(tool, () => undefined, () => undefined)?.label ?? t('On it')
  return target ? `${label} · ${target}` : label
}

// Transcript rows report what is in flight to the one activity row at the tail.
export function useLiveNote(actions, sessionId, id, entry) {
  const key = entry ? JSON.stringify(entry) : ''
  const active = useRef(false)
  useEffect(() => {
    if (!key) {
      if (active.current) { active.current = false; actions.noteLive(sessionId, id, null) }
      return
    }
    active.current = true
    actions.noteLive(sessionId, id, JSON.parse(key))
  }, [sessionId, id, key])
  useEffect(() => () => {
    if (active.current) { active.current = false; actions.noteLive(sessionId, id, null) }
  }, [sessionId, id])
}
