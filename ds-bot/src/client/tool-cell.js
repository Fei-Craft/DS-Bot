// Bot tool-call transcript cell and per-tool call renderer. Extracted from cells.js
// so desktop cold-start JS does not load Bot tool dispatch UI or its sub-card lazy wrappers
// until a transcript actually renders a tool row.
import { createElement as h, Fragment, useMemo } from 'react'
import { contentText, isHiddenTurn, toolArgs, toolName } from './text.js'
import { SideAppCard } from './side-app-card.js'
import { CellEmpty } from './cell-empty.js'
import { AskUserCell, SettledQuestion } from './questions.js'
import { callMarks, closedOutcome, isWaitingCall, requestOfCall } from '../shared/closed-cards.js'
import { useShownCards } from './card-hold.js'
import { isRefusedViewResult, viewRevisionOf } from '../shared/view-result.js'
import { WidgetCell } from './widget-cell.js'
import { SecretToolCell } from './secret-card.js'
import { ConnectorToolCell, MailToolCell } from './connectors.js'
import { HandoffCall } from './handoff-card.js'
import { AppAccessCall, ComputerCallRow, ComputerHandoffCall } from './computer.js'
import { InlineToolApprovals } from './approval-card.js'
import { matchCallApprovals } from './approval-match.js'
import { t } from './i18n.js'
import { callOf, sameIdKey } from './repeated-calls.js'
import { CARD_TOOLS, EVENT_TOOLS, isCua as isComputerCall, walkCalls } from './transcript-compaction.js'
import { GroupReplies, MemoryEvent, RelayEvent } from './transcript-grouping.js'
import { memo, useRosterPick } from './memo.js'
import { safeRenderCard } from './error-boundary.js'
import { EarlierUser, EventLine, GroupEvent, GroupMessage, Shimmer, eventText, toolActivity, useLiveNote, workPhrase } from './cells-parts.js'

export const TOOL_ROSTER_FIELDS = ['ready', 'bots', 'byId', 'rooms', 'roomsById', 'exchangeTurns', 'prefs', 'readOnly', 'closedCards', 'closedCardSeqs', 'resolvedViews', 'resolvedViewsRev', 'questions', 'views', 'secrets', 'secretRequests', 'connectors', 'connectorRequests', 'mailRequests', 'browser', 'computer']

const DRAWN = new Set([...EVENT_TOOLS, ...CARD_TOOLS])
const MemoRelayEvent = memo(RelayEvent, undefined, 'RelayEvent')

let groupReplyParts = null
const getGroupReplyParts = () => (groupReplyParts ??= { GroupMessage, EarlierUser, Shimmer, workPhrase })

function renderCall(call, { sessionId, turn, roster, actions, useRoster, useUi, useWork, findBot, heldCards, hooks, openFile }) {
  const tool = toolName(call)
  const done = call.kind === 'tool-result'
  const { text: arg, value: argValue } = toolArgs(call)
  const self = roster.byId[sessionId]
  const marks = callMarks(call)
  switch (tool) {
    case 'tool_search':
    case 'wait_for_script': {
      const action = arg('action')
      const query = arg('query')
      const [running, finished, failed] = tool === 'tool_search'
        ? [t('Preparing tools'), query ? t('Searched tools: {query}', { query }) : t('Searched tools'), t("Couldn't search tools")]
        : action === 'kill' ? [t('Stopping script…'), t('Stopped script'), t("Couldn't stop script")]
          : action === 'status' ? [t('Checking script status…'), t('Checked script status'), t("Couldn't check script")]
            : [t('Waiting for script…'), t('Script finished'), t('Script failed')]
      return eventText(!done ? running : call.isError ? failed : finished)
    }
    case 'message_bot': {
      const target = findBot(arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
      if (done && call.isError) return eventText(t("Couldn't message {name}", { name: target.name }))
      return h(EventLine, { prefix: t('Messaged'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'delegate_work': {
      const target = findBot(arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
      if (done && call.isError) return eventText(t("Couldn't delegate to {name}", { name: target.name }))
      const result = done ? contentText(call.content) : ''
      const paused = /^Paused work\b/.test(result)
      return h(EventLine, { prefix: paused ? t('Paused delegation to') : t('Delegated to'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'note_bot': {
      const target = findBot(arg('to')) ?? { name: arg('to') ?? '…', color: 'gray' }
      if (done && call.isError) return eventText(t("Couldn't leave a note for {name}", { name: target.name }))
      return h(EventLine, { prefix: t('Left a note for'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'cancel_work': {
      const rawTarget = arg('target')
      const target = findBot(rawTarget)
      if (done && call.isError) return eventText(t("Couldn't cancel work"))
      if (target) return h(EventLine, { prefix: t('Cancelled work for'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
      return eventText(rawTarget ? t('Cancelled work {ref}', { ref: rawTarget }) : t('Cancelled work'))
    }
    case 'ask_back': {
      if (done && call.isError) return eventText(t("Couldn't ask back"))
      return eventText(t('Asked caller for input'))
    }
    case 'answer_work': {
      if (done && call.isError) return eventText(t("Couldn't answer work"))
      return eventText(t('Answered teammate'))
    }
    case 'stop_bot': {
      const target = findBot(arg('bot')) ?? { name: arg('bot') ?? '…', color: 'gray' }
      if (done && call.isError) return eventText(t("Couldn't stop {name}", { name: target.name }))
      return h(EventLine, { prefix: t('Stopped'), bots: [target], onOpen: bot => bot.id && actions.openExchange(self?.id ?? sessionId, bot.id), whole: true })
    }
    case 'worker_start':
    case 'worker_batch':
      return done ? h(MemoRelayEvent, { reply: { kind: 'worker', call }, roster, sessionId, actions }) : h(CellEmpty)
    case 'create_bot': {
      const created = findBot(arg('name'))
      if (!done || created === undefined) return h(CellEmpty)
      return h(EventLine, { prefix: t('Created'), bots: [created], onOpen: bot => actions.openSession(bot.id) })
    }
    case 'update_bot': {
      if (!done) return h(CellEmpty)
      const result = contentText(call.content)
      if (call.isError || !result.startsWith('Updated ')) {
        return h('div', { className: 'bt-event', title: result }, t("Couldn't update the Bot"))
      }
      const target = findBot(arg('name')) ?? findBot(arg('bot')) ?? (!arg('bot') ? self : undefined)
      return target ? h(EventLine, { prefix: t('Updated'), bots: [target], onOpen: bot => actions.openSession(bot.id) }) : h(CellEmpty)
    }
    case 'group_relay':
      return h(GroupReplies, { sessionId, callId: call.callId, done, content: call.content, roster, actions, useRoster, useUi, useWork, openFile, parts: getGroupReplyParts() })
    case 'create_group':
    case 'update_group':
    case 'delete_group':
    case 'post_to_group': {
      const verbs = {
        create_group: ['Created group', "Couldn't create the group"],
        update_group: ['Updated group', "Couldn't update the group"],
        delete_group: ['Deleted group', "Couldn't delete the group"],
        post_to_group: ['Posted in', "Couldn't post in the group"],
      }[tool]
      if (!done) return h(CellEmpty)
      // Tool results quote the group's name; anything else is a refusal.
      const result = contentText(call.content)
      const named = /^(Created group|Updated|Nothing changed in|Deleted|Posted in) "([^"]+)"/.exec(result)
      if (call.isError || !named) return h('div', { className: 'bt-event', title: result }, t(verbs[1]))
      const name = named[2]
      const room = (Array.isArray(roster?.rooms) ? roster.rooms : []).find(entry => entry?.name === name)
      return h(GroupEvent, { prefix: t(verbs[0]), room: tool === 'delete_group' ? undefined : room, name, roster, actions })
    }
    case 'ask_user':
      return h(AskUserCell, { sessionId, ...marks, closed: closedOutcome(roster, sessionId, marks), arg, argValue, roster, actions, heldCards })
    case 'show_view':
      return h(WidgetCell, { sessionId, turn, step: call.step, ...marks, revision: done ? viewRevisionOf(contentText(call.content)) ?? null : undefined, refused: done && isRefusedViewResult(contentText(call.content), call.isError === true), closedAs: closedOutcome(roster, sessionId, marks), args: { text: arg, value: argValue }, done, isError: call.isError, roster, actions, heldCards })
    case 'request_secret':
      return h(SecretToolCell, { sessionId, ...marks, name: arg('name'), done, content: call.content, roster, actions, heldCards })
    case 'request_connector':
      return h(ConnectorToolCell, { sessionId, ...marks, done, content: call.content, roster, actions, heldCards })
    case 'mail_send':
      return h(MailToolCell, { sessionId, ...marks, roster, actions, heldCards })
    case 'open_canvas':
    case 'open_reader':
      return h(SideAppCard, { tool, done, isError: call.isError === true, content: call.content, arg, sessionId, actions })
    case 'browser_handoff':
      return h(HandoffCall, { sessionId, ...marks, roster, actions, heldCards, hooks })
    case 'computer_handoff':
      return h(ComputerHandoffCall, { sessionId, ...marks, roster, actions, heldCards, hooks })
    case 'ask_user_question': {
      if (!done) return h(CellEmpty)
      let parsed = null
      try { parsed = JSON.parse(contentText(call.content)) } catch { parsed = null }
      const answer = Array.isArray(parsed?.answers) ? parsed.answers[0] : undefined
      const rawQuestions = argValue('questions')
      const question = Array.isArray(rawQuestions) ? rawQuestions[0] : undefined
      if (!answer || typeof answer !== 'object') return h(CellEmpty)
      return h('div', { className: 'bt-q-inline' }, h(SettledQuestion, { question: question && typeof question === 'object' ? question : undefined, answer }))
    }
    case 'read_group_chat': {
      if (!done) return h(CellEmpty)
      const room = (Array.isArray(roster?.rooms) ? roster.rooms : []).find(entry => entry?.name === arg('group'))
      return room ? h(GroupEvent, { prefix: t('Read'), room, roster, actions }) : h(CellEmpty)
    }
    case 'bot_remember':
    case 'remember':
    case 'bot_forget':
    case 'forget':
      return done ? h(MemoryEvent, { sessionId, scope: arg('scope'), tool, result: contentText(call.content), failed: call.isError === true, code: call.error?.code, roster, actions, findBot }) : h(CellEmpty)
    default:
      if (isComputerCall(tool)) {
        return h(AppAccessCall, { sessionId, ...marks, roster, actions, heldCards, hooks })
      }
      return h(CellEmpty)
  }
}

export function ToolCell({ node, sessionId, openFile, useRoster, useUi, useWork, useHeldCards, useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer, useChatNodeOf, actions }) {
  const roster = useRosterPick(useRoster, TOOL_ROSTER_FIELDS)
  const heldCards = useHeldCards?.(state => state[sessionId])
  const safeRoot = useChatNodeOf?.(sameIdKey(node?.data?.root?.callId), sameId => callOf(node, sameId)) ?? callOf(node)
  const turn = node?.location?.turn?.turn ?? safeRoot?.turn
  const hidden = isHiddenTurn(roster, sessionId, turn)
  const findBot = nameOrId => roster?.byId?.[nameOrId] ?? (Array.isArray(roster?.bots)
    ? roster.bots.find(bot => typeof bot?.name === 'string' && bot.name.toLowerCase() === String(nameOrId ?? '').toLowerCase())
    : undefined)
  // Hidden Bot-to-Bot turns keep their own calls out of the chat, except a question
  // or view card the user dismissed or answered by message, which settles here.
  const calls = !safeRoot
    ? []
    : hidden
      ? walkCalls(safeRoot).filter(call => (toolName(call) === 'ask_user' || toolName(call) === 'show_view') && closedOutcome(roster, sessionId, callMarks(call)) !== undefined)
      : walkCalls(safeRoot)
  const drawn = calls.filter(call => DRAWN.has(toolName(call)) || isComputerCall(toolName(call)))
  const bot = roster?.byId?.[sessionId]
  const readOnly = Boolean(roster?.readOnly)
  const isSettledCall = call => call?.kind === 'tool-result' || call?.phase === 'result'
  const liveCallIds = !hidden ? calls.filter(call => !isSettledCall(call) && call.callId).map(call => call.callId) : []
  const callIdsKey = liveCallIds.join('\0')
  const inlineApprovalsKey = useWork?.((work) => {
    if (hidden || !bot || !callIdsKey || !Array.isArray(work?.approvals) || work.approvals.length === 0) return ''
    const matched = []
    for (const cid of callIdsKey.split('\0')) {
      for (const entry of matchCallApprovals(work.approvals, { sessionId, botId: bot.id, callId: cid, turn })) {
        matched.push(entry)
      }
    }
    return matched.length > 0 ? JSON.stringify(matched) : ''
  }) ?? ''
  const inlineApprovals = useMemo(() => (inlineApprovalsKey ? JSON.parse(inlineApprovalsKey) : []), [inlineApprovalsKey])
  // The newest call still running names the work, so a program reads as the tool it is in.
  const running = !safeRoot || (safeRoot.kind === 'tool-result' && !Array.isArray(safeRoot.computerGroup))
    ? undefined
    : calls.findLast(call => !isSettledCall(call))
  const note = running ? toolActivity(toolName(running), toolArgs(running).text, findBot, bot) : null
  // A running tool shows only as the activity row's phrase.
  useLiveNote(actions, sessionId, `tool:${safeRoot?.callId ?? node?.key ?? ''}`, note)
  const waitingHere = (call) => {
    const marks = callMarks(call)
    const single = record => (record && (record.callSessionId ?? sessionId) === sessionId && isWaitingCall(record, marks) ? record : undefined)
    switch (toolName(call)) {
      case 'ask_user': return single(roster?.questions?.[sessionId])
      case 'show_view': return single(roster?.views?.[sessionId])
      case 'request_secret': return requestOfCall(roster?.secretRequests?.[bot?.id], sessionId, marks)
      case 'request_connector': return requestOfCall(roster?.connectorRequests?.[bot?.id], sessionId, marks)
      case 'mail_send': return requestOfCall(roster?.mailRequests?.[bot?.id], sessionId, marks)
      default: return undefined
    }
  }
  // Handoff and app access cells tell of their own card: they are the ones that read it.
  useShownCards(actions, sessionId, drawn.map(call => waitingHere(call)?.id).filter(Boolean))
  const visibleCalls = inlineApprovals.length === 0
    ? drawn
    : calls.filter(call => DRAWN.has(toolName(call)) || isComputerCall(toolName(call))
      || (!isSettledCall(call) && matchCallApprovals(inlineApprovals, { sessionId, botId: bot?.id, callId: call.callId, turn }).length > 0))
  if (visibleCalls.length === 0) return h(CellEmpty)
  const env = { sessionId, turn, roster, actions, useRoster, useUi, useWork, findBot, heldCards, openFile, hooks: { useBrowserHolds, useBrowserTabs, useBrowserPages, useComputer } }
  // Group only contiguous computer calls so interleaved visible Bot events keep exact
  // chronological order, and keep a failed `cua_run_code` parent so script errors stay visible.
  const isDroppedWrapper = call => toolName(call) === 'cua_run_code'
    && call?.isError !== true
    && Array.isArray(call.subCalls)
    && call.subCalls.some(child => isComputerCall(toolName(child)))
  // Bind unsettled parent `cua_run_code` running state directly to its computer descendants so
  // leading non-computer Bot events before the first computer step never drop the running state.
  const runningParentChildren = new Set()
  for (const call of visibleCalls) {
    if (isDroppedWrapper(call) && !isSettledCall(call)) {
      for (const child of walkCalls(call)) {
        if (child !== call && isComputerCall(toolName(child))) runningParentChildren.add(child)
      }
    }
  }
  const runAtStart = new Map()
  let runStart = -1
  let runCalls = []
  let runForceRunning = false
  const flushRun = () => {
    if (runStart >= 0 && runCalls.length > 0) runAtStart.set(runStart, { calls: runCalls, forceRunning: runForceRunning })
    runStart = -1
    runCalls = []
    runForceRunning = false
  }
  visibleCalls.forEach((call, index) => {
    if (isComputerCall(toolName(call))) {
      if (runStart < 0) runStart = index
      if (!isDroppedWrapper(call)) {
        runCalls.push(call)
        if (runningParentChildren.has(call)) runForceRunning = true
      }
    } else {
      flushRun()
    }
  })
  flushRun()
  return h(Fragment, null, visibleCalls.map((call, index) => {
    // `callId` moves to a newer call with the same id; the card must not remount for that.
    const key = call.modelCallId ?? call.callId ?? index
    const name = toolName(call) || 'tool'
    const isComp = isComputerCall(name)
    const isDrawn = DRAWN.has(name) || isComp
    const groupRun = runAtStart.get(index)
    const callApprovals = inlineApprovals.length > 0 && !isSettledCall(call)
      ? matchCallApprovals(inlineApprovals, { sessionId, botId: bot?.id, callId: call.callId, turn })
      : []
    return safeRenderCard(
      () => h(Fragment, { key },
        groupRun ? h(ComputerCallRow, { sessionId, calls: groupRun.calls, forceRunning: groupRun.forceRunning, roster, actions, hooks: env.hooks }) : null,
        isDrawn ? renderCall(call, env) : null,
        callApprovals.length > 0
          ? h(InlineToolApprovals, {
              approvals: callApprovals,
              sessionId,
              botName: bot?.name ?? '',
              actions,
              readOnly,
            })
          : null),
      { key, name, resetKey: `${sessionId ?? ''}:${key}:${call.kind ?? call.phase ?? ''}`, actions },
    )
  }))
}
