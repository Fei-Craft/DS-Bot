// Lazy-loaded slash-command submission stages for Composer:
// /side, /new-part, Bot bare local slash commands, and Classic slash commands.
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText } from '../../../ds-bot/src/client/i18n.js'
import { parseNewPartLine } from '../../../ds-bot/src/shared/new-part-syntax.js'
import { loadComposerMenus, resolveClassicCommand } from './composer-menus.js'
import { draftRevision, writeDraft } from './composer-draft-store.js'

function isUntouchedLive(ctx, originChatKey, submitEditSeq) {
  const rt = ctx[0]
  const dr = ctx[10]
  return rt.mounted
    && rt.chatKey === originChatKey
    && dr[12]?.current === submitEditSeq
}

function clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, revokeUrl, items = []) {
  const dr = ctx[10]
  const att = ctx[11]
  if (isUntouchedLive(ctx, originChatKey, submitEditSeq)) {
    const ownedUrlsRef = att[11]
    for (const item of items) {
      if (!item.previewUrl) continue
      ownedUrlsRef.current.delete(item.previewUrl)
      revokeUrl?.(item.previewUrl)
    }
    if (dr[12]) dr[12].current += 1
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
export async function executeNewPartStage(ctx, effectiveLine, revokeUrl, submitEditSeqArg, startDraftRevArg) {
  const [rt, originSessionId, originChatId, , originChatKey, disabled, isAgentChat, actions, , setError, dr, att] = ctx
  const rawLine = String(effectiveLine ?? '').trim()
  if (isAgentChat || parseNewPartLine(rawLine) === null) return false
  const stagedQuotes = (dr[5].current ?? []).slice()
  const items = (att[1].current ?? []).slice()
  if (disabled || rt.submittingNewPart) return true

  rt.submittingNewPart = true
  setError(null)
  const submitEditSeq = submitEditSeqArg !== undefined ? submitEditSeqArg : dr[12]?.current
  const startDraftRev = startDraftRevArg !== undefined ? startDraftRevArg : (originChatId ? (draftRevision(originChatId) ?? 0) : null)
  try {
    const { matchNewPartEnter, submitNewPart } = await import('../../../ds-bot/src/client/new-part-model.js')
    const claim = await matchNewPartEnter(rt.roster, originSessionId, rawLine, {
      attachments: items.length,
      quotes: stagedQuotes.length,
    })
    if (claim === undefined) return false
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    await submitNewPart({
      roster: rt.roster,
      sessionId: originSessionId,
      line: rawLine,
      attachments: items,
      quotes: stagedQuotes.length,
      actions,
    })
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, revokeUrl, items)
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

async function trySideCommandStage(ctx, snap, revokeUrl, submitEditSeqArg, startDraftRevArg) {
  const rt = ctx[0]
  const actions = ctx[7]
  const setError = ctx[9]
  const dr = ctx[10]
  const [, rawValue, , , items, originChatId, , originChatKey, originSessionId] = snap
  if (rt.submittingSide) return true
  rt.submittingSide = true
  const submitEditSeq = submitEditSeqArg !== undefined ? submitEditSeqArg : dr[12]?.current
  const startDraftRev = startDraftRevArg !== undefined ? startDraftRevArg : (originChatId ? (draftRevision(originChatId) ?? 0) : null)
  try {
    const { matchSideEnter, parseSideLine, submitSide } = await import('../../../ds-bot/src/client/side-model.js')
    const parsedSide = parseSideLine(rawValue)
    const claim = parsedSide !== null
      ? await matchSideEnter(rt.roster, originSessionId, rawValue, { attachments: items.length })
      : undefined
    if (claim === undefined) return false
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    await submitSide({
      call: actions?.sideCall ?? call,
      roster: rt.roster,
      sessionId: originSessionId,
      args: parsedSide.args,
      attachments: items,
      open: sideChatId => actions?.openSideChat?.(originSessionId, sideChatId),
    })
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, revokeUrl, items)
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

async function tryBotBareSlashStage(ctx, snap, submitEditSeq, startDraftRev) {
  const rt = ctx[0]
  const actions = ctx[7]
  const setError = ctx[9]
  const [, rawValue, , , , originChatId, , originChatKey, originSessionId] = snap
  const bare = rawValue.toLowerCase()
  const menusMod = await loadComposerMenus().catch(() => null)
  if (!menusMod) return false
  if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
  const commands = menusMod.buildSlashCommands({ roster: rt.roster, sessionId: originSessionId, actions })
  const matched = commands.find(cmd => cmd.kind !== 'insert'
    && typeof cmd.run === 'function'
    && (cmd.name.toLowerCase() === bare
      || (Array.isArray(cmd.aliases) && cmd.aliases.some(alias => `/${alias}`.toLowerCase() === bare))))
  if (!matched) return false
  clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
  try {
    await matched.run()
  } catch (failure) {
    if (rt.mounted && rt.chatKey === originChatKey) {
      setError(hostText(failure?.message ?? String(failure)))
    }
  }
  return true
}

function tryClassicLocalCommand(ctx, snap, rawToken, lowerToken, submitEditSeq, startDraftRev) {
  const actions = ctx[7]
  const cl = ctx[13]
  const [, , , , , originChatId, , originChatKey, originSessionId] = snap
  const clear = () => clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
  if (lowerToken === 'model' || rawToken === '模型') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    clear()
    cl[26]()
    return true
  }
  if (lowerToken === 'file' || rawToken === '文件') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    clear()
    cl[28]()
    return true
  }
  if (lowerToken === 'files' && typeof actions?.openFiles === 'function') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    clear()
    actions.openFiles()
    return true
  }
  if (lowerToken === 'terminal' && actions?.canOpenTerminal?.() === true && typeof actions?.newTerminal === 'function') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    clear()
    actions.newTerminal()
    return true
  }
  if (lowerToken === 'shortcuts' && typeof actions?.openShortcuts === 'function') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    clear()
    actions.openShortcuts()
    return true
  }
  return false
}

async function runResolvedClassicCommand(ctx, snap, resolved, hasArgs, rest, submitEditSeq, startDraftRev, revokeUrl) {
  const cl = ctx[13]
  const [, , , , items, originChatId, , originChatKey, originSessionId] = snap
  if (!hasArgs && items.length === 0 && resolved.name === 'permission') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
    cl[27]()
    return
  }
  if (!hasArgs && items.length === 0 && resolved.name === 'feedback') {
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return
    clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev)
    cl[29]()
    return
  }
  const ok = await cl[2](`/${resolved.name}${rest}`, items)
  if (!ok) return
  clearUntouchedCommandDraft(ctx, originChatId, originChatKey, originSessionId, submitEditSeq, startDraftRev, revokeUrl, items)
}

async function tryClassicSlashStage(ctx, snap, revokeUrl, submitEditSeqArg, startDraftRevArg) {
  const actions = ctx[7]
  const dr = ctx[10]
  const cl = ctx[13]
  const [, rawValue, , , items, originChatId, , originChatKey, originSessionId] = snap
  const submitEditSeq = submitEditSeqArg !== undefined ? submitEditSeqArg : dr[12]?.current
  const startDraftRev = startDraftRevArg !== undefined ? startDraftRevArg : (originChatId ? (draftRevision(originChatId) ?? 0) : null)
  if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
  const match = /^\/([^\s]+)/u.exec(rawValue)
  const rawToken = match?.[1] ?? ''
  if (rawToken === '') return false
  const rest = match ? rawValue.slice(match[0].length) : ''
  const hasArgs = rest.trim() !== ''
  const lowerToken = rawToken.toLowerCase()
  if (!hasArgs && items.length === 0 && tryClassicLocalCommand(ctx, snap, rawToken, lowerToken, submitEditSeq, startDraftRev)) {
    return true
  }
  if (typeof actions?.runSessionCommand !== 'function') return false
  const runningCommandForRef = cl[24]
  if (runningCommandForRef.current === originChatKey) return true
  runningCommandForRef.current = originChatKey
  try {
    const commands = cl[23].current === originSessionId
      ? cl[22].current
      : await cl[25]()
    if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
    const resolved = resolveClassicCommand(rawToken, commands)
    if (resolved) {
      await runResolvedClassicCommand(ctx, snap, resolved, hasArgs, rest, submitEditSeq, startDraftRev, revokeUrl)
      return true
    }
    return false
  } finally {
    if (runningCommandForRef.current === originChatKey) {
      runningCommandForRef.current = null
    }
  }
}

export async function runSlashCommandStages(ctx, snap, revokeUrl, submitEditSeqArg, startDraftRevArg) {
  const isAgentChat = ctx[6]
  const dr = ctx[10]
  const [, rawValue, stagedQuotes, , items, originChatId, , originChatKey] = snap
  const submitEditSeq = submitEditSeqArg !== undefined ? submitEditSeqArg : dr[12]?.current
  const startDraftRev = startDraftRevArg !== undefined ? startDraftRevArg : (originChatId ? (draftRevision(originChatId) ?? 0) : null)
  if (!isUntouchedLive(ctx, originChatKey, submitEditSeq)) return true
  // Stage 1: `/side` interception (Bot DM & group chats)
  if (!isAgentChat && stagedQuotes.length === 0 && /^\/side(?:\s|$)/u.test(rawValue)) {
    if (await trySideCommandStage(ctx, snap, revokeUrl, submitEditSeq, startDraftRev)) return true
  }
  // Stage 2: `/new-part` interception (Bot DM & group chats)
  if (!isAgentChat && parseNewPartLine(rawValue) !== null) {
    if (await executeNewPartStage(ctx, rawValue, revokeUrl, submitEditSeq, startDraftRev)) return true
  }
  // Stage 3: Bot bare local slash commands
  if (!isAgentChat && stagedQuotes.length === 0 && items.length === 0 && /^\/[^\s]+$/u.test(rawValue)) {
    if (await tryBotBareSlashStage(ctx, snap, submitEditSeq, startDraftRev)) return true
  }
  // Stage 4: Classic slash commands & local pickers
  if (isAgentChat && stagedQuotes.length === 0 && rawValue.startsWith('/')) {
    if (await tryClassicSlashStage(ctx, snap, revokeUrl, submitEditSeq, startDraftRev)) return true
  }
  return false
}
