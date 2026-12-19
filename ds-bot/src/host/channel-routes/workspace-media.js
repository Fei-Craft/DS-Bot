// Channel routes for appearance, avatar library, folders, updates, browser control, and aside/side chats.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { failError } from '../errors.js'
import { handoffReply } from '../parts.js'
import { threadCurrentOfPart } from '../threads.js'

export function registerWorkspaceMediaRoutes(register, rt) {
  const { ctx } = rt

  register('appearance', {
    'background-add': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.backgroundAdd(body.image)
      },
    },
    'background-picture': {
      readOnly: true,
      handler: async ({ body }) => rt.backgroundPicture(body.id),
    },
    'set-chat-background': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.setChatBackground(body)
      },
    },
  })

  register('avatar-library', {
    'avatar-library': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return rt.avatarLibraryView({ offset: body.offset, limit: body.limit })
      },
    },
    'avatar-import': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : [])
      },
    },
    'avatar-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.avatarLibraryDelete(String(body.id ?? ''))
      },
    },
  })

  register('folders', {
    ...Object.fromEntries(['folders', 'folder-pick', 'folder-list', 'folder-mkdir'].map(endpoint => [
      endpoint,
      {
        readOnly: false,
        handler: async ({ body, signal }) => {
          await rt.load()
          return rt.folderEndpoint(endpoint, body, signal)
        },
      },
    ])),
    'team-workspace': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return { team: await rt.setTeamWorkspace(String(body.path ?? '')) }
      },
    },
  })

  register('updates', {
    'update-check': {
      readOnly: true,
      handler: async ({ body }) => {
        const fresh = body.fresh === true
        return { ...(await rt.updateCheck({ fresh })), dsh: (await rt.dshUpdateCheck?.({ fresh })) ?? null }
      },
    },
    'update-install': {
      readOnly: true,
      handler: () => rt.updateStart(),
    },
    'release-notes-claim': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        if (remote) throw failError('Release notes can only be claimed on this computer', 'bot/refused')
        return rt.claimReleaseNotes(body.version)
      },
    },
    'dsh-update-install': {
      readOnly: true,
      handler: () => rt.dshUpdateStart?.(),
    },
    'repo-stars': {
      readOnly: true,
      handler: async () => rt.repoStars(),
    },
  })

  register('browser', {
    'browser-frame': {
      readOnly: true,
      handler: async ({ body }) => {
        if (rt.browserFrame === undefined && rt.browserChannel === undefined) throw failError('Bot browsers are off on this host', 'bot/browser-off')
        const frame = typeof rt.browserFrame === 'function' ? await rt.browserFrame(String(body.botId ?? '')) : undefined
        if (frame === undefined) throw failError('This Bot has no open browser', 'bot/not-found')
        return frame
      },
    },
    'browser-wait': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        if (rt.browserChannel === undefined) throw failError('Bot browsers are off on this host', 'bot/browser-off')
        const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : ''
        if (clientId === '') throw failError('A browser poll needs a clientId', 'bot/invalid')
        await rt.load()
        const requests = await rt.browserChannel.wait(clientId, rt.browserOpen(body.open), signal)
        return { requests, holds: rt.browserChannel.holdSnapshot() }
      },
    },
    'browser-result': {
      readOnly: true,
      handler: ({ body }) => {
        if (rt.browserChannel === undefined) throw failError('Bot browsers are off on this host', 'bot/browser-off')
        return rt.browserChannel.result(body)
      },
    },
    'browser-takeover': {
      readOnly: false,
      handler: async ({ body }) => {
        if (rt.browserChannel === undefined) throw failError('Bot browsers are off on this host', 'bot/browser-off')
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw failError('Unknown Bot', 'bot/not-found')
        const asked = rt.browserChannel.holdOf(botId)
        rt.browserChannel.setHold(botId, asked?.callId !== undefined
          ? { by: 'user', reason: asked.reason, note: asked.note, callId: asked.callId, ...(typeof asked.rootCallId === 'string' && asked.rootCallId !== '' ? { rootCallId: asked.rootCallId } : {}), ...(Number.isFinite(asked.at) ? { at: asked.at } : {}), ...(asked.sessionId !== undefined ? { sessionId: asked.sessionId } : {}) }
          : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.' })
        return true
      },
    },
    'browser-give-back': {
      readOnly: false,
      handler: async ({ body }) => {
        if (rt.browserChannel === undefined) throw failError('Bot browsers are off on this host', 'bot/browser-off')
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw failError('Unknown Bot', 'bot/not-found')
        if (body.outcome !== undefined && !['done', 'skip', 'returned'].includes(body.outcome)) throw failError('Nothing to send', 'bot/invalid')
        const hold = rt.browserChannel.holdOf(botId)
        if (hold === null) throw failError('This browser is not held', 'bot/forbidden')
        if (body.callId !== undefined && body.callId !== hold.callId) throw failError('This handoff is no longer open', 'bot/stale')
        rt.browserChannel.setHold(botId, null)
        if (hold.callId === undefined) return true
        try {
          const sessionId = threadCurrentOfPart(rt.botOf(botId), hold.sessionId) ?? rt.chatOf(botId)
          const reply = handoffReply(hold, body.outcome)
          await rt.ensureCapabilities(sessionId, { visible: true })
          const agent = await rt.resolveAgent(sessionId)
          agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source }))
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          if (rt.browserChannel.holdOf(botId) === null) rt.browserChannel.setHold(botId, hold)
          throw error
        }
        return true
      },
    },
    'browser-stop': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        if (!rt.botOf(botId)) throw failError('Unknown Bot', 'bot/not-found')
        const sessionId = rt.chatOf(botId)
        if (sessionId) {
          const turn = rt.live.get(sessionId)?.turn
          const running = turn !== undefined && turn !== rt.effortReplayTurn?.(sessionId)
          const stoppedReplay = rt.cancelEffortReplay?.(sessionId)
          if (running) {
            const agent = await rt.resolveAgent(sessionId)
            agent.cancel({ kind: 'user' })
          }
          await stoppedReplay
        }
        for (const room of Object.values(rt.state.rooms ?? {})) {
          if (room.members?.includes(botId)) await rt.stopMemberWork?.(room.id, botId)
        }
        rt.browserChannel?.setHold(botId, { by: 'user', reason: 'stopped', note: 'The user is controlling this browser.' })
        return true
      },
    },
  })

  register('aside', {
    'btw-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.cardId !== 'string' || body.cardId === '') throw failError('Nothing to delete', 'bot/invalid')
        await rt.load()
        return rt.btwDelete({ sessionId: body.sessionId, cardId: body.cardId })
      },
    },
    'side-new': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw failError('Nothing to open', 'bot/invalid')
        await rt.load()
        return rt.sideNew({ sessionId: body.sessionId })
      },
    },
    'side-ask': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw failError('Nothing to ask', 'bot/invalid')
        if (body.chatId !== undefined && typeof body.chatId !== 'string') throw failError('Nothing to ask', 'bot/invalid')
        if (String(body.text ?? '').trim() === '') throw failError('Write a question.', 'bot/invalid')
        await rt.load()
        return rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) })
      },
    },
    'side-cancel': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') throw failError('Nothing to cancel', 'bot/invalid')
        await rt.load()
        return rt.sideCancel({ chatId: body.chatId, entryId: body.entryId })
      },
    },
    'side-close': {
      readOnly: false,
      handler: async ({ body }) => {
        if (typeof body.chatId !== 'string' || body.chatId === '') throw failError('Nothing to close', 'bot/invalid')
        await rt.load()
        return rt.sideClose({ chatId: body.chatId })
      },
    },
  })
}
