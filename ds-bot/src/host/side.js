// Side chats: questions answered from a fresh snapshot of a Bot's private chat,
// shown in the Bot's side panel. A follow-up carries the chat's finished pairs
// on top of a new snapshot, so the route sees a short conversation. Nothing is
// written into the Session, and no tool call is ever dispatched. A Bot's chats
// live in one file (<home>/side/<botId>.json), not in state.json; only the host
// that owns the team writes them.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ASIDE_LIMIT } from './constants.js'
import { EMPTY_ERROR, RESTART_ERROR, TOOL_ERROR, callAside, locatePrivate, snapshotOf } from './btw.js'
import { replaceFile } from './files.js'

// The mock model recognizes a side question by this first line.
export const SIDE_MARKER = 'ds-bot/side'

const SIDE_PROMPT = [
  SIDE_MARKER,
  'Answer from the conversation so far, based on progress up to this snapshot, and from this side chat.',
  'Do not call any tool.',
  'If the answer needs information that is not in the conversation, say so.',
  'Never claim to have done anything.',
].join('\n')
const SIDE_RETRY = 'Do not call any tool. Answer in text only.'
const GROUP_REFUSAL = "Side chat is only available in a Bot's private chat."
const BUSY_ERROR = 'Wait for the answer, or cancel it.'
const CHAT_ERROR = 'This side chat is no longer here.'
const ENTRY_ERROR = 'This side question is no longer here.'

const promptFor = (question, retry) => [SIDE_PROMPT, ...(retry ? [SIDE_RETRY] : []), question].join('\n\n')

// Earlier finished pairs sit between the snapshot and the new question. The
// assistant pair carries the route tag a model-produced message needs — the
// assembler reads `source` on every assistant message.
const pairsOf = (chat, entry, route) =>
  (chat.entries ?? []).filter(other => other !== entry && other?.status === 'done')
    .flatMap(other => [
      { role: 'user', content: [{ type: 'text', text: other.question }] },
      { role: 'assistant', content: [{ type: 'text', text: other.answer }], source: { kind: 'model', provider: route?.provider, model: route?.model } },
    ])

const answering = chat => (chat?.entries ?? []).some(entry => entry?.status === 'answering')

export function install(rt) {
  const { ctx, state } = rt
  /** @type {Map<string, {botId: string, controller: AbortController, done?: Promise<void>}>} */
  const flights = new Map()
  /** @type {Map<string, Set<string>>} */
  const byBot = new Map()
  // Set before abort, so a call that settles in the abort turn cannot save.
  let disposing = false
  const dropped = new Set()

  const track = (id, botId, controller) => {
    flights.set(id, { botId, controller })
    const ids = byBot.get(botId) ?? new Set()
    ids.add(id)
    byBot.set(botId, ids)
  }
  const untrack = (id) => {
    const flight = flights.get(id)
    if (flight === undefined) return
    flights.delete(id)
    const ids = byBot.get(flight.botId)
    ids?.delete(id)
    if (ids?.size === 0) byBot.delete(flight.botId)
  }

  // All of a Bot's chats in one list. It is read from
  // <home>/side/<botId>.json on first need and kept here; writes are
  // whole-file replaces, queued so a finish and a cancel never interleave. A
  // runtime without a home (a bare channel install) keeps chats in memory only.
  const sideDir = typeof rt.home === 'string' ? join(rt.home, 'side') : undefined
  const botFile = botId => join(sideDir, `${botId}.json`)
  const writes = () => rt.readOnly?.() === undefined
  /** @type {Map<string, object[]>} */
  const chats = new Map()
  const reading = new Map()
  // Chats the user closed, and chats a scoped clear currently owns between splice and
  // write, so a failed clear does not resurrect a chat closed during its drain.
  const closedChats = new WeakSet()
  const claimedChats = new Map()
  let writing = Promise.resolve()

  const writeBot = (botId) => {
    const run = writing.then(async () => {
      if (sideDir === undefined || !writes() || dropped.has(botId) || rt.botOf(botId) === undefined) return
      if (chats.get(botId) === undefined) return
      const path = botFile(botId)
      await mkdir(sideDir, { recursive: true })
      const temp = `${path}.${process.pid}.tmp`
      try {
        await writeFile(temp, JSON.stringify(chats.get(botId) ?? [], null, 2), 'utf8')
        await replaceFile(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    writing = run.catch(() => {})
    return run
  }

  // A chat event rewrites its Bot's file; the state save afterwards only bumps
  // the revision, so a window polls fresh chats.
  const persist = async (botId) => {
    await writeBot(botId).catch(error => rt.warn('ds-bot: side chats of %s not saved: %s', botId, error))
    await rt.save()
  }

  // Reads a Bot's saved chat list from disk without touching the cache or the
  // clearing guard; clearBotSideChats needs it even while it holds the Bot's clear.
  async function readBotFile(botId) {
    let list = []
    if (sideDir !== undefined) {
      try {
        const parsed = JSON.parse(await readFile(botFile(botId), 'utf8'))
        if (Array.isArray(parsed)) list = parsed.filter(chat => chat !== null && typeof chat === 'object' && !Array.isArray(chat))
      } catch (error) {
        if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable side chats %s: %s', botFile(botId), error?.code ?? error)
      }
    }
    for (const chat of list) if (!Array.isArray(chat.entries)) chat.entries = []
    return list
  }

  // An 'answering' entry this process holds no flight for came from a previous host:
  // fail it so the chat does not stay permanently busy.
  const recoverStaleAnswering = (list) => {
    const now = Date.now()
    let touched = false
    for (const chat of list) {
      for (const entry of chat.entries ?? []) {
        if (entry?.status !== 'answering' || flights.has(entry.id)) continue
        entry.status = 'failed'
        entry.error = entry.error ?? RESTART_ERROR
        entry.finishedAt = entry.finishedAt ?? now
        touched = true
      }
    }
    return touched
  }

  // A Bot's chat list, reading its file once. The owning host records the
  // restart a previous process left behind: an 'answering' entry that is not
  // one of this process's flights failed with it, and the file is written
  // again. A reading host keeps the chats as they were saved.
  async function readBot(botId) {
    if (rt.isClearingBot?.(botId) === true) return []
    const held = chats.get(botId)
    if (held !== undefined) return held
    const pending = reading.get(botId)
    if (pending !== undefined) return pending
    const job = (async () => {
      const list = await readBotFile(botId)
      if (writes()) {
        const touched = recoverStaleAnswering(list)
        chats.set(botId, list)
        if (touched) await writeBot(botId).catch(error => rt.warn('ds-bot: side chats of %s not saved: %s', botId, error))
      } else {
        chats.set(botId, list)
      }
      return chats.get(botId)
    })()
    reading.set(botId, job)
    try {
      return await job
    } finally {
      reading.delete(botId)
    }
  }

  const offLoad = rt.onLoad?.(async () => {
    for (const botId of Object.keys(state.bots)) await readBot(botId)
  })

  const offRefresh = rt.onRefresh?.(async ({ tookOver } = {}) => {
    // Taking over a team the other host closed makes this one the writer:
    // re-read the loaded Bots so a leftover 'answering' is recorded now.
    if (!tookOver) return
    for (const botId of new Set([...Object.keys(state.bots ?? {}), ...chats.keys()])) {
      chats.delete(botId)
      await readBot(botId)
    }
  })

  // The team view carries every Bot's chats, sorted by creation.
  const sideView = () => {
    const view = {}
    for (const botId of Object.keys(state.bots)) {
      // A cleared chat's side chats fail to delete may be restored in memory for a retry;
      // keep them out of the panel while their Session is retired.
      const retired = retiredSessionsOf(botId)
      const list = (chats.get(botId) ?? []).filter(chat => !isRetiredSideChat(chat, retired))
      if (list.length > 0) view[botId] = [...list].sort((a, b) => (a?.createdAt ?? 0) - (b?.createdAt ?? 0))
    }
    return view
  }

  const retiredSessionsOf = (botId) => {
    const retired = state?.bots?.[botId]?.retiredChatSessions
    return new Set(Array.isArray(retired) ? retired : [])
  }
  // While a Bot has retired Sessions from a clear, legacy chats saved before parts
  // recorded a Session are treated as retired too (they are what scoped clears remove).
  const isRetiredSideChat = (chat, retired) => retired.size > 0
    && (typeof chat?.sessionId !== 'string' || chat.sessionId === '' || retired.has(chat.sessionId))
  const abandoned = botId => disposing || dropped.has(botId) || rt.botOf(botId) === undefined
  const stopError = (botId) => new Error(disposing && !dropped.has(botId) && rt.botOf(botId) !== undefined ? 'DS Bot is stopping.' : 'Unknown Bot')

  // Wait until every targeted flight has left. A call still inside resolveAgent
  // has no `done` yet; yielding lets it notice disposal and drop the slot.
  async function drain(ids) {
    const left = () => (ids === undefined ? [...flights.keys()] : ids.filter(id => flights.has(id)))
    for (;;) {
      const idsLeft = left()
      if (idsLeft.length === 0) return
      const waiting = idsLeft.map(id => flights.get(id)?.done).filter(Boolean)
      if (waiting.length > 0) {
        await Promise.allSettled(waiting)
        continue
      }
      await new Promise(resolve => { setTimeout(resolve, 0) })
    }
  }

  // Whether the chat and entry still belong to a live Bot (ignoring plugin unload).
  function present(botId, chat, entry) {
    if (dropped.has(botId) || rt.botOf(botId) === undefined) return false
    const list = chats.get(botId)
    return list !== undefined && list.includes(chat) && (chat.entries ?? []).includes(entry)
  }

  // The entry is gone when its Bot was deleted, this host is unloading, or the
  // chat itself was closed.
  function alive(botId, chat, entry) {
    return !disposing && present(botId, chat, entry)
  }

  // Only the first writer wins. Cancel sets 'cancelled' before it aborts.
  function settle(botId, chat, entry, patch) {
    if (entry.status !== 'answering' || !alive(botId, chat, entry)) return false
    Object.assign(entry, patch, { finishedAt: Date.now() })
    chat.updatedAt = entry.finishedAt
    return true
  }

  async function complete(botId, chat, entry, snapshot, signal) {
    const extra = pairsOf(chat, entry, snapshot.header?.config)
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
        const result = await callAside(ctx, rt, snapshot, { extra, question: entry.question, promptFor, kind: 'side', retry: attempt === 1, signal })
        if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
        if (result.failed !== undefined) {
          // Cancel already left this entry, and the check above returned. A provider
          // that stops on its own still fails it, so it does not stay 'answering'.
          if (settle(botId, chat, entry, { status: 'failed', error: result.failed, answer: '' })) await persist(botId)
          return
        }
        if (result.cutOff) {
          const answer = result.text ?? ''
          if (settle(botId, chat, entry, { status: 'failed', error: ASIDE_LIMIT, answer, finish: 'max-tokens' })) await persist(botId)
          return
        }
        if (result.toolCalls) {
          if (attempt === 0) continue
          if (settle(botId, chat, entry, { status: 'failed', error: TOOL_ERROR, answer: '' })) await persist(botId)
          return
        }
        if (result.text === '') {
          if (settle(botId, chat, entry, { status: 'failed', error: EMPTY_ERROR, answer: '' })) await persist(botId)
          return
        }
        if (settle(botId, chat, entry, { status: 'done', answer: result.text })) await persist(botId)
        return
      }
    } catch (error) {
      if (signal.aborted || entry.status !== 'answering' || !alive(botId, chat, entry)) return
      const message = error?.message ?? String(error)
      rt.warn('ds-bot: side for %s failed: %s', botId, message)
      if (settle(botId, chat, entry, { status: 'failed', error: message, answer: '' })) await persist(botId)
    }
  }

  const newChat = (botId, sessionId) => ({
    id: randomUUID(),
    botId,
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    entries: [],
  })

  function assertSideList(botId, list, sessionId) {
    if (rt.isClearingBot?.(botId) === true || !Array.isArray(list) || chats.get(botId) !== list) {
      throw Object.assign(new Error('This chat is being cleared. Try again after it finishes.'), { code: 'bot/busy' })
    }
    if (typeof rt.chatOf === 'function' && rt.chatOf(botId) !== sessionId) {
      throw Object.assign(new Error('This chat changed while the side question was being prepared. Try again.'), { code: 'bot/stale' })
    }
  }

  async function sideNew({ sessionId: raw }) {
    const { sessionId, botId } = locatePrivate(rt, raw, GROUP_REFUSAL)
    if (rt.isClearingBot?.(botId) === true) throw Object.assign(new Error('This chat is being cleared. Try again after it finishes.'), { code: 'bot/busy' })
    const list = await readBot(botId)
    if (rt.isClearingBot?.(botId) === true || !Array.isArray(list) || chats.get(botId) !== list) {
      throw Object.assign(new Error('This chat is being cleared. Try again after it finishes.'), { code: 'bot/busy' })
    }
    // The read can await while a clear retires this Session: bind the new chat only to
    // the Session that is still current (matching sideAsk).
    assertSideList(botId, list, sessionId)
    const chat = newChat(botId, sessionId)
    list.push(chat)
    try {
      await persist(botId)
      assertSideList(botId, list, sessionId)
    } catch (error) {
      const index = list.indexOf(chat)
      if (index !== -1) list.splice(index, 1)
      if (chats.get(botId) === list) await writeBot(botId).catch(() => {})
      throw error
    }
    return { chatId: chat.id }
  }

  async function sideAsk({ sessionId: raw, chatId, recent, text }) {
    const question = typeof text === 'string' ? text : ''
    if (question.trim() === '') throw Object.assign(new Error('Write a question.'), { code: 'bot/invalid' })
    const { sessionId, botId } = locatePrivate(rt, raw, GROUP_REFUSAL)
    if (rt.isClearingBot?.(botId) === true) throw Object.assign(new Error('This chat is being cleared. Try again after it finishes.'), { code: 'bot/busy' })
    const list = await readBot(botId)
    assertSideList(botId, list, sessionId)
    const retired = retiredSessionsOf(botId)
    let chat
    if (typeof chatId === 'string' && chatId !== '') {
      chat = list.find(item => item.id === chatId)
      if (chat === undefined) throw new Error(CHAT_ERROR)
      // A chat restored from a failed clear while its Session is retired (including a
      // legacy chat without a bound Session) must not take new entries: the retry will
      // remove it again.
      if (isRetiredSideChat(chat, retired)) throw new Error(CHAT_ERROR)
      if (answering(chat)) throw new Error(BUSY_ERROR)
    } else if (recent === true) {
      // `/side` reuses the freshest chat bound to a live Session whose last entry is
      // not still answering; restored retired (or legacy unbound) chats are skipped.
      chat = [...list]
        .filter(item => typeof item?.sessionId === 'string' && item.sessionId !== '' && !retired.has(item.sessionId)
          && item.entries?.at(-1)?.status !== 'answering')
        .sort((a, b) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0))[0]
    }
    const id = randomUUID()
    const controller = new AbortController()
    track(id, botId, controller)
    let started = false
    let created = false
    try {
      const projections = ctx.get?.('sessionProjections')
      const inspected = rt.inspectSession !== undefined
        ? await rt.inspectSession(sessionId, session => snapshotOf(session, projections))
        : undefined
      const snapshot = inspected?.ok
        ? inspected.value
        : snapshotOf((await rt.resolveAgent(sessionId)).session, projections)
      if (abandoned(botId)) throw stopError(botId)
      // The inspection can await while the chat is being cleared: bail before touching
      // the list or disk, or a dead answering entry gets written back.
      assertSideList(botId, list, sessionId)
      const route = snapshot.header?.config
      if (!route?.provider || !route?.model) throw new Error('This Bot has not called a model yet. Send a normal message first.')
      if (chat === undefined) {
        chat = newChat(botId, sessionId)
        list.push(chat)
        created = true
      }
      // `recent` only skips an answering last entry; a stale answering entry
      // anywhere else still holds the chat for one question at a time.
      if (answering(chat)) throw new Error(BUSY_ERROR)
      const entry = { id, question, answer: '', status: 'answering', createdAt: Date.now() }
      chat.entries.push(entry)
      chat.updatedAt = entry.createdAt
      await persist(botId)
      assertSideList(botId, list, sessionId)
      // Unload keeps the saved entry for the next owner. Deletion already removed it.
      if (abandoned(botId) || !alive(botId, chat, entry)) {
        if (disposing && present(botId, chat, entry)) return { chatId: chat.id, entryId: id }
        throw new Error('Unknown Bot')
      }
      const done = complete(botId, chat, entry, snapshot, controller.signal).finally(() => untrack(id))
      const flight = flights.get(id)
      if (flight !== undefined) flight.done = done
      started = true
      return { chatId: chat.id, entryId: id }
    } catch (error) {
      if (chat !== undefined && (chat.entries ?? []).some(entry => entry?.id === id)) {
        chat.entries = chat.entries.filter(entry => entry?.id !== id)
        if (created && chat.entries.length === 0) {
          const index = list.indexOf(chat)
          if (index !== -1) list.splice(index, 1)
        }
        await writeBot(botId).catch(() => {})
      }
      throw error
    } finally {
      if (!started) untrack(id)
    }
  }

  async function sideCancel({ chatId, entryId }) {
    for (const [botId, list] of chats) {
      const chat = list.find(item => item?.id === chatId)
      if (chat === undefined) continue
      const entry = (chat.entries ?? []).find(item => item?.id === entryId)
      if (entry === undefined) throw new Error(ENTRY_ERROR)
      if (entry.status !== 'answering') return { answering: false }
      entry.status = 'cancelled'
      entry.finishedAt = Date.now()
      chat.updatedAt = entry.finishedAt
      flights.get(entryId)?.controller.abort()
      await persist(botId)
      return { answering: true }
    }
    throw new Error(CHAT_ERROR)
  }

  // Closing a chat drops it whole: any call in it aborts, then the chat leaves
  // the file. A chat another host already removed is a no-op.
  async function sideClose({ chatId }) {
    for (const [botId, list] of chats) {
      const index = list.findIndex(item => item?.id === chatId)
      if (index === -1) continue
      const chat = list[index]
      closedChats.add(chat)
      const ids = (chat.entries ?? []).filter(entry => entry?.status === 'answering').map(entry => entry.id)
      for (const id of ids) flights.get(id)?.controller.abort()
      await drain(ids)
      const current = chats.get(botId)
      if (current !== undefined && current.includes(chat)) {
        const index = current.indexOf(chat)
        if (index !== -1) current.splice(index, 1)
        await persist(botId)
      }
      return {}
    }
    const claimed = claimedChats.get(chatId)
    if (claimed !== undefined) {
      // A scoped clear already spliced it out and may restore it on failure; remember
      // the close so that restore skips it.
      closedChats.add(claimed)
      return {}
    }
    return {}
  }

  // Plugin unload. The entry stays 'answering'; the next owning host records the restart.
  async function sideDispose() {
    disposing = true
    offLoad?.()
    offRefresh?.()
    offBotDelete?.()
    for (const flight of flights.values()) flight.controller.abort()
    await drain()
    await writing
  }

  // Clears the Bot's chats before the roster save, and waits out calls that
  // would otherwise finish into the deleted team.
  async function dropBot(botId) {
    dropped.add(botId)
    chats.delete(botId)
    reading.delete(botId)
    const ids = [...(byBot.get(botId) ?? [])]
    for (const id of ids) flights.get(id)?.controller.abort()
    await drain(ids)
    if (sideDir !== undefined && writes()) await rm(botFile(botId), { force: true }).catch(error => rt.warn('ds-bot: side chats of %s not removed: %s', botId, error))
  }

  // Stops the Bot's side chats and removes their saved answers when its chat history
  // is cleared. With `sessionIds`, only chats of those parts are removed (chats saved
  // before a part recorded its Session have no `sessionId` and count as old), so a
  // late replay after the user started a fresh chat leaves its chats alone.
  async function clearBotSideChats(botId, sessionIds) {
    const targets = new Set((Array.isArray(sessionIds) ? sessionIds : []).filter(id => typeof id === 'string' && id !== ''))
    if (targets.size === 0) {
      const ids = [...(byBot.get(botId) ?? [])]
      for (const id of ids) flights.get(id)?.controller.abort()
      await drain(ids)
      const pendingRead = reading.get(botId)
      if (pendingRead !== undefined) await pendingRead.catch(() => {})
      chats.delete(botId)
      await writing.catch(() => {})
      if (sideDir !== undefined && writes()) {
        try {
          await rm(botFile(botId), { force: true })
        } catch (error) {
          rt.warn('ds-bot: side chats of %s not removed: %s', botId, error)
          chats.set(botId, [])
          try {
            await writeBot(botId)
          } catch (writeError) {
            rt.warn('ds-bot: side chats of %s not saved: %s', botId, writeError)
            // Do not cache an empty list the disk does not match; a later retry must
            // still see the saved chats.
            chats.delete(botId)
            return false
          }
          chats.delete(botId)
        }
      }
      return true
    }
    const pendingRead = reading.get(botId)
    if (pendingRead !== undefined) await pendingRead.catch(() => {})
    let list = chats.get(botId)
    if (list === undefined) {
      if (rt.isClearingBot?.(botId) === true && sideDir !== undefined) {
        // The Bot's clear holds isClearingBot, which makes readBot() return an empty
        // list; read the saved file directly so the on-disk chats are still filtered.
        list = await readBotFile(botId)
        // Match readBot's restart recovery before this list is cached and written.
        if (writes()) recoverStaleAnswering(list)
      } else {
        // Deferred replay after the clear finished: go through readBot so concurrent
        // sideNew/sideAsk share the same cached list and this load is registered.
        list = await readBot(botId)
      }
    }
    if (!Array.isArray(list)) return true
    const isClearedChat = chat => typeof chat?.sessionId !== 'string' || chat.sessionId === '' || targets.has(chat.sessionId)
    const scanList = candidate => {
      const found = []
      for (const chat of candidate) {
        if (isClearedChat(chat)) found.push({ chat, index: candidate.indexOf(chat) })
      }
      return found
    }
    const removedEntries = scanList(list)
    if (removedEntries.length === 0 && sideDir !== undefined && writes()) {
      // The cached list can miss chats still on disk (a failed sideClose write or an
      // earlier failed scoped clear): check the saved file when the cache has no chat
      // to remove for these targets.
      const diskList = await readBotFile(botId)
      const diskRemoved = diskList.filter(isClearedChat)
      if (diskRemoved.length > 0) {
        if (writes()) recoverStaleAnswering(diskList)
        // A concurrent sideNew/sideAsk may have added a fresh chat to the shared cached
        // list while the file was read: keep that live list instead of replacing it
        // with the stale disk copy. The write below persists the live chats without
        // the disk-only cleared chats.
        const live = chats.get(botId)
        if (Array.isArray(live) && live !== list) {
          list = live
          removedEntries.push(...scanList(list))
        }
        if (removedEntries.length === 0) {
          for (const chat of diskRemoved) removedEntries.push({ chat, index: -1 })
        }
      }
    }
    if (removedEntries.length === 0) return true
    const removed = removedEntries.map(entry => entry.chat)
    const removedIds = new Set()
    for (const chat of removed) for (const entry of chat.entries ?? []) if (entry?.id !== undefined) removedIds.add(entry.id)
    for (const id of removedIds) flights.get(id)?.controller.abort()
    await drain([...removedIds])
    // Remove in place so a sideNew/sideAsk still holding this list keeps its reference:
    // it neither fails as busy nor leaves a ghost chat or entry written to disk.
    const removedByThis = new Set()
    for (const chat of removed) {
      const index = list.indexOf(chat)
      if (index !== -1) {
        list.splice(index, 1)
        removedByThis.add(chat)
        if (typeof chat?.id === 'string' && chat.id !== '') claimedChats.set(chat.id, chat)
      }
    }
    const releaseClaims = () => {
      for (const chat of removed) {
        if (typeof chat?.id === 'string' && claimedChats.get(chat.id) === chat) claimedChats.delete(chat.id)
      }
    }
    chats.set(botId, list)
    await writing.catch(() => {})
    // A failed write or delete puts the chats this call removed back in memory so a retry
    // sees them again; a chat a concurrent sideClose closed or removed stays gone.
    const restoreRemoved = () => {
      for (let index = removedEntries.length - 1; index >= 0; index -= 1) {
        const { chat, index: at } = removedEntries[index]
        if (!removedByThis.has(chat) || list.includes(chat) || closedChats.has(chat)) continue
        list.splice(Math.min(at, list.length), 0, chat)
      }
      chats.set(botId, list)
      releaseClaims()
    }
    if (list.length > 0) {
      try {
        await writeBot(botId)
        releaseClaims()
        return true
      } catch (error) {
        rt.warn('ds-bot: side chats of %s not saved: %s', botId, error)
        restoreRemoved()
        return false
      }
    }
    if (sideDir !== undefined && writes()) {
      // Serialize the delete with side-chat writes and re-check the live list inside the
      // queue: a concurrent sideNew/sideAsk may have added a fresh chat meanwhile.
      const run = writing.then(async () => {
        if (!writes() || dropped.has(botId) || rt.botOf(botId) === undefined) return
        if (chats.get(botId) !== list || list.length > 0) return
        await rm(botFile(botId), { force: true })
      })
      writing = run.catch(() => {})
      try {
        await run
      } catch (error) {
        rt.warn('ds-bot: side chats of %s not removed: %s', botId, error)
        // The whole list is gone from memory: overwrite the file even when scoped so
        // the old chats cannot come back on the next load.
        try {
          await writeBot(botId)
        } catch (writeError) {
          rt.warn('ds-bot: side chats of %s not saved: %s', botId, writeError)
          restoreRemoved()
          return false
        }
      }
    }
    releaseClaims()
    return true
  }

  // Channel can be installed without the roster (the thinking route test).
  const offBotDelete = rt.onBotDelete?.(dropBot)

  const sideJoin = id => flights.get(id)?.done ?? Promise.resolve()

  Object.assign(rt, { sideNew, sideAsk, sideCancel, sideClose, sideJoin, sideDispose, sideView, clearBotSideChats })
}
