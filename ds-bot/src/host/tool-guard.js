// A second look before a tool acts on more than the caller thinks.
//
// Some team tools reach further than their parameters suggest: `group_goal` with
// `action=stop` stops every member's work in the room, not only that goal's, and
// `stop_bot` / `delete_group` / `cancel_work` take things away that the caller cannot
// see from the call itself. The tool list says what each one does but not what it
// destroys, so a caller can reach a destructive action while only meaning to tidy up
// one goal.
//
// The gate here does not decide whether a call is allowed. It decides whether the
// caller has been shown what the call will do, and it makes that showing binding:
//
//   1. A guarded call without a receipt does not run. It returns the impact list and
//      a single-use receipt derived from that list.
//   2. The receipt must come back with the call. It is deleted the moment it is used,
//      so it cannot be replayed for a second call.
//   3. Before the call runs, the impact is measured again and compared with what the
//      receipt was issued for. If the room changed in between, the call is refused
//      and the new list is returned. A caller that read "nothing is running" and then
//      lost a race would otherwise be authorized by a snapshot that no longer holds.
//
// The receipt is deliberately not a boolean. A bare `true` is not tied to anything:
// the same `true` would authorize the next call too, including one on a different
// room or a different tool, and nothing in the request would show it.

// Tools that take something away, and what a caller must be shown first. Keyed by the
// tool name; the value says which argument selects the destructive action, when the
// whole tool is destructive, and whether a paused caller may keep a receipt across a
// `pause` that only settles reports (it may not: a receipt is per impact snapshot).
//
// This table is the whole of the policy. A tool that is not listed here is not
// gated, which is why the shape of the table is kept boring: a reader can check the
// four entries and know the set is complete.
import { createHash, randomBytes } from 'node:crypto'
import { GUARD_INVALID_PREFIX, GUARD_RECEIPT_PREFIX, GUARD_STALE_PREFIX, guardOutcomeOf } from '../shared/tool-guard-copy.js'

export const NEEDS_RECEIPT = new Map([
  ['group_goal', {
    // Only `stop` takes other people's work away. `pause` settles reports and leaves
    // work alone, so it is not gated; gating it would make the harmless action the
    // slower one and teach callers to expect a receipt where none is needed.
    // `stop_work: false` stops the goal and leaves unrelated work running (sibling PR
    // #2988). Nothing destructive happens then, so asking for a receipt would show a
    // list of things that in fact survive. The exemption only applies when the tool's
    // own schema declares the parameter: a flag the tool ignores cannot silence the
    // gate, because the call would still stop everything. Whatever ships the boolean
    // also reads it, so the check follows the real tool, not a name we guessed.
    when: (args, def) => args?.action === 'stop'
      && !(args?.stop_work === false && def?.parameters?.properties?.stop_work !== undefined),
    what: 'stops every member\'s work in the group and cancels the running round',
  }],
  ['stop_bot', { when: () => true, what: 'stops the Bot and drops its in-flight work' }],
  ['delete_group', { when: () => true, what: 'deletes the group chat' }],
  ['cancel_work', { when: () => true, what: 'cancels the work and everything it is waiting on' }],
])

// The tools the gate covers, exported so callers that count real work skip results
// from these tools when the gate did not run them.
export const GUARDED_TOOL_NAMES = new Set(NEEDS_RECEIPT.keys())

// A call id the gate refused or answered without running the tool. The value is a
// timestamp so the marks stay bounded and short-lived, and they live on the runtime so
// an in-place reload keeps them for the reconstruction path.
const GATE_SKIPPED = Symbol.for('ds-bot.tool-guard.gate-skipped')
const GATE_SKIPPED_MAX = 1024
const GATE_SKIPPED_TTL_MS = 5 * 60 * 1000
const gateSkippedOf = (rt) => {
  if (rt === null || typeof rt !== 'object') return undefined
  let marks = rt[GATE_SKIPPED]
  if (!(marks instanceof Map)) {
    marks = new Map()
    rt[GATE_SKIPPED] = marks
  }
  return marks
}
export const markGateSkipped = (rt, callId) => {
  if (typeof callId !== 'string' && typeof callId !== 'number') return
  if (callId === '') return
  const marks = gateSkippedOf(rt)
  if (marks === undefined) return
  const now = Date.now()
  for (const [id, at] of marks) {
    if (now - at <= GATE_SKIPPED_TTL_MS) break
    marks.delete(id)
  }
  if (marks.has(callId)) marks.delete(callId)
  if (marks.size >= GATE_SKIPPED_MAX) marks.delete(marks.keys().next().value)
  marks.set(callId, now)
}
export const isGateSkipped = (rt, callId) => {
  if (rt === null || typeof rt !== 'object') return false
  if (typeof callId !== 'string' && typeof callId !== 'number') return false
  const marks = rt[GATE_SKIPPED]
  if (!(marks instanceof Map)) return false
  const at = marks.get(callId)
  if (at === undefined) return false
  if (Date.now() - at > GATE_SKIPPED_TTL_MS) {
    marks.delete(callId)
    return false
  }
  return true
}
// Whether a tool result came from the gate refusing or answering instead of running
// the tool: either the call id was marked as skipped, or the tool is guarded and the
// text is one of the gate's three openings. A non-guarded tool's output that happens
// to start with the same sentence is real work.
export const gateNonExecution = (rt, callId, name, text) => {
  if (isGateSkipped(rt, callId)) return true
  return GUARDED_TOOL_NAMES.has(name) && guardOutcomeOf(text) !== undefined
}

// Receipts live in memory only. A restart drops them, which is correct: the impact
// snapshot they were issued for is gone with the process, and a caller that comes back
// after a restart must look again.
//
// Keyed by runtime: a module-level Map is shared by every runtime in the process, so a
// receipt issued in one could be spent in another that happened to measure the same
// impact. One process can hold more than one runtime (tests, a reload in place).
const receiptStores = new WeakMap()
const receiptsOf = (rt) => {
  let store = receiptStores.get(rt)
  if (store === undefined) {
    store = new Map()
    receiptStores.set(rt, store)
  }
  return store
}
// Long enough that a caller can read the list, think, and answer in the next call;
// short enough that a stale view cannot be reused much later. Expiring a receipt is
// never a refusal of the action itself: it only asks for a fresh look.
const RECEIPT_TTL_MS = 5 * 60 * 1000
export const RECEIPT_MAX = 256
export const receiptCountOf = (rt) => receiptsOf(rt).size

// Entries are inserted in time order, so only the expired head has to be removed:
// a full-table scan on every guarded call is O(open receipts) and turns a burst of
// first calls into quadratic work.
const pruneExpired = (receipts, now) => {
  for (const [id, entry] of receipts) {
    if (now - entry.at <= RECEIPT_TTL_MS) break
    receipts.delete(id)
  }
}

// The snapshot is a hash over the stable facts of a call, so it can be compared across
// two moments. Hash the JSON form, not a joined string: a newline inside a field (a
// member's note, a target) must not blur where one field ends and the next begins.
export const hashImpact = (lines) => `impact-${createHash('sha256').update(JSON.stringify(lines)).digest('hex')}`

// One line per thing that would be lost, and nothing that only looks precise. The
// room's own view does not always know when a piece of work started (`workingIn`
// falls back to "now" when it cannot find the start), so the list names who is
// affected and what is running, and leaves the duration out rather than print a
// number that may be wrong.
// The room a call would act on, so the snapshot can tell two quiet rooms apart. Both
// list "nothing is running", and without this a receipt shown for one would stop the
// other.
export const impactScope = (rt, tool, args, exec) => {
  if (tool !== 'group_goal') return ''
  const sessionId = exec?.agent?.id
  const self = sessionId === undefined ? undefined : rt.selfOf?.(sessionId)
  const { room } = resolveCallRoom(rt, sessionId, self, args)
  return room === undefined ? '' : String(room.id)
}

// Display lines and snapshot facts are computed together but are not the same list.
// A line may carry detail that changes while the caller reads — a member's current
// step (`work.note`) advances on every tool call — and a receipt must not expire just
// because the member kept working. So the snapshot hashes only stable identities
// (which Bots would be stopped, whether a round is running); the note is shown to the
// caller and deliberately left out of the hash.
// Both room views report a member with a live turn (`workingInRoom` and
// `roomWorkView`), so a Bot is named once: the first source wins and the second skips
// it. What the room view adds beyond that is subagents and engine switches, which are
// in-flight work, not queued work — there is no queue in this view.
const impactOf = async (rt, tool, args, exec) => {
  const lines = []
  const facts = []
  const addFact = value => { if (value !== undefined && value !== null && value !== '') facts.push(value) }
  // Identity of a work reached by a cascade: its id, and the session/turn it runs when
  // the row names them, so a descendant started or moved after the receipt voids it.
  const addDescendantFacts = (work) => {
    addFact(`work:${work.workId}`)
    if (typeof work.sessionId === 'string' && work.sessionId !== '') {
      addFact(`session:${work.sessionId}`)
      if (Number.isInteger(work.activeTurn)) addFact(`turn:${work.sessionId}:${work.activeTurn}`)
    }
  }
  if (tool === 'group_goal') {
    // The room is resolved the way `group_goal` itself resolves it: the caller's own
    // group first, then whatever `args.group` names. A name that resolves to nothing
    // yields an empty list, which is honest — this gate cannot see what it cannot find.
    const sessionId = exec?.agent?.id
    const self = sessionId === undefined ? undefined : rt.selfOf?.(sessionId)
    // Prefetch only a cold room Session's inbox. Every state read below happens after
    // this await, synchronously in one tick, so the goal, what is running and the
    // preview all describe the same moment.
    const initial = resolveCallRoom(rt, sessionId, self, args)
    let cold
    if (initial.room !== undefined && initial.error === undefined && typeof rt.roomStopPrepare === 'function') {
      const insideInitial = sessionId !== undefined
        && (rt.groupOwners?.get?.(sessionId)?.roomId === initial.room.id || rt.taskOwners?.get?.(sessionId)?.roomId === initial.room.id)
      cold = await rt.roomStopPrepare(initial.room.id, insideInitial ? { keepBotId: self } : {})
    }
    const { room } = resolveCallRoom(rt, sessionId, self, args)
    // A caller inside the room survives its own stop (`stopOtherRoomWork`), so it is not
    // something the list may claim will be lost.
    const insideRoom = room !== undefined && sessionId !== undefined
      && (rt.groupOwners?.get?.(sessionId)?.roomId === room.id || rt.taskOwners?.get?.(sessionId)?.roomId === room.id)
    const busy = room === undefined ? [] : (rt.workingInRoom?.(room) ?? [])
    const shown = new Set()
    for (const item of busy) {
      if (insideRoom && item.bot?.id === self) continue
      const botId = item.bot?.id ?? item.bot?.name
      if (botId !== undefined) {
        if (shown.has(botId)) continue
        shown.add(botId)
        facts.push(`bot:${botId}`)
      }
      lines.push(`stops ${item.bot?.name ?? item.bot?.id ?? 'a member'} (working now)`)
    }
    for (const work of room === undefined ? [] : (rt.roomWorkView?.()?.[room.id] ?? [])) {
      if (work?.botId === undefined) continue
      if (insideRoom && work.botId === self) continue
      if (shown.has(work.botId)) continue
      shown.add(work.botId)
      facts.push(`bot:${work.botId}`)
      const name = rt.botOf?.(work.botId)?.name ?? work.botId
      lines.push(`stops ${name}'s in-flight work${work.note === undefined ? '' : ` (${work.note})`}`)
    }
    if (room !== undefined) {
      // The goal this stop would end: a receipt read while it was at one revision must
      // not execute against another.
      addFact(room.goal === undefined ? 'goal:none' : `goal:${room.goal.id}:${room.goal.revision}:${room.goal.status}`)
      // What stop really cancels, read from the same sources the stop paths read. A
      // queued room work, a pending post, a background job or an approval is not a
      // live turn, so the two views above do not see them.
      const preview = rt.roomStopPreview?.(room.id, insideRoom ? { keepBotId: self, cold } : { cold })
      if (preview !== undefined) {
        // The cold room's Session inbox could not be read: say so and bind the status,
        // so an unreadable inbox never lets the receipt call the room empty.
        if (preview.inboxUnknown === true) {
          addFact('inbox:unknown')
          lines.push('also clears the room Session inbox, which this preview could not read')
        }
        if (insideRoom) {
          const waiting = preview.waitingSlotBotIds ?? []
          for (const id of waiting) addFact(`waitingslot:${id}`)
          if (waiting.length > 0) {
            lines.push(`cancels the waiting turn of ${waiting.map(id => rt.botOf?.(id)?.name ?? id).join(', ')}`)
          }
        }
        const workRef = new Map(preview.works.map(work => [work.workId, work.workRef]))
        for (const work of preview.works) addFact(`work:${work.workId}`)
        // A member's identity, not only its Bot id: a new turn, a new subagent or a
        // replay turn on the same Bot changes what a stop takes away and must void the
        // receipt, while a note advancing inside the same turn does not.
        const addMemberIdentity = (member) => {
          const sid = member.sessionId
          if (typeof sid === 'string' && sid !== '') {
            addFact(`session:${sid}`)
            if (Number.isInteger(member.turn)) addFact(`turn:${sid}:${member.turn}`)
            if (Number.isFinite(member.since)) addFact(`turnsince:${sid}:${member.since}`)
            if (member.effortReplayTurn !== undefined) addFact(`replay:${sid}:${member.effortReplayTurn}`)
          }
          for (const childId of member.childIds ?? []) addFact(`subagent:${childId}`)
        }
        const previewMemberIds = new Set(preview.members.map(member => member.botId))
        for (const member of preview.members) {
          addMemberIdentity(member)
          const name = rt.botOf?.(member.botId)?.name ?? member.botId
          const alreadyShown = shown.has(member.botId)
          let memberNamed = alreadyShown
          if (!alreadyShown) {
            shown.add(member.botId)
            addFact(`bot:${member.botId}`)
          }
          for (const workId of member.workIds) addFact(`work:${workId}`)
          // A member already named above (live turn, subagent or view) is already
          // reported; only work that no view shows gets its own queued line.
          if (!alreadyShown && member.workIds.length > 0) {
            const refs = member.workIds.map(id => workRef.get(id) ?? id)
            const shownRefs = refs.length > 3 ? `${refs.slice(0, 3).join(', ')} and ${refs.length - 3} more` : refs.join(', ')
            lines.push(`stops ${name}'s queued room work ${shownRefs}`)
            memberNamed = true
          }
          for (const jobId of member.jobIds) {
            addFact(`job:${jobId}`)
            lines.push(`drops ${name}'s background job ${jobId}`)
            memberNamed = true
          }
          for (const approvalId of member.approvalIds) {
            addFact(`approval:${approvalId}`)
            lines.push(`drops ${name}'s pending approval ${approvalId}`)
            memberNamed = true
          }
          // Pending approvals a source (Computer Use) holds are not in approvalsView:
          // list their ids explicitly, and keep a status fact for a pending source
          // approval that exposes no id, so the snapshot still changes with it.
          for (const approvalId of member.approvalSourceIds ?? []) {
            addFact(`approval:${approvalId}`)
            lines.push(`drops ${name}'s pending approval ${approvalId}`)
            memberNamed = true
          }
          if (member.approvalsPending === true && (member.approvalIds?.length ?? 0) === 0 && (member.approvalSourceIds?.length ?? 0) === 0) {
            addFact(`approvals:${member.botId}`)
            lines.push(`drops ${name}'s pending approval`)
            memberNamed = true
          }
          // An effort replay is active work even without a live turn or a work id.
          if (member.effortReplay === true) {
            addFact(`replay:${member.botId}`)
            lines.push(`cancels ${name}'s replay turn`)
            memberNamed = true
          }
          for (const secretId of member.secretRequestIds) {
            addFact(`secret:${secretId}`)
            lines.push(`withdraws ${name}'s pending secret request ${secretId}`)
            memberNamed = true
          }
          // A member active only through a status with no dedicated line above must
          // still be named, or the stop would read as "nothing is running".
          if (!memberNamed) lines.push(`stops ${name}'s in-flight work`)
        }
        // A Bot shown by a live view but not by a member scope (race): bind the identity
        // the view could name, if the room record resolves its session.
        for (const botId of shown) {
          if (previewMemberIds.has(botId)) continue
          const sid = room.sessions?.[botId]
          if (typeof sid !== 'string' || sid === '') continue
          addFact(`session:${sid}`)
          const liveEntry = rt.live?.get?.(sid)
          if (liveEntry !== undefined && Number.isInteger(liveEntry.turn)) addFact(`turn:${sid}:${liveEntry.turn}`)
          if (liveEntry !== undefined && Number.isFinite(liveEntry.since)) addFact(`turnsince:${sid}:${liveEntry.since}`)
          for (const childId of rt.descendantSubagentIds?.(sid) ?? []) addFact(`subagent:${childId}`)
        }
        for (const relay of preview.goalRelays ?? []) addFact(`goalrelay:${relay.key}`)
        if ((preview.goalRelays ?? []).length > 0) {
          const names = [...new Set(preview.goalRelays.map(relay => rt.botOf?.(relay.botId)?.name ?? relay.botId).filter(Boolean))]
          lines.push(`cancels ${preview.goalRelays.length} queued goal relay${preview.goalRelays.length === 1 ? '' : 's'}${names.length > 0 ? ` (${names.join(', ')})` : ''}`)
        }
        for (const message of preview.userMessages ?? []) addFact(`usermsg:${message.key}`)
        if ((preview.userMessages ?? []).length > 0) {
          const ids = preview.userMessages.map(message => message.inboxId ?? message.rpcId).filter(Boolean)
          lines.push(`cancels ${preview.userMessages.length} queued user message${preview.userMessages.length === 1 ? '' : 's'} waiting in the room${ids.length > 0 ? ` (${ids.join(', ')})` : ''}`)
        }
        for (const report of preview.reports ?? []) addFact(`report:${report.id}`)
        if ((preview.reports ?? []).length > 0) {
          const names = [...new Set(preview.reports.map(report => rt.botOf?.(report.botId)?.name ?? report.botId).filter(Boolean))]
          lines.push(`stops ${preview.reports.length} active group report${preview.reports.length === 1 ? '' : 's'}${names.length > 0 ? ` (${names.join(', ')})` : ''}`)
        }
        for (const post of preview.queuedPosts) addFact(`post:${post.key}`)
        if (preview.queuedPosts.length > 0) {
          lines.push(`cancels ${preview.queuedPosts.length} queued group post${preview.queuedPosts.length === 1 ? '' : 's'} waiting to be delivered`)
        }
        for (const invite of preview.invites) addFact(`invite:${invite}`)
        if (preview.invites.length > 0) {
          lines.push(`ends ${preview.invites.length} external invite${preview.invites.length === 1 ? '' : 's'} in the group`)
        }
        if (preview.invitesUnknown === true) {
          addFact('invites:unknown')
          lines.push('could not list every external invite that may be ended')
        }
        for (const seq of preview.dispatchSeqs) addFact(`dispatch:${seq}`)
        if (preview.dispatchSeqs.length > 0) {
          lines.push(`cancels ${preview.dispatchSeqs.length} pending group message dispatch${preview.dispatchSeqs.length === 1 ? '' : 'es'}`)
        }
      }
    }
    // stopping from inside the target room keeps the round itself; it only cancels
    // the other members' waiting places, listed through the preview above.
    const round = room !== undefined && !insideRoom && rt.roomActive?.(room.id) === true
    if (round) {
      lines.push('cancels the group\'s running round')
      facts.push('round')
    }
    if (lines.length === 0) {
      lines.push('nothing is running in the group right now')
      facts.push('none')
    }
  } else if (tool === 'stop_bot') {
    const pre = rt.guardPrecheck?.('stop_bot', args, exec)
    const target = pre?.target
    if (target !== undefined) {
      addFact(`bot:${target.id}`)
      const parts = []
      if (pre.running?.length > 0) parts.push(`${pre.running.length} running session${pre.running.length === 1 ? '' : 's'}`)
      if (pre.activeTasks?.length > 0) parts.push(`${pre.activeTasks.length} background task${pre.activeTasks.length === 1 ? '' : 's'}`)
      if (pre.openWorks?.length > 0) parts.push(`${pre.openWorks.length} open work${pre.openWorks.length === 1 ? '' : 's'}`)
      lines.push(`stops ${target.name}${parts.length > 0 ? ` and drops ${parts.join(', ')}` : ''}`)
      for (const sessionId of pre.running ?? []) addFact(`session:${sessionId}`)
      for (const task of pre.activeTasks ?? []) addFact(`task:${task.id}`)
      for (const work of pre.openWorks ?? []) addFact(`work:${work.workId}`)
      const descendants = pre.openDescendants ?? []
      for (const work of descendants) addDescendantFacts(work)
      if (descendants.length > 0) {
        lines.push(`also stops ${descendants.length} descendant work${descendants.length === 1 ? '' : 's'} (${descendants.map(work => work.workId).join(', ')})`)
      }
    } else {
      lines.push(`stops ${args?.bot ?? 'the Bot'} and drops work in flight`)
    }
  } else if (tool === 'delete_group') {
    const pre = rt.guardPrecheck?.('delete_group', args, exec)
    const room = pre?.room
    if (room !== undefined) {
      lines.push(`deletes the group chat "${room.name}"`)
      addFact(`room:${room.id}`)
      // `deleteRoomInner` cleans far more than delegation works: every coord work of
      // every kind (reports and chains included), open call children, archived
      // sessions, pending secret requests, queued inbox posts, external invites and
      // the goal. The delete preview reads that surface from the same sources.
      const del = rt.roomDeletePreview?.(room.id)
      if (del === undefined) {
        addFact('deletepreview:unknown')
        lines.push('cannot read what deleting this group would remove; the deletion may end more than shown')
        for (const id of [...(room.members ?? [])].sort()) addFact(`member:${id}`)
      } else {
        addFact(del.goal === null ? 'goal:none' : `goal:${del.goal}`)
        for (const id of del.members) addFact(`member:${id}`)
        for (const sid of del.sessionIds) addFact(`session:${sid}`)
        if (del.sessionIds.length > 0) lines.push(`archives ${del.sessionIds.length} session${del.sessionIds.length === 1 ? '' : 's'}`)
        for (const id of del.works) addFact(`work:${id}`)
        for (const sid of del.workSessionIds ?? []) addFact(`session:${sid}`)
        for (const turn of del.workTurns ?? []) addFact(`turn:${turn}`)
        if (del.works.length > 0) lines.push(`ends ${del.works.length} active coordination work${del.works.length === 1 ? '' : 's'}`)
        for (const key of del.queuedPostKeys) addFact(`post:${key}`)
        if (del.queuedPostKeys.length > 0) lines.push(`drops ${del.queuedPostKeys.length} queued group post${del.queuedPostKeys.length === 1 ? '' : 's'}`)
        for (const id of del.secretRequestIds) addFact(`secret:${id}`)
        if (del.secretRequestIds.length > 0) lines.push(`cancels ${del.secretRequestIds.length} pending secret request${del.secretRequestIds.length === 1 ? '' : 's'}`)
        for (const id of del.inviteIds) addFact(`invite:${id}`)
        if (del.inviteIds.length > 0) lines.push(`ends ${del.inviteIds.length} external invite${del.inviteIds.length === 1 ? '' : 's'}`)
        if (del.goal !== null) lines.push(`ends goal "${del.goalTitle ?? ''}"`)
        if (del.worksUnknown === true) {
          addFact('works:unknown')
          lines.push('may also end coordination work it could not list')
        }
        if (del.invitesUnknown === true) {
          addFact('invites:unknown')
          lines.push('may also end external invites it could not list')
        }
        if (del.queuedUnknown === true) {
          addFact('posts:unknown')
          lines.push('may also drop queued posts it could not list')
        }
      }
    } else {
      lines.push(`deletes the group chat ${args?.group ?? ''}`.trim())
    }
  } else if (tool === 'cancel_work') {
    const pre = rt.guardPrecheck?.('cancel_work', args, exec)
    const matches = pre?.matches ?? []
    if (matches.length > 0) {
      const refs = matches.map(item => item.work?.ref ? `#${item.work.ref}` : String(item.id)).sort()
      lines.push(`cancels work ${refs.join(', ')} and everything waiting on it`)
      for (const item of matches) addFact(`work:${item.id ?? item.work?.workId}`)
      const descendants = pre?.descendants ?? []
      for (const work of descendants) addDescendantFacts(work)
      if (descendants.length > 0) {
        lines.push(`also stops ${descendants.length} cascaded work${descendants.length === 1 ? '' : 's'} (${descendants.map(work => work.workId).join(', ')})`)
      }
    } else {
      lines.push('cancels the work and everything waiting on it')
    }
  }
  if (tool !== 'group_goal') facts.push(...lines)
  return { lines: [...new Set(lines)].sort(), facts: [...new Set(facts)].sort() }
}

export const describeImpact = async (rt, tool, args, exec) => (await impactOf(rt, tool, args, exec)).lines

// What a call is aimed at, so a receipt can tell two calls apart. Only the fields that
// choose the target take part: prose (`reason`, `title`, `summary`) and layout fields
// (`stages`, `constraints`) describe the request, not what the call would destroy, so
// changing them between the two calls must not void the receipt.
const TARGET_FIELDS = {
  group_goal: ['group'],
  stop_bot: ['bot'],
  delete_group: ['group'],
  cancel_work: ['target'],
}

// Recursively sort object keys while keeping array order; undefined members are left
// out so an omitted field and an explicit `undefined` hash the same. Arguments are JSON
// values, so there are no cycles to guard against.
const canonicalTarget = (value) => {
  if (Array.isArray(value)) return value.map(canonicalTarget)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalTarget(value[key])
    }
    return out
  }
  return value
}

export const targetOf = (tool, args) => {
  const fields = Object.hasOwn(TARGET_FIELDS, tool) ? TARGET_FIELDS[tool] : undefined
  const pick = {}
  if (fields !== undefined) {
    for (const key of fields) {
      if (args?.[key] !== undefined) pick[key] = canonicalTarget(args[key])
    }
  } else {
    // A policy without a whitelist keeps every non-confirm argument, canonicalised.
    for (const key of Object.keys(args ?? {})) {
      if (key !== 'confirm' && args[key] !== undefined) pick[key] = canonicalTarget(args[key])
    }
  }
  return JSON.stringify(Object.keys(pick).sort().map(key => [key, pick[key]]))
}

// Authorization comes before the impact list, never after it. The impact list names
// what is running in a group, and a member who may not stop anything must not be able
// to read that by asking to. Each entry answers with the same refusal the tool itself
// would give, or `undefined` when the caller may proceed.
//
// The refusal has to arrive the way the tool itself refuses: `stop_bot` throws, the
// others return a line. A gate that answered with a string where the tool throws would
// change the shape a caller sees, and the difference would show up as a broken tool
// rather than as a refusal.
//
// `describeImpact` is reached only once this returns `undefined`, so a refusal never
// carries a list and no receipt is issued for a call that cannot run.
// The caller's authority is checked first; this checks that the call could actually
// do something — the goal exists and may be stopped, the Bot has work to stop, the
// room exists and is idle, the work belongs to the caller. Same wording as the tool,
// so an impossible call is refused before it is shown a receipt.
export const precheckOf = (rt, tool, args, exec) => {
  if (tool === 'group_goal') {
    const sessionId = exec?.agent?.id
    const self = sessionId === undefined ? undefined : rt.selfOf?.(sessionId)
    const { room, error } = resolveCallRoom(rt, sessionId, self, args)
    if (error !== undefined) return error
    if (room === undefined) return 'No such group.'
    return rt.goalStopPrecheck?.(room, args)
  }
  const pre = rt.guardPrecheck?.(tool, args, exec)
  return pre?.refusal
}

export const authorizeOf = (rt, tool, args, exec) => {
  const sessionId = exec?.agent?.id
  const self = sessionId === undefined ? undefined : rt.selfOf?.(sessionId)
  if (tool === 'group_goal') {
    const member = self === undefined ? undefined : rt.botOf?.(self)
    if (member === undefined) return 'Only Bots on the team can use group_goal.'
    // The same resolution the impact list uses, so authority and the list can never be
    // about different rooms.
    if (String(args?.group ?? '').trim() === '' && rt.roomOf?.(rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.taskOwners?.get?.(sessionId)?.roomId) === undefined) {
      return 'group is required for stop.'
    }
    const { room, error: roomError } = resolveCallRoom(rt, sessionId, self, args)
    if (roomError !== undefined) return roomError
    if (room === undefined) return 'No such group.'
    if (rt.isMain?.(self) !== true && rt.isAdminOf?.(room, self) !== true) {
      // The wording is the tool's own, so a caller gets the same answer either side of
      // the gate and cannot tell whether a receipt was issued.
      const admin = room.members?.map(id => rt.botOf?.(id)).filter(Boolean).find(bot => rt.isAdminOf?.(room, bot.id))
      return admin !== undefined
        ? `Only ${admin.name}, the admin of "${room.name}", or a Main Bot changes its goal. Tell the admin in the group.`
        : `Only a Main Bot changes the goal of "${room.name}".`
    }
    return undefined
  }
  if (tool === 'stop_bot') {
    const sender = self === undefined ? undefined : rt.botOf?.(self)
    if (sender === undefined || rt.isMain?.(sender.id) !== true) return { throw: 'Only a Main Bot can stop other Bots.' }
    return undefined
  }
  if (tool === 'delete_group') {
    const sender = self === undefined ? undefined : rt.botOf?.(self)
    if (sender === undefined || rt.isMain?.(sender.id) !== true) return 'Only a Main Bot can delete group chats.'
    return undefined
  }
  if (tool === 'cancel_work') {
    if (self === undefined) return 'Only Bots on the team can use cancel_work.'
    return undefined
  }
  return undefined
}

// One room resolution for the whole file. `describeImpact` and `authorizeOf` used to
// resolve the caller's implicit room slightly differently — `authorizeOf` honoured
// `taskOwners`, `describeImpact` did not — so a caller in a background group-task
// session was authorized for one room and shown the impact of none. It certified
// "nothing is running in the group right now" over a room with work in it, and the
// confirmation then stopped that work. The two must not be able to drift again.
export const resolveCallRoom = (rt, sessionId, self, args) => {
  const ownRoomId = sessionId === undefined
    ? undefined
    : rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.taskOwners?.get?.(sessionId)?.roomId
  const own = rt.roomOf?.(ownRoomId)
  if (own !== undefined) return { room: own }
  const named = String(args?.group ?? '').trim()
  if (named === '') return { room: undefined }
  const picked = rt.pickRoom?.(args.group, self)
  if (picked?.error !== undefined) return { room: undefined, error: picked.error }
  return { room: picked?.room }
}

const receiptLine = (receipt, lines) => [
  GUARD_RECEIPT_PREFIX,
  '',
  ...lines.map(line => `- ${line}`),
  '',
  `If that is what you want, call the same tool again with confirm: "${receipt}".`,
  'It is good for this one call and this exact state of the group.',
].join('\n')

// Wrap one tool definition. The definition itself is kept whole: `output`, `render`
// and the rest stay the ones the tool declared, so the host validates and renders
// exactly what it did before. Only `execute` is replaced, and the replacement either
// refuses the call or hands the original arguments to the original executor, which
// keeps that executor responsible for validating the parameters.
// A definition this module already wrapped. Wrapping it twice puts a second gate
// behind the first: the outer one spends the receipt, the inner one then finds it
// gone and answers "already used", so the exact tool an Agent holds can never finish
// the call it just confirmed. This is not hypothetical — `index.js` guards the array
// once every module has installed, and the registration paths in `tools.js` guard
// again on their way to each Agent.
//
// The mark is a symbol so it never reaches a schema, a rendered argument list or a
// serialized copy of the tool. It travels through `{...def}` spreads, so a copy still
// counts as guarded.
export const GUARDED = Symbol.for('ds-bot.tool-guard.guarded')

// `confirm` has to be in the schema, or the model never learns the field exists and a
// strict client strips it before `execute` sees it — which would make the gate a loop
// the caller cannot leave. The property is optional: a call without it is the first
// call, and that one is supposed to arrive without a receipt.
const CONFIRM_FIELD = {
  type: 'string',
  description: 'The one-use receipt this tool returned instead of acting. Send it back to run the call.',
}

export const withConfirmParameter = (parameters) => {
  if (parameters === undefined || parameters === null || typeof parameters !== 'object') return parameters
  if (Array.isArray(parameters)) return parameters
  const properties = parameters.properties
  if (properties === undefined || properties === null || typeof properties !== 'object') return parameters
  if (properties.confirm !== undefined) return parameters
  return { ...parameters, properties: { ...properties, confirm: CONFIRM_FIELD } }
}

export const guardTool = (rt, def) => {
  const policy = NEEDS_RECEIPT.get(def?.name)
  if (policy === undefined) return def
  if (def[GUARDED] === true) return def
  const original = def.execute
  if (typeof original !== 'function') return def
  return {
    ...def,
    parameters: withConfirmParameter(def.parameters),
    [GUARDED]: true,
    async execute(args, exec) {
      if (policy.when(args, def) !== true) return original.call(def, args, exec)
      await rt.load?.()
      const now = Date.now()
      const receipts = receiptsOf(rt)
      pruneExpired(receipts, now)
      // An empty or whitespace-only confirmation is no confirmation: a client that
      // fills the optional field with "" must still get the first-call receipt.
      const skipped = (value) => {
        markGateSkipped(rt, exec?.callId)
        return value
      }
      const rawConfirm = typeof args?.confirm === 'string' ? args.confirm.trim() : undefined
      const given = rawConfirm === undefined || rawConfirm === '' ? undefined : rawConfirm
      let presented = given === undefined ? undefined : receipts.get(given)
      if (presented !== undefined && now - presented.at > RECEIPT_TTL_MS) {
        receipts.delete(given)
        presented = undefined
      }
      // A receipt belongs to the tool that issued it. Presenting it to another tool is
      // invalid rather than stale, and leaves it usable for its own tool.
      if (presented !== undefined && presented.tool !== def.name) {
        return skipped(`${GUARD_INVALID_PREFIX} It was issued for another tool. Ask that tool to show its list, or call this tool again without confirm.`)
      }
      // A presented receipt is spent by the attempt itself, before any refusal is
      // decided: a refused attempt must not leave a receipt that works once the state
      // becomes available again. The `presented` copy taken above is still compared.
      if (given !== undefined) receipts.delete(given)
      // Refuse before showing anything: the impact list is group state, and a caller
      // who cannot run this call must not be able to read it by asking for a receipt.
      const denied = authorizeOf(rt, def.name, args, exec)
      if (denied !== undefined) {
        markGateSkipped(rt, exec?.callId)
        if (denied.throw !== undefined) throw new Error(denied.throw)
        return denied
      }
      const blocked = precheckOf(rt, def.name, args, exec)
      if (blocked !== undefined) {
        markGateSkipped(rt, exec?.callId)
        if (typeof blocked === 'object' && blocked.throw !== undefined) throw new Error(blocked.throw)
        return blocked
      }
      const { lines, facts } = await impactOf(rt, def.name, args, exec)
      // The impact list awaited a cold Session's inbox; re-check the tool's own
      // preconditions now, in the same tick as the measurement, before issuing or
      // accepting a receipt. A refusal spends the receipt (already deleted above) and
      // behaves exactly like the tool's own refusal.
      const reblocked = precheckOf(rt, def.name, args, exec)
      if (reblocked !== undefined) {
        markGateSkipped(rt, exec?.callId)
        if (typeof reblocked === 'object' && reblocked.throw !== undefined) throw new Error(reblocked.throw)
        return reblocked
      }
      // The snapshot hashes the stable facts, not the display lines: who would be
      // stopped, which tool would do it, and what it is aimed at. Display detail that
      // moves while the caller reads (a member's current step) is shown above and
      // deliberately excluded, or a receipt would expire under a caller who read it
      // correctly and merely took their time.
      const snapshot = hashImpact([def.name, impactScope(rt, def.name, args, exec), ...facts, targetOf(def.name, args)])
      if (given === undefined) {
        // A receipt has to be unguessable: the impact list is public to anyone who can
        // call the tool, so a derived id could be computed instead of read.
        const receipt = `receipt-${randomBytes(16).toString('hex')}`
        // Bound the store per runtime: evict the oldest receipt before inserting so a
        // burst of unconfirmed calls cannot grow it without limit.
        if (receipts.size >= RECEIPT_MAX) receipts.delete(receipts.keys().next().value)
        receipts.set(receipt, { snapshot, at: now, tool: def.name })
        return skipped(receiptLine(receipt, lines))
      }
      if (presented === undefined) {
        return skipped(`${GUARD_INVALID_PREFIX} It was already used, or it was issued more than a few `
          + 'minutes ago. Call the tool again without confirm to see what it will do.')
      }
      if (presented.snapshot !== snapshot) {
        // The room moved while the caller was reading. The list they saw is no longer
        // the list this call would act on, so the receipt does not transfer.
        return skipped([
          GUARD_STALE_PREFIX,
          '',
          'It would now do this:',
          ...lines.map(line => `- ${line}`),
          '',
          'Read that and send the call again with a fresh confirmation.',
        ].join('\n'))
      }
      return original.call(def, args, exec)
    },
  }
}

// The tools the gate is holding, read off the definitions themselves rather than off
// the list of names: a tool that is in `NEEDS_RECEIPT` but came through unguarded is
// exactly the failure this exposes. A guard that silently stopped wrapping would
// otherwise look identical to a guard with nothing to do.
export const guardedNames = (teamTools) => (teamTools ?? [])
  .filter(tool => tool?.[GUARDED] === true)
  .map(tool => tool.name)

// Policies that no tool in the list is enforcing. Empty is the only good answer, and a
// test asserts it: it catches both a name that drifted away from its tool and a tool
// that reached an Agent without going through `guardTool`.
export const unguarded = (teamTools) => {
  const held = new Set(guardedNames(teamTools))
  return [...NEEDS_RECEIPT.keys()].filter(name => !held.has(name))
}
