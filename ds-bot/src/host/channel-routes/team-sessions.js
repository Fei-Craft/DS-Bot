// Channel routes for roster, agents, group chats, tasks, work control, and chat history.
import { listClassicSubagents, readClassicTrace } from '../classic-session.js'
import { failError } from '../errors.js'
import { windowError } from '../session-follow.js'

const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']
const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)

export function registerTeamSessionRoutes(register, rt, ctx, { view, runStatsValues }) {
  const { state } = rt

  register('roster', {
    'create-bot': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.bootstrap()
        return rt.createBot({
          name: body.name,
          role: body.role,
          color: body.color,
          instructions: body.instructions,
          brief: body.brief,
          avatar: body.avatar,
          model: body.model,
          effort: body.effort,
          workDir: body.workDir,
          extraDirs: body.extraDirs,
          agentPreset: body.agentPreset,
          section: body.section,
          sectionId: body.sectionId,
        })
      },
    },
    'update-bot': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.updateBot(body.id, body)
      },
    },
    'duplicate-bot': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.duplicateBot(body.id)
      },
    },
    'delete-bot': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteBot(body.id)
        return view()
      },
    },
    'private-release': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.releaseArchive(String(body.id ?? ''))
        return view()
      },
    },
    'set-main': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.setMain(body.id, body.main !== false, {
          primary: body.primary === true,
          replace: typeof body.replace === 'string' ? body.replace : undefined,
        })
        return view()
      },
    },
    'create-room': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const room = await rt.createRoom({
          members: Array.isArray(body.members) ? body.members : [],
          name: body.name,
          avatar: body.avatar,
          section: body.section,
          sectionId: body.sectionId,
          ...(typeof body.admin === 'string' ? { admin: body.admin } : {}),
        })
        if (body.greet === true) {
          await rt.greetRoom(room.id).catch(error => rt.warn('ds-bot: greeting in %s failed: %s', room.name, error))
        }
        return room
      },
    },
    'update-room': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const { room, changes } = await rt.updateRoom(body.id, {
          name: body.name,
          avatar: body.avatar,
          notice: body.notice,
          mode: body.mode,
          admin: body.admin,
          members: Array.isArray(body.members) ? body.members : undefined,
          add: Array.isArray(body.add) ? body.add : undefined,
          remove: Array.isArray(body.remove) ? body.remove : undefined,
          workDir: body.workDir,
          extraDirs: body.extraDirs,
          permission: body.permission,
          section: body.section,
          sectionId: body.sectionId,
        })
        return { room: view().rooms.find(entry => entry.id === room.id), changes }
      },
    },
    'delete-room': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteRoom(body.id)
        return view()
      },
    },
    // The user ticks, removes, or clears completed shared to-dos in the group's
    // details; members read and change the same list with the group_todo tool.
    'room-todo': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(String(body.roomId ?? ''))
        if (room === undefined) throw failError('Unknown group chat', 'room/not-found')
        if (body.action === 'clear') {
          const removed = await rt.clearDoneRoomTodos(room.id)
          return { removed: removed.length, todos: room.todos ?? [] }
        }
        if (body.action === 'remove') {
          const item = await rt.removeRoomTodo(room.id, String(body.id ?? ''))
          return { item, todos: room.todos ?? [] }
        }
        const item = await rt.setRoomTodoDone(room.id, String(body.id ?? ''), typeof body.done === 'boolean' ? body.done : undefined)
        return { item, todos: room.todos ?? [] }
      },
    },
    'set-flags': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.setFlags(body.id, body)
      },
    },
    'section-save': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const saved = await rt.saveSection(body)
        if (body.withRevision !== true) return saved
        // Read the current section and revision together: a concurrent save may have won.
        const section = state.sections?.find(entry => entry.id === saved.id)
        return { section: section ? { ...section } : null, revision: state.revision }
      },
    },
    'section-order': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.reorderSections(body.ids)
        return view()
      },
    },
    'section-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteSection(body.id)
        return view()
      },
    },
  })

  register('agents', {
    'add-agent': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.addAgent(body.agentPreset)
      },
    },
    'agent-chat': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.agentPage(String(body.agentId ?? ''), body.cursor ?? undefined, body.steps === true)
      },
    },
    'agent-session': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return { sessionId: await rt.createAgentSession(body.agentId, body.workspaceId, body.agentPreset, body.workDir) }
      },
    },
    'agent-adopt': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return { sessionId: await rt.adoptAgentSession(body.agentId, body.sessionId) }
      },
    },
    'agent-archive': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.archiveAgentSession(body.agentId, body.sessionId)
        return true
      },
    },
    'agent-rename': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.renameAgentSession(body.agentId, body.sessionId, body.title)
        return true
      },
    },
    'session-fork': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.forkAgentSession(
          String(body.sessionId ?? ''),
          Number.isSafeInteger(body.atSeq) ? { atSeq: body.atSeq } : {},
        )
      },
    },
    'remove-agent': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.removeAgent(body.agentId)
        return view()
      },
    },
  })

  register('groups', {
    'room-progress': {
      readOnly: true,
      handler: ({ body }) => {
        // Any part id of the group's own Session means the group itself.
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        return [...rt.roomProgress.entries()]
          .filter(([, entry]) => entry.roomId === (room?.id ?? body.roomId))
          .map(([callId, entry]) => ({
            callId,
            replies: rt.groupRows(entry.roomId, entry.from, undefined, entry.anchor),
            speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id),
          }))
      },
    },
    // Search a group's messages, newest first, each hit with its neighbours.
    // `before` (a seq) or `offset` continues into older hits.
    'group-search': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        if (room === undefined) throw failError('Unknown group chat', 'bot/not-found')
        return rt.groupSearch(room.id, body.query, { before: body.before, offset: body.offset })
      },
    },
    // The rows a settled round of a group chat shows, from its book.
    'group-rows': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        const from = Number(body.from)
        const to = body.to === undefined ? undefined : Number(body.to)
        if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) {
          return { rows: [], open: false, speaking: [] }
        }
        const rowsView = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined)
        // The newest call's rows grow while the group works; who is answering shows under them.
        const active = rowsView.open && rt.roomActive(room.id)
        const speaking = active
          ? [...rt.roomProgress.values()]
            .filter(round => round.roomId === room.id)
            .flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id))
          : []
        return { ...rowsView, active, speaking }
      },
    },
    'group-relay-replies': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.groupRelayReplies(body.sessionId, body.preview)
      },
    },
    // Stopping parks the active goal synchronously at stop entry (inside stopMemberWork /
    // stopRoomWork) so partial failures still park it, while post-stop messages are never overwritten.
    'stop-member-work': {
      readOnly: false,
      handler: async ({ body }) => rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')),
    },
    'stop-room-work': {
      readOnly: false,
      handler: async ({ body }) => rt.stopRoomWork(String(body.roomId ?? '')),
    },
    'goal-draft': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
        if (result.error !== undefined) throw failError(result.error, result.code ?? 'bot/refused')
        return view()
      },
    },
    'goal-control': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const result = await rt.goalControl(String(body.roomId ?? ''), body)
        if (result.error !== undefined) throw failError(result.error, result.code ?? 'bot/refused')
        return view()
      },
    },
  })

  register('tasks', {
    // The task board's two panel actions. A note the user adds is kept on the task
    // and posted into the group as the user's own message that calls its owner, so
    // the Bot acts on it where the work runs, as if the user had typed it there.
    'task-note': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const roomId = String(body.roomId ?? '')
        const result = rt.taskNote(roomId, String(body.id ?? ''), body.text)
        if (result.error !== undefined) throw failError(result.error, 'bot/refused')
        const bot = rt.botOf(result.task.botId)
        const room = rt.roomOf(roomId)
        await rt.save()
        if (bot !== undefined && room?.members.includes(bot.id)) {
          await rt.sendUser({
            sessionId: roomId,
            content: [{ type: 'text', text: `@${bot.name} ${result.task.notes.at(-1).text}` }],
          })
        }
        return view()
      },
    },
    'task-cancel': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const result = rt.taskCancel(String(body.roomId ?? ''), String(body.id ?? ''))
        if (result.error !== undefined) throw failError(result.error, 'bot/refused')
        await rt.save()
        return view()
      },
    },
    'bot-move-to-background': {
      readOnly: false,
      handler: () => {
        throw failError('Moving a live turn to a background task has been retired. Queue your message or delegate to another Bot.', 'bot/unsupported')
      },
    },
    'bot-steer-queue': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
        const botId = sessionId === undefined ? undefined : rt.chatOwners.get(sessionId)
        if (sessionId === undefined || botId === undefined
          || (typeof rt.chatOf === 'function' && rt.chatOf(botId) !== sessionId)
          || rt.groupOwners.has(sessionId) || rt.taskOwners?.has(sessionId)) {
          throw failError('Unknown Bot session', 'bot/not-found')
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string' && id !== '') : undefined
        return rt.steerQueued?.(sessionId, ids) ?? { steered: 0 }
      },
    },
    'bot-stop-task': {
      readOnly: false,
      handler: () => {
        throw failError('Per-Bot background task sessions were retired (#2808).', 'bot/unsupported')
      },
    },
    'bot-task-send': {
      readOnly: false,
      handler: () => {
        throw failError('Per-Bot background task sessions were retired (#2808).', 'bot/unsupported')
      },
    },
    'bot-task-read': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw failError('Unknown Bot', 'bot/not-found')
        return rt.taskPage(bot.id, String(body.taskId ?? ''), body.cursor, body.steps === true)
      },
    },
  })

  register('work-control', {
    // Give up one wait for a hand-off that will not come back: only that sub-work
    // closes, with an explicit result for the work above it.
    'abandon-work': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (rt.abandonWork?.(String(body.id ?? '')) !== true) throw failError('That wait is no longer open', 'bot/stale')
        return true
      },
    },
    'resume-work': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.resumePausedWork?.(body.id.trim()) !== true) {
          throw failError('That paused work is no longer open', 'bot/stale')
        }
        return true
      },
    },
    'cancel-work': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.cancelWorkByUser?.(body.id.trim(), typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined) !== true) {
          throw failError('That work is no longer open', 'bot/stale')
        }
        return true
      },
    },
    'resume-room-pause': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.roomId !== 'string' || body.roomId.trim() === '' || await rt.resumeRoomPause?.(body.roomId.trim()) !== true) {
          throw failError('That group is not paused', 'bot/stale')
        }
        return true
      },
    },
    // The repair card's Retry, once the user fixed what failed the Bot's turn.
    resume: {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const ro = rt.readOnly?.()
        if (ro !== undefined) throw failError(ro, 'bot/read-only')
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw failError('Unknown Bot', 'bot/not-found')
        await rt.resumeBot(bot, {
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
        })
        return true
      },
    },
    'approval-answer': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (body.choice === 'always') {
          if (remote) throw failError('Always allow is available on the computer', 'bot/refused')
          const ro = rt.readOnly()
          if (ro !== undefined) throw failError(ro, 'bot/read-only')
        }
        await rt.answerApproval(body.id, body.choice)
        return true
      },
    },
    'stop-chat': {
      readOnly: false,
      handler: async ({ body }) => rt.stopChat(String(body.botId ?? '')),
    },
    'stop-agent': {
      readOnly: false,
      handler: async ({ body }) => rt.stopAgent(
        String(body.agentId ?? ''),
        typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined,
      ),
    },
    'stop-subagent': {
      readOnly: false,
      handler: async ({ body }) => rt.stopSubagent(
        String(body.sessionId ?? ''),
        typeof body.parentSessionId === 'string' && body.parentSessionId !== '' ? body.parentSessionId : undefined,
      ),
    },
    // Whether a turn's change review can still be opened: the Host serves a turn's
    // summary until its Session is disposed.
    'changes-check': {
      readOnly: true,
      handler: ({ body }) => rt.changesAvailable?.(String(body.sessionId ?? ''), Number(body.seq)) === true,
    },
  })

  const readClassic = async (kind, body, signal) => {
    const deadline = AbortSignal.timeout(30_000)
    const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    try {
      return await (kind === 'session-trace'
        ? readClassicTrace(rt, body, readSignal)
        : listClassicSubagents(rt, body.sessionId, readSignal))
    } catch (error) {
      if (readSignal.aborted) throw failError('The Classic session read was cancelled or timed out', 'bot/unavailable')
      if (error?.code === 'SESSION_QUERY_CORRUPT_SESSION' || error?.code === 'SESSION_QUERY_SOURCE_CONFLICT') {
        throw failError('The Classic session journal could not be read', 'bot/unavailable')
      }
      throw windowError(error)
    }
  }

  register('chat-history', {
    exchange: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.exchangesOf(body.a, body.b)
      },
    },
    'exchange-text': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const hasPair = body.a !== undefined && body.b !== undefined
        const entry = (hasPair ? rt.exchangeOf(body.id, body.a, body.b) : rt.exchangeById?.(body.id))
          ?? state.exchanges.find(item => item.id === body.id)
        if (entry === undefined) throw failError('This message is no longer kept', 'bot/stale')
        return rt.exchangeText(entry)
      },
    },
    // A long Bot post's file (attachLong), for the group chat's "Show all".
    'file-text': {
      readOnly: true,
      handler: async ({ body }) => {
        if (typeof body.file?.attachmentId !== 'string') throw failError('No file named', 'bot/invalid')
        await rt.load()
        await rt.loadSecrets()
        const read = await rt.fileText(body.file, undefined, rt.roomFileTextMask())
        if (read === undefined) throw failError('This file cannot be read here', 'bot/unavailable')
        return read
      },
    },
    earlier: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.earlierPage(String(body.sessionId ?? ''), body.cursor ?? undefined, body.deliverables === true)
      },
    },
    'session-trace': {
      readOnly: true,
      handler: async ({ body, signal }) => readClassic('session-trace', body, signal),
    },
    'session-subagents': {
      readOnly: true,
      handler: async ({ body, signal }) => readClassic('session-subagents', body, signal),
    },
    'session-mentions': {
      readOnly: true,
      handler: async ({ body }) => {
        const { sessionId, seqs } = body
        if (typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId)
          || !Array.isArray(seqs) || seqs.length > 64 || seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0)) {
          throw failError('Expected a Session and up to 64 message sequence numbers', 'bot/invalid')
        }
        await rt.load()
        return Object.fromEntries([...new Set(seqs)].flatMap(seq => {
          const refs = rt.sessionMentionData?.(sessionId, seq)
          return refs === undefined ? [] : [[seq, refs]]
        }))
      },
    },
    chat: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true)
      },
    },
    // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
    // status bar shows; a window without that bar shows them in the Bot's details.
    // Local CLI agents run many internal tool steps inside one DSH turn, so their
    // `assistant/message.usage` carries cumulative billed tokens; replace DSH's
    // cumulative `contextPressure` with the CLI's own per-step context occupancy.
    'run-stats': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw failError('Unknown Bot', 'bot/not-found')
        const projections = ctx.get?.('sessionProjections')
        if (projections === undefined) return null
        const sessionId = rt.chatOf(bot.id)
        const agent = await rt.resolveAgent(sessionId)
        const values = projections.snapshot(agent.session, RUN_STATS).values
        const measured = rt.contextRuntime?.measure?.(agent.session)
        const isLocal = measured?.isLocal === true
        if (values && isLocal) {
          const resolved = await rt.contextRuntime.resolveWindow(agent.session).catch(() => undefined)
          const size = (resolved?.source !== 'default' ? positiveInt(resolved?.window) : undefined) ?? positiveInt(measured.reportedWindow)
          return runStatsValues(values, {
            used: measured.workingTokens,
            size,
            stale: measured.stale,
          })
        }
        return values
      },
    },
    usage: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.usageView({ timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined })
      },
    },
    // Start a fresh part: recovery after overflow/block/repeated failures, or manual `/new-part`.
    'new-part': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : undefined
        return rt.recoverNewPart(botId, sessionId, {
          manual: body?.manual === true,
          clean: body?.clean === true,
        })
      },
    },
    // Recovery when a Bot's foreground Session is gone from the Session library (#1929).
    'recover-session': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        return rt.recoverMissingSession(botId)
      },
    },
  })
}
