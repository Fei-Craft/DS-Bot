import { createElement as h, Fragment, useLayoutEffect, useMemo, useRef } from 'react'
import { inkText } from '../shared/inks.js'
import { presentedFiles } from '../shared/presented-files.js'
import { claimLines, syncGroupChains } from './group-message-layout.js'
import { ChangesCard } from './changes-card.js'
import { syncHostAncestors } from './chat-room.js'
import { t } from './i18n.js'
import { BotMark, colorOf } from './mark.js'
import { messageAnchor } from './message-jump.js'
import { clockLabel, elapsedLabel } from './text.js'
import { layoutOf } from './themes.js'

const pendingFlows = new WeakSet()
function scheduleGroupChains(flow) {
  if (!flow || pendingFlows.has(flow)) return
  pendingFlows.add(flow)
  queueMicrotask(() => {
    pendingFlows.delete(flow)
    if (flow.isConnected !== false) syncGroupChains(flow)
  })
}

// The transcript chunk is also used without the host's message primitives.
export const createGroupMessage = (Bubbles, PresentedFiles) => function GroupMessage(props) {
  return useGroupMessage(props, Bubbles, PresentedFiles)
}

export function GroupMessageView({ Bubbles, PresentedFiles, ...props }) {
  return useGroupMessage(props, Bubbles, PresentedFiles)
}

function useGroupMessage({ bot, text, texts = [text], files = [], openFile, room, sessionId, roster, actions, msgKey, legacyMsgKeys, useUi, whole, time, duration, claims, changes, locale, anchorSessionId, turn, messageId, messageIds, mentionRefs, mentionRefsByText, mentionTimesByText }, Bubbles, PresentedFiles) {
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
