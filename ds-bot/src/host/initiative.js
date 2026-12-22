// A Bot's own initiative (docs/plans/2026-12-22-bot-initiative.md).
//
// Whether something is worth doing, and what, only the model that read the chat can tell.
// So this module never looks for work. It gives a Bot the two things it cannot give itself:
//   - coming back later: `come_back` keeps one return per Bot and wakes it here when due;
//   - time nobody asked for: once the user has worked with a Bot and then left the chat
//     quiet, the Bot gets one turn of its own.
// Everything after that (another look tomorrow, or none) is the Bot's call, by `come_back`.
//
// Per Bot, in `bot.pace`:
//   userAt   when the user last wrote in its chat
//   owed     the user's work earned the Bot a turn of its own, not yet given
//   next     the return it set: { at, for, setAt, own }
//   turn     the turn this module started: { kind, own, exchangeId, at, joined, … }
// `own` marks work nobody asked for. It carries over to the returns set during it.
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { COME_BACK, OWN_TIME } from './pace.js'
import { output } from './tools.js'

export const INITIATIVE = {
  // How long the chat stays quiet before the user counts as gone.
  quietMs: 10 * 60_000,
  tickMs: 15_000,
  // A return is at least this far off, and at least this share of the time since the user
  // last wrote: a Bot left alone for a day looks a few times, not every few minutes.
  minWaitMs: 60_000,
  waitShare: 1 / 10,
  // A started turn that never showed up in the chat is given up after this long.
  lostMs: 5 * 60_000,
}

const MINUTE = 60_000
const minutes = ms => Math.max(1, Math.round(ms / MINUTE))
const span = (ms) => {
  const total = minutes(ms)
  if (total < 90) return `${total} min`
  const hours = Math.round(total / 6) / 10
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 2.4) / 10} days`
}

const NOTHING_TO_SAY = 'reply with exactly [PASS]; the user then sees nothing'

const OWN_TIME_LIMITS = [
  'Nobody asked for this, so the user must be able to undo it in one step. Leave their uncommitted changes and whatever they are in the middle of alone; put anything larger on a branch or in new files. Leave out what they turned down, put off, or are still deciding.',
  'Where the next step would reach other people or cannot be undone, prepare it completely and ask with ask_user.',
].join(' ')

export const ownTimeText = () => [
  'The user has stepped away and asked for nothing. This time is yours.',
  'Look back over this chat: what they are trying to get done, what you left unfinished or never really checked, a problem you noticed, something you said you would do, the next thing they will need anyway. What you remember may be out of date, so look at how things stand now before you decide.',
  `If one thing there is clearly worth doing, do that one, all the way: finished, checked, ready to use. ${OWN_TIME_LIMITS} Then tell them in a few lines, starting with what they now have.`,
  `If nothing clearly stands out, ${NOTHING_TO_SAY}. That is a good answer: never make up work to look busy. If something will be worth another look later (a build, a review, an answer), call come_back first.`,
].join('\n\n')

export const comeBackText = ({ for: about, setAt, own }, now = Date.now()) => [
  `${span(now - setAt)} ago you set this return: ${about}`,
  'See how things stand now, then go on from there to the finished result.',
  ...(own ? [`The user still has not asked for this. ${OWN_TIME_LIMITS}`] : []),
  `If it is still not ready, call come_back again. If there is nothing the user needs to know yet, ${NOTHING_TO_SAY}.`,
].join('\n\n')

// The shortest wait a Bot may set, for how long the user has been away.
export const shortestWait = (awayMs, { minWaitMs, waitShare } = INITIATIVE) => Math.max(minWaitMs, Math.round(Math.max(0, awayMs) * waitShare))

export function initiativeRoutes(rt) {
  return {
    'come-back-cancel': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        const bot = rt.botOf(typeof body.botId === 'string' ? body.botId : '')
        if (bot === undefined) throw Object.assign(new Error('Choose a Bot first'), { code: 'bot/invalid' })
        // `at` is the return the user saw: one the Bot set since stays.
        if (bot.pace?.next !== undefined && (body.at === undefined || bot.pace.next.at === body.at)) {
          delete bot.pace.next
          await rt.save()
        }
        return {}
      },
    },
  }
}

export function install(rt) {
  const { ctx, config, state } = rt
  const settings = { ...INITIATIVE, ...config.initiativeTimes }
  const bootAt = Date.now()
  // When each Bot's own chat last had something happen in it.
  const lastAt = new Map()
  let stopped = false

  const save = () => { void rt.save().catch(error => rt.warn('ds-bot: saving a Bot\'s pace failed: %s', error?.message ?? error)) }
  const enabled = bot => bot.initiative ?? state.prefs?.initiative !== false
  // Only the Bot's own chat with the user: a group has its goal and rounds, a task its caller.
  const ownChatOf = id => (rt.groupOwners?.has(id) || rt.taskOwners?.has(id) ? undefined : rt.botOf(rt.chatOwners?.get(id)))
  const clock = at => new Intl.DateTimeFormat('sv-SE', {
    ...(config.timeZone ? { timeZone: config.timeZone } : {}), dateStyle: 'short', timeStyle: 'short',
  }).format(at)

  const release = bot => Promise.resolve(rt.releaseOwnWork?.(bot))
    .catch(error => rt.warn('ds-bot: permission for %s not restored after its own time: %s', bot.name, error?.message ?? error))

  // The user wrote in the Bot's chat. A turn the Bot started itself is theirs from here on.
  function initiativeUserWrote(botId) {
    const bot = rt.botOf(botId)
    if (bot === undefined) return
    const now = Date.now()
    lastAt.set(botId, now)
    const pace = bot.pace ??= {}
    pace.userAt = now
    if (pace.turn === undefined || pace.turn.joined === true) return
    pace.turn.joined = true
    if (pace.turn.own !== true) return
    delete pace.turn.own
    void release(bot)
  }

  // The user comes first: what they write into a turn nobody asked for joins it at once,
  // whichever surface it came from, instead of waiting for that turn to end.
  function initiativeUserQueued(id) {
    const turn = ownChatOf(id)?.pace?.turn
    if (turn === undefined || turn.joined === true) return
    setTimeout(() => {
      if (stopped) return
      try {
        rt.steerQueued?.(id)
      } catch (error) {
        rt.warn('ds-bot: a message into %s was not brought forward: %s', id, error?.message ?? error)
      }
    }, 0).unref?.()
  }

  // `worked`: the turn used tools that do something. `userTurn`: the user wrote in it.
  function initiativeTurnEnded({ id, info, userTurn, worked, stoppedByUser, failed, hostStopped }) {
    const bot = ownChatOf(id)
    if (bot === undefined) return
    lastAt.set(bot.id, Date.now())
    // What a restart cut off is put back on the next start.
    if (hostStopped) return
    let changed = false
    const turn = bot.pace?.turn
    if (turn !== undefined && info?.exchangeId === turn.exchangeId) {
      delete bot.pace.turn
      changed = true
      // Also after the user joined: a CLI goes back to its mode only once the turn is over.
      if (turn.own === true || turn.joined === true) void release(bot)
      // Stopping what the Bot began on its own also calls off what it planned from there.
      if (stoppedByUser && turn.joined !== true) delete bot.pace.next
    }
    if (userTurn) {
      const pace = bot.pace ??= {}
      if (stoppedByUser || failed) delete pace.owed
      else if (worked) pace.owed = true
      // A user who talks to the Bot from a messaging app gets its results there too.
      const imOrigin = rt.captureImOrigin?.(id)
      if (imOrigin === undefined) delete pace.imOrigin
      else pace.imOrigin = imOrigin
      changed = true
    }
    if (changed) save()
  }

  // The turn is tried again under the same exchange, so it is still the one started here.
  // Returns whether the Bot is still alone in it.
  function initiativeTurnRetried(id, info) {
    const turn = ownChatOf(id)?.pace?.turn
    if (turn === undefined || info?.exchangeId !== turn.exchangeId) return false
    turn.at = Date.now()
    return turn.joined !== true
  }

  const waitingOnUser = () => new Set((rt.inboxView?.()?.items ?? []).filter(item => item.group === 'decide' && item.roomId === undefined).map(item => item.botId))

  // What the Bot is due, or undefined.
  function dueOf(bot, now, waiting) {
    const pace = bot.pace
    if (pace === undefined || pace.turn !== undefined || bot.blocked != null || bot.kickoff !== undefined) return undefined
    if (pace.next !== undefined) return pace.next.at <= now ? COME_BACK : undefined
    if (pace.owed !== true || !enabled(bot)) return undefined
    if (now - (lastAt.get(bot.id) ?? bootAt) < settings.quietMs || waiting().has(bot.id)) return undefined
    return OWN_TIME
  }

  async function start(bot, kind) {
    const pace = bot.pace
    const back = kind === COME_BACK ? pace.next : undefined
    const imOrigin = back === undefined ? pace.imOrigin : back.imOrigin
    const turn = {
      kind, exchangeId: randomUUID(), at: Date.now(),
      ...(back === undefined || back.own === true ? { own: true } : {}),
      ...(back === undefined ? {} : { back }),
    }
    pace.turn = turn
    if (back === undefined) delete pace.owed
    else delete pace.next
    let delivered = false
    // The user may write, switch this off or delete the Bot while it is being prepared.
    const wanted = () => !stopped && turn.joined !== true && rt.botOf(bot.id) === bot && bot.pace?.turn === turn
      && (turn.own !== true || enabled(bot))
    try {
      await rt.save()
      if (turn.own === true) await rt.holdOwnWork?.(bot)
      if (wanted()) {
        await rt.deliver({
          toId: bot.id, role: kind, exchangeId: turn.exchangeId,
          text: back === undefined ? ownTimeText() : comeBackText(back, turn.at),
          ...(back === undefined ? {} : { note: back.for }),
          ...(imOrigin === undefined ? {} : { imOrigin }),
          // Waking the Bot can take a while: asked again right before the message goes in.
          shouldEnqueue: () => (delivered = wanted()),
        })
      }
    } catch (error) {
      // Enqueued before it failed: the turn runs.
      delivered = error?.delivered === true
      rt.warn('ds-bot: %s of %s not delivered: %s', kind, bot.name, error?.message ?? error)
    }
    if (delivered) return
    putBack(bot, turn, Date.now() + settings.quietMs)
    await release(bot)
    save()
  }

  // A turn that did not run gives the Bot back what it was due.
  function putBack(bot, turn, at) {
    const pace = bot.pace
    if (pace?.turn !== turn) return
    delete pace.turn
    if (turn.back !== undefined) pace.next ??= { ...turn.back, at: turn.joined === true ? turn.back.at : at }
    else if (turn.joined !== true) pace.owed = true
    lastAt.set(bot.id, Date.now())
  }

  function tick() {
    if (stopped || rt.readOnly?.() !== undefined) return
    const now = Date.now()
    let working
    let waiting
    for (const bot of Object.values(state.bots)) {
      const pace = bot.pace
      if (pace === undefined) continue
      const busy = () => (working ??= rt.workView?.() ?? {})[bot.id] !== undefined || rt.live?.get(rt.chatOf(bot.id))?.turn !== undefined
      if (pace.turn !== undefined) {
        if (now - pace.turn.at < settings.lostMs || busy()) continue
        // It ran in a part of the chat that has moved on since, or it never ran.
        delete pace.turn
        void release(bot)
        save()
        continue
      }
      // Switched off: what the Bot planned on its own goes too, what the user asked for stays.
      if (!enabled(bot) && (pace.owed === true || pace.next?.own === true)) {
        delete pace.owed
        if (pace.next?.own === true) delete pace.next
        save()
      }
      const kind = dueOf(bot, now, () => (waiting ??= waitingOnUser()))
      if (kind === undefined || busy()) continue
      void start(bot, kind)
      // One at a time, so a team that is due together after a start does not wake at once.
      return
    }
  }

  // A restart in the middle of a turn: its work is in the chat, so the Bot picks it up again.
  async function restore() {
    await rt.load()
    if (stopped || rt.readOnly?.() !== undefined) return
    for (const bot of Object.values(state.bots)) {
      const turn = bot.pace?.turn
      if (turn === undefined) continue
      putBack(bot, turn, Date.now())
      await release(bot)
    }
  }

  rt.teamTools.push(defineTool({
    name: 'come_back',
    description: 'Come back to this chat by yourself later. When it is time you are woken here with your note and the whole conversation, and go on. Use it when the next step has to wait for something that will not wake you (a build or a check on some service, a review, an answer, a better moment), instead of leaving it to the user to remind you. You have one return: calling this again replaces it. The user sees it and can call it off. Background commands and delegated work already bring you back when they finish, and a fixed rhythm the user asks for is a scheduled task.',
    parameters: {
      in_minutes: { type: 'number', required: true, description: 'How many minutes from now, 1 or more. 0 calls off the return you set.' },
      for: { type: 'string', description: 'What you will do then, in the user\'s language, one short line.' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const refuse = (message) => { throw Object.assign(new Error(message), { code: 'bot/invalid' }) }
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
      const id = exec.agent?.id
      const bot = ownChatOf(id)
      if (bot === undefined) refuse('You can only come back to your own chat with the user.')
      const pace = bot.pace ??= {}
      const before = pace.next
      const replaced = before === undefined ? '' : ` It replaces the return at ${clock(before.at)} (${before.for}).`
      const wanted = Number(args.in_minutes)
      if (!Number.isFinite(wanted) || wanted < 0) refuse('Say in how many minutes, 1 or more, or 0 to call the return off.')
      if (wanted === 0) {
        delete pace.next
        await rt.save()
        return before === undefined ? 'You had no return set.' : `Called off the return at ${clock(before.at)} (${before.for}).`
      }
      const raw = String(args.for ?? '').replace(/\s+/g, ' ').trim()
      if (raw === '') refuse('Say what you will do when you are back.')
      const about = rt.redactSecrets?.(raw) ?? raw
      const now = Date.now()
      const away = now - (pace.userAt ?? now)
      const wait = Math.max(wanted * MINUTE, shortestWait(away, settings))
      const at = now + wait
      if (!Number.isFinite(new Date(at).getTime())) refuse('That is too far away.')
      const imOrigin = rt.captureImOrigin?.(id)
      pace.next = {
        at, for: about, setAt: now,
        ...(pace.turn?.own === true ? { own: true } : {}),
        ...(imOrigin === undefined ? {} : { imOrigin }),
      }
      await rt.save()
      const longer = wait > wanted * MINUTE
        ? ` That is later than you asked: the user last wrote ${span(away)} ago, and returns are spaced out the longer they are away.`
        : ''
      return `You will be back at ${clock(at)}, in ${span(wait)}: ${about}.${longer}${replaced} End your turn now if nothing else is left to do.`
    },
  }))

  ctx.effect(() => {
    void restore().catch(error => rt.warn('ds-bot: restoring what Bots were due failed: %s', error?.message ?? error))
    const timer = setInterval(() => {
      try {
        tick()
      } catch (error) {
        rt.warn('ds-bot: checking what Bots are due failed: %s', error?.message ?? error)
      }
    }, settings.tickMs)
    timer.unref?.()
    const offBotDelete = rt.onBotDelete?.(botId => lastAt.delete(botId))
    return () => {
      stopped = true
      clearInterval(timer)
      offBotDelete?.()
    }
  }, 'ds-bot: initiative')

  Object.assign(rt, { initiativeUserWrote, initiativeUserQueued, initiativeTurnEnded, initiativeTurnRetried })
}
