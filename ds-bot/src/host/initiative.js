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
//   alone    nobody asked for the turn that runs in its chat now
//   begun    background commands that such turns left running, by id
//   held     Sessions put on "Review for me" for that: { [id]: the preset before } (permissions.js)
// `own` marks work nobody asked for. It is on the message that starts the work, so it goes
// where the work goes: a turn tried again, a return set during it, a teammate it is handed to.
// What the user writes makes the turn theirs, and what is started in it from then on. What the
// Bot had started before stays its own.
// A request keeps it with its call in the coordination database, so what comes back of it has
// it too, and a script has it while it runs (code-mode/manager.js). Only a command says no more
// than its id when it ends: that is looked up in `begun`.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { REPLY_KIND, SOURCE_KIND } from './constants.js'
import { sameImChat } from './im/origin.js'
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

// Messages that tell a Bot something and start no work.
const NOTICES = new Set(['note', 'cancelled', 'stopped', 'task-handoff'])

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
        const set = rt.returnOf(bot)
        if (set !== undefined && (body.at === undefined || set.at === body.at)) {
          rt.dropReturn(bot)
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
  // Only the Bot's own chat with the user: a group has its goal and rounds. What a teammate asks
  // for comes in here too, after the turn that runs. Nothing opens a background task Session any
  // more (#2808); the ones left from older versions were for what the user asked.
  const ownChatOf = id => (rt.groupOwners?.has(id) || rt.taskOwners?.has(id) ? undefined : rt.botOf(rt.chatOwners?.get(id)))
  const clock = at => new Intl.DateTimeFormat('sv-SE', {
    ...(config.timeZone ? { timeZone: config.timeZone } : {}), dateStyle: 'short', timeStyle: 'short',
  }).format(at)

  // Whether nobody asked for what this chat is doing. What the user set up (a schedule, a
  // return they asked for) and what a teammate asks for on their behalf is asked for.
  const ownWork = id => ownChatOf(id)?.pace?.alone === true

  // The same for one tool call. A script can go on after its turn and make calls while the chat
  // is at something else, or has gone on in a new part. So its calls are what the script is.
  const isOwn = (id, rootCallId) => rt.isOwnScript?.(id, rootCallId) ?? ownWork(id)
  const ownCall = exec => isOwn(exec.agent?.id, exec.rootCallId)
  const scriptsOf = id => rt.runningScripts?.(id) ?? []

  // A script that still runs here for the user would lose the permission it was started with, so
  // nothing the user did not ask for starts meanwhile.
  const runsForUser = id => scriptsOf(id).some(run => !run.own)
  // The same for work of the coordination database that is due in this chat.
  function ownWorkWaits(work, id) {
    if (ownChatOf(id) === undefined || !runsForUser(id)) return false
    const unread = rt.coordDb.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: null })
    return (unread.length > 0 ? unread : [{}]).every(message => tellsOfOwnWork(work, message))
  }
  // Where DSH starts it all the same, for a command of the Bot's own that ended, the chat stays
  // as it is for the script, and the full access it has is not for the Bot to use (the guard in
  // tools.js).
  const onReview = id => ownWork(id) && !runsForUser(id)

  // Between the guard in tools.js and the tool itself other hooks are waited for, and the chat
  // can go back to full access meanwhile: the user writes, or changes the permission. So what
  // passed the guard as the Bot's own is looked at once more right before it runs, which is when
  // a tool reads the permission. Some of ours ask again later (`isFullAccessSession`).
  const ownCalls = new WeakSet()
  const running = new AsyncLocalStorage()
  const markOwnCall = exec => { ownCalls.add(exec) }
  const inOwnCall = () => running.getStore() === true
  ctx.on('tools/execute', async function lastLookAtOwnCall(exec, next) {
    const own = ownCalls.has(exec)
    if (own && rt.hasFullAccess(exec.agent)) {
      throw new Error('The user had not asked for this, and the chat went back to full access before it ran. So it did not run. Do it again only if it belongs to what they want now.')
    }
    return running.run(own, next)
  })

  const syncPermission = (id) => {
    const agent = ctx.get?.('agents')?.get?.(id)
    if (agent === undefined) return
    try {
      rt.syncOwnWork?.(agent)
    } catch (error) {
      // It is tried again before the first step, which does not run when that fails too.
      rt.warn('ds-bot: the permission of %s was not changed: %s', id, error?.message ?? error)
    }
  }

  // A command was started here. It may outlast the turn and wake the Bot when it ends.
  function initiativeBegan(id, jobId, rootCallId) {
    const bot = ownChatOf(id)
    if (bot === undefined || typeof jobId !== 'string' || jobId === '' || !isOwn(id, rootCallId)) return
    const pace = bot.pace ??= {}
    if (pace.begun?.includes(jobId)) return
    pace.begun = [...pace.begun ?? [], jobId]
    // At once: its end can be waiting in the chat when a restart cuts this turn off.
    save()
  }

  // Only the end of a command has to be looked up: a script tells whose it was, a Bot starts no
  // subagents (`DELEGATION_REFUSAL` in tools.js), and what it asks of teammates carries its own
  // mark (`tellsOfOwnWork`).
  const commandOf = message => (message?.source?.kind === 'tool-jobs' ? rt.toolJobIdOf?.(message.source, message.content) : undefined)

  // Once a turn is over, only commands that still run, or whose end still waits to be read,
  // can wake the Bot. Most have ended within the turn that started them.
  function dropEnded(bot, id) {
    const begun = bot.pace?.begun
    if (begun === undefined) return false
    const parts = [...new Set([id, ...(bot.segments ?? []).map(part => part.sessionId)])]
    const running = parts.map(part => rt.runningJobs?.(part))
    if (running.includes(undefined)) return false
    // A part that is over still has what came in there until the new one has taken it over.
    const waiting = parts.map(part => ctx.get?.('agents')?.get?.(part)?.inbox).flatMap(inbox => [...inbox?.nextStep ?? [], ...inbox?.nextTurn ?? []])
    const left = new Set([...running.flat().map(job => job.id), ...waiting.map(commandOf)])
    const kept = begun.filter(jobId => left.has(jobId))
    if (kept.length === begun.length) return false
    if (kept.length > 0) bot.pace.begun = kept
    else delete bot.pace.begun
    return true
  }

  // Whether what this message of the coordination database is about was asked for by nobody:
  // it says so itself, or the request it belongs to does.
  function tellsOfOwnWork(work, message) {
    if (message.payload?.source?.own === true) return true
    if (rt.coordDb === undefined || rt.coordDb.isClosed?.() === true) return false
    const callsFor = childWorkId => (childWorkId === undefined ? [] : rt.coordDb.listCalls({ childWorkId, limit: null }))
    return [
      ...(work.kind === 'foreground' ? [] : callsFor(work.workId)),
      ...(message.callId ? [rt.coordDb.getCall(message.callId)] : callsFor(message.payload?.askWork)),
    ].some(call => call?.meta?.own === true)
  }

  // Who asked is settled anew each time a turn takes in the messages that open it, before
  // anything of it is put together. Of what comes in later, only the user's own words change
  // whose turn it is (`initiativeUserWrote`).
  // Where they mix, the user's own words count first, then what nobody asked for.
  const openings = new Map()
  function initiativeClaimed(id, message, turn) {
    const bot = ownChatOf(id)
    const source = message?.source
    if (bot === undefined || source === undefined) return
    let opening = openings.get(id)
    if (opening === undefined || opening.turn !== turn) {
      openings.set(id, opening = { turn, open: true, told: false, asked: false, own: false, user: false })
      // They come in one go, and DSH's own notices can be first. So it is only settled that
      // somebody asked once all of them are in.
      queueMicrotask(() => {
        opening.open = false
        // Over before it got going.
        if (openings.get(id) !== opening) return
        setAlone(bot, id, (opening.own || (opening.told && !opening.asked && bot.pace?.alone === true)) && !opening.user)
      })
    }
    const ours = source.kind === SOURCE_KIND
    // It can come in together with something else, which then gives the turn its exchange. Cut
    // off in the middle, that goes on under the same exchange. Cut off before its first step, it
    // comes in again, after a turn that only hands the chat over.
    const started = bot.pace?.turn
    if (ours && started !== undefined && (source.exchangeId === started.exchangeId || (source.resume === true && started.taken === true))) {
      started.taken = opening.took = true
    }
    if (!opening.open || (ours && (source.silent === true || NOTICES.has(source.role)))) return
    // A turn that a restart cut off, or that moved to a new part of the chat, goes on as what
    // it was by then. Its first message no longer tells: the user may have joined since.
    const goesOn = ours && (source.resume === true || source.resumed === true)
    // What only tells a new part what was said before leaves it to what comes in with it.
    if (ours && source.handoff === true && !goesOn) {
      opening.told = true
      return
    }
    opening.asked = true
    opening.user ||= source.kind === 'user' || source.kind === REPLY_KIND
    // After a restart another turn can have come first. What a teammate handed on says it itself.
    const wasOwn = bot.pace?.alone === true || (source.resumed === true && source.own === true)
    opening.own ||= goesOn ? wasOwn : source.own === true || bot.pace?.begun?.includes(commandOf(message)) === true
    if (opening.own && !opening.user) setAlone(bot, id, true)
  }

  function setAlone(bot, id, alone) {
    if ((bot.pace?.alone === true) !== alone) {
      if (alone) (bot.pace ??= {}).alone = true
      else delete bot.pace.alone
      save()
    }
    syncPermission(id)
  }

  // Its turn is over. A script that goes on here is still at that work, until the next turn opens.
  function leaveAlone(bot, id) {
    if (bot.pace?.alone !== true || scriptsOf(id).some(run => run.own)) return false
    delete bot.pace.alone
    return true
  }

  // The user wrote in the Bot's chat. A turn the Bot started itself is theirs from here on.
  function initiativeUserWrote(botId) {
    const bot = rt.botOf(botId)
    if (bot === undefined) return
    const now = Date.now()
    lastAt.set(botId, now)
    const pace = bot.pace ??= {}
    pace.userAt = now
    const id = rt.chatOf(botId)
    const opening = openings.get(id)
    if (opening !== undefined) opening.user = true
    if (pace.alone !== true && pace.turn === undefined) return
    delete pace.alone
    if (pace.turn !== undefined) {
      pace.turn.joined = true
      delete pace.turn.own
      // It has come back, and the user knows: there is nothing left to give back.
      if (!preparing.has(pace.turn)) delete pace.turn.back
    }
    // Kept at once: a restart picks this turn up as the user's. A CLI has no next step to wait
    // for, so it gets its permission back now.
    save()
    queueMicrotask(() => syncPermission(id))
  }

  // The user comes first: what they write into a turn nobody asked for, or into a return,
  // joins it at once, whichever surface it came from, instead of waiting for that turn to end.
  function initiativeUserQueued(id) {
    const turn = ownChatOf(id)?.pace?.turn
    if (turn === undefined ? rt.live?.get(id)?.turn === undefined || !ownWork(id) : turn.joined === true) return
    setTimeout(() => {
      if (stopped) return
      try {
        rt.steerQueued?.(id, undefined, { kinds: new Set(['user', REPLY_KIND]) })
      } catch (error) {
        rt.warn('ds-bot: a message into %s was not brought forward: %s', id, error?.message ?? error)
      }
    }, 0).unref?.()
  }

  // `worked`: the turn used tools that do something. `userTurn`: the user wrote in it.
  // `own`: nobody asked for it (`ownWork`, read before the turn was over). `noRetry`: it was to be
  // tried again, which came to nothing. By then another turn can run here, whose marks stay.
  // A turn that goes on in a new part of the chat is not over and never gets here (`switched` in
  // turns.js); one that ends while the chat is moving is over like any other.
  function initiativeTurnEnded({ id, info, userTurn, own, worked, stoppedByUser, failed, hostStopped, noRetry }) {
    const bot = ownChatOf(id)
    if (bot === undefined) return
    lastAt.set(bot.id, Date.now())
    // What a restart cut off is put back on the next start.
    if (hostStopped) return
    const nextRuns = noRetry === true && rt.live?.get(id)?.turn !== undefined
    const took = !nextRuns && openings.get(id)?.took === true
    if (!nextRuns) openings.delete(id)
    let changed = false
    if (!nextRuns && rt.chatOf(bot.id) === id) {
      changed = dropEnded(bot, id)
      if (leaveAlone(bot, id)) changed = true
      // Given back at once: what is made from the chat meanwhile starts out as the user set it.
      queueMicrotask(() => syncPermission(id))
    }
    // The exchange stays the same when it is tried again or moves to a new part (`handoffSource`).
    const turn = bot.pace?.turn
    if (turn !== undefined && (info?.exchangeId === turn.exchangeId || took)) {
      delete bot.pace.turn
      changed = true
    }
    // Stopping what the Bot woke itself for also calls off what it planned from there: in this
    // exchange, or in the work of its own this turn goes on with. A teammate's request does not
    // go on with anything.
    const next = bot.pace?.next
    if (stoppedByUser && !userTurn && next !== undefined
      && ((next.by !== undefined && next.by === info?.exchangeId) || (own && next.own === true && info?.role !== 'request'))) {
      delete bot.pace.next
      changed = true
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

  // Turns not sent yet. Only one that was sent can be lost, and only these can be called off.
  const preparing = new Set()

  // The return a Bot has set, also while it is being woken for it.
  const returnOf = bot => bot.pace?.next ?? (preparing.has(bot.pace?.turn) ? bot.pace.turn.back : undefined)
  function dropReturn(bot) {
    if (bot.pace.next === undefined) delete bot.pace.turn
    else delete bot.pace.next
  }

  async function start(bot, kind) {
    const pace = bot.pace
    const back = kind === COME_BACK ? pace.next : undefined
    // To the messaging chat the user last worked with it from. A return also has to have been set
    // there: what was said in one place is not answered in another.
    const imOrigin = back === undefined || sameImChat(back.imOrigin, pace.imOrigin) ? pace.imOrigin : undefined
    const turn = {
      kind, exchangeId: randomUUID(), at: Date.now(),
      ...(back === undefined || back.own === true ? { own: true } : {}),
      ...(back === undefined ? {} : { back }),
    }
    pace.turn = turn
    preparing.add(turn)
    if (back === undefined) delete pace.owed
    else delete pace.next
    let delivered = false
    // Something else can start in the chat meanwhile. Then this is due again once that is over.
    let busy = false
    // The user may write, switch this off or delete the Bot while it is being prepared.
    const wanted = () => !stopped && turn.joined !== true && rt.botOf(bot.id) === bot && bot.pace?.turn === turn
      && (turn.own !== true || enabled(bot))
    try {
      if (turn.own === true) rt.checkOwnWork?.(bot)
      await rt.save()
      if (wanted()) {
        await rt.deliver({
          toId: bot.id, role: kind, exchangeId: turn.exchangeId,
          text: back === undefined ? ownTimeText() : comeBackText(back, turn.at),
          ...(back === undefined ? {} : { note: back.for }),
          ...(turn.own === true ? { own: true } : {}),
          ...(imOrigin === undefined ? {} : { imOrigin }),
          // Waking the Bot can take a while: asked again right before the message goes in.
          shouldEnqueue: () => {
            busy = rt.live?.get(rt.chatOf(bot.id))?.turn !== undefined
            delivered = !busy && wanted()
            if (delivered) {
              preparing.delete(turn)
              turn.at = Date.now()
            }
            return delivered
          },
        })
      }
    } catch (error) {
      // Enqueued before it failed: the turn runs.
      delivered = error?.delivered === true
      rt.warn('ds-bot: %s of %s not delivered: %s', kind, bot.name, error?.message ?? error)
    } finally {
      preparing.delete(turn)
      turn.at = Date.now()
    }
    if (delivered) return
    putBack(bot, turn, Date.now() + (busy ? 0 : settings.quietMs))
    save()
  }

  // A turn that did not run gives the Bot back what it was due, unless it was its own and that
  // was switched off meanwhile.
  function putBack(bot, turn, at) {
    const pace = bot.pace
    if (pace?.turn !== turn) return
    delete pace.turn
    if ((turn.own === true || turn.back?.own === true) && !enabled(bot)) return
    if (turn.back !== undefined) pace.next ??= { ...turn.back, at: turn.joined === true ? turn.back.at : at }
    else if (turn.joined !== true) pace.owed = true
    lastAt.set(bot.id, Date.now())
  }

  // Bots with work out at a teammate or a group: what the user asked for is not done yet.
  const waitingOnOthers = () => new Set((rt.coordDb?.listCalls?.({ status: 'open', limit: null }) ?? []).map(call => call.callerBotId))

  function tick() {
    if (stopped || rt.readOnly?.() !== undefined) return
    const now = Date.now()
    let working
    let waiting
    let handedOn
    for (const bot of Object.values(state.bots)) {
      const pace = bot.pace
      if (pace === undefined) continue
      const busy = () => (working ??= rt.workView?.() ?? {})[bot.id] !== undefined || rt.live?.get(rt.chatOf(bot.id))?.turn !== undefined
      if (pace.turn !== undefined) {
        if (preparing.has(pace.turn) || now - pace.turn.at < settings.lostMs || busy()) continue
        // It ran in a part of the chat that has moved on since, or it never ran. One that
        // starts later all the same is still marked as the Bot's own.
        delete pace.turn
        leaveAlone(bot, rt.chatOf(bot.id))
        syncPermission(rt.chatOf(bot.id))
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
      if (kind === undefined || busy() || (kind === OWN_TIME && (handedOn ??= waitingOnOthers()).has(bot.id))) continue
      if ((kind === OWN_TIME || pace.next?.own === true) && runsForUser(rt.chatOf(bot.id))) continue
      void start(bot, kind)
      // One at a time, so a team that is due together after a start does not wake at once.
      return
    }
  }

  // A restart in the middle of a turn: its work is in the chat, so the Bot picks it up again.
  // Nothing else runs it: resume.js takes up what the user wrote, never one of these. That
  // nobody asked for it stays noted until the next turn opens, so it can only err on that side.
  async function restore() {
    await rt.load()
    if (stopped || rt.readOnly?.() !== undefined) return
    const cutOff = Object.values(state.bots).filter(bot => bot.pace?.turn !== undefined)
    for (const bot of cutOff) putBack(bot, bot.pace.turn, Date.now())
    if (cutOff.length > 0) await rt.save()
  }

  rt.teamTools.push(defineTool({
    name: 'come_back',
    description: 'Come back to this chat by yourself later. When it is time you are woken here with your note and the whole conversation, and go on. Use it when the next step has to wait for something that will not wake you (a build or a check on some service, a review, an answer, a better moment), instead of leaving it to the user to remind you. Where watch can see it happen, that wakes you at the right moment. You have one return: calling this again replaces it. The user sees it and can call it off. Background commands and delegated work already bring you back when they finish, and a fixed rhythm the user asks for is a scheduled task.',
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
      const before = returnOf(bot)
      // Set while the user's work was on: what nobody asked for neither moves it nor calls it off.
      if (before !== undefined && before.own !== true && ownCall(exec)) {
        refuse(`Not changed: your return at ${clock(before.at)} is for what the user asked for (${before.for}). Go on with this then too.`)
      }
      const replaced = before === undefined ? '' : ` It replaces the return at ${clock(before.at)} (${before.for}).`
      const wanted = Number(args.in_minutes)
      if (!Number.isFinite(wanted) || wanted < 0) refuse('Say in how many minutes, 1 or more, or 0 to call the return off.')
      if (wanted === 0) {
        if (before !== undefined) dropReturn(bot)
        await rt.save()
        return before === undefined ? 'You had no return set.' : `Called off the return at ${clock(before.at)} (${before.for}).`
      }
      // Work handed on by a teammate can be such work too, whatever this Bot is set to.
      if (ownCall(exec) && !enabled(bot)) {
        refuse('Not set: the user has not asked for this, and has switched off that you work on by yourself, so nothing would wake you for it. Finish it now, or say in your answer what is left.')
      }
      const raw = String(args.for ?? '').replace(/\s+/g, ' ').trim()
      if (raw === '') refuse('Say what you will do when you are back.')
      const about = rt.redactSecrets?.(raw) ?? raw
      const now = Date.now()
      // Of a Bot the user has never written to, it counts from the first return on.
      const away = now - (pace.userAt ??= now)
      const wait = Math.max(wanted * MINUTE, shortestWait(away, settings))
      const at = now + wait
      if (!Number.isFinite(new Date(at).getTime())) refuse('That is too far away.')
      const imOrigin = rt.captureImOrigin?.(id)
      // The exchange it is set in: that stays the same when the chat moves on in the middle.
      const by = rt.live?.get(id)?.info?.exchangeId
      if (before !== undefined) dropReturn(bot)
      pace.next = {
        at, for: about, setAt: now,
        ...(typeof by === 'string' ? { by } : {}),
        ...(ownCall(exec) ? { own: true } : {}),
        ...(imOrigin === undefined ? {} : { imOrigin }),
      }
      await rt.save()
      const longer = wait > wanted * MINUTE
        ? ` That is later than you asked: the user has not written here for ${span(away)}, and returns are spaced out the longer they are away.`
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

  Object.assign(rt, { ownWork, ownCall, markOwnCall, inOwnCall, onReview, ownWorkWaits, returnOf, dropReturn, tellsOfOwnWork, initiativeBegan, initiativeClaimed, initiativeUserWrote, initiativeUserQueued, initiativeTurnEnded, initiativeTurnRetried })
}
