// Group goals: one outcome the whole group works toward, checked stage by stage.
// The state lives on the room (room.goal, archived into room.pastGoals), the admin
// runs it with the group_goal tool, the user steers it from the goal endpoints,
// and the relay wakes the admin when nothing runs and the goal is not done.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GOAL_IDLE_NUDGES, GOAL_STAGE_REWORK_LIMIT, SOURCE_KIND } from './constants.js'
import { goalSkillPath } from './goal-skills.js'
import { headOf } from './text.js'
import { output } from './tools.js'

const TITLE_MAX = 80
const BRIEF_MAX = 2000
const TEXT_MAX = 2000
const RULE_MAX = 300
const RULES_MAX = 20
const STAGES_MAX = 20
const STAGE_TITLE_MAX = 80
const STAGE_ACCEPTANCE_MAX = 1000
const TASKS_MAX = 12
const TASK_MAX = 500
const NOTE_MAX = 300
const REASON_MAX = 300
const FEEDBACK_MAX = 1000
const EVENT_TEXT_MAX = 300
const EVENTS_MAX = 50
const PAST_MAX = 5

const tooLong = (what, max) => `${what} is too long: at most ${max}.`
const tooMany = (what, max) => `At most ${max} ${what}.`
const required = (field, action) => `${field} is required for ${action}.`
const noGoal = room => `"${room.name}" has no goal. Start one with group_goal draft or start.`
const wrongState = (room, goal, action, allowed) => `The goal of "${room.name}" is ${goal.status}; ${action} needs it to be ${allowed}.`
const pausedRun = room => `The goal of "${room.name}" is paused. The user resumes it; until then, talk with the user and write their corrections in with revise.`
const allPassed = room => `Every stage of "${room.name}" has passed. Call group_goal complete with the evidence and a summary.`

export const TASK_LABEL = { pending: 'not started', working: 'working', reported: 'reported', done: 'done' }

const goalId = () => `goal-${randomUUID().replace(/-/g, '').slice(0, 8)}`

// The goal's own stamp on every change: a new revision the client polls, the
// change in its event list, and the idle bookkeeping reset.
export function touchGoal(goal, event, now = Date.now(), { keepNudges = false } = {}) {
  goal.revision += 1
  goal.updatedAt = now
  if (!keepNudges) {
    goal.nudges = 0
    delete goal.idle
  }
  if (event !== undefined) goal.events = [...(goal.events ?? []), { at: now, ...event }].slice(-EVENTS_MAX)
}

export function archiveGoal(room) {
  const goal = room.goal
  if (goal === undefined) return
  room.pastGoals = [...(room.pastGoals ?? []), goal].slice(-PAST_MAX)
  delete room.goal
}

function newGoal({ brief = '', title, by = 'user', event = 'draft' } = {}, now) {
  const text = String(brief).trim()
  const goal = {
    id: goalId(),
    revision: 0,
    status: 'drafting',
    title: (title !== undefined && String(title).trim() !== '' ? String(title).trim() : text.split('\n')[0]).slice(0, TITLE_MAX),
    ...(text !== '' ? { brief: text.slice(0, BRIEF_MAX) } : {}),
    objective: '',
    acceptance: '',
    constraints: [],
    stages: [],
    current: -1,
    nudges: 0,
    by,
    createdAt: now,
    updatedAt: now,
    events: [],
    // Stage and task ids are never reused inside a goal, not even by a revise
    // that drops the stages they were on.
    counter: { stage: 0, task: 0 },
  }
  if (event !== undefined) touchGoal(goal, { kind: event, by }, now)
  return goal
}

// What every task's bot must be: a current member, named exactly. `memberOf`
// resolves a name to the member or undefined; `memberNames` is for the refusal.
function cleanStages(room, list, action, memberOf, memberNames) {
  if (!Array.isArray(list) || list.length === 0) return { error: required('stages', action) }
  if (list.length > STAGES_MAX) return { error: tooMany('stages', STAGES_MAX) }
  const stages = []
  for (const [index, item] of list.entries()) {
    const n = index + 1
    const title = String(item?.title ?? '').trim()
    if (title === '') return { error: required(`stage ${n} title`, action) }
    if (title.length > STAGE_TITLE_MAX) return { error: tooLong(`stage ${n} title`, STAGE_TITLE_MAX) }
    const acceptance = String(item?.acceptance ?? '').trim()
    if (acceptance === '') return { error: required(`stage ${n} acceptance`, action) }
    if (acceptance.length > STAGE_ACCEPTANCE_MAX) return { error: tooLong(`stage ${n} acceptance`, STAGE_ACCEPTANCE_MAX) }
    const items = Array.isArray(item?.tasks) ? item.tasks : []
    if (items.length === 0) return { error: required(`stage ${n} tasks`, action) }
    if (items.length > TASKS_MAX) return { error: tooMany(`tasks in stage ${n}`, TASKS_MAX) }
    const tasks = []
    for (const entry of items) {
      const name = String(entry?.bot ?? '').trim()
      const task = String(entry?.task ?? '').trim()
      if (task === '') return { error: required(`a task of stage ${n}`, action) }
      if (task.length > TASK_MAX) return { error: tooLong(`a task in stage ${n}`, TASK_MAX) }
      const bot = memberOf(name)
      if (bot === undefined) return { error: `${name} is not a member of "${room.name}". Members: ${memberNames.join(', ')}.` }
      tasks.push({ botId: bot.id, task })
    }
    stages.push({ title, acceptance, tasks })
  }
  return { stages }
}

function cleanConstraints(list, action) {
  if (list === undefined) return {}
  if (!Array.isArray(list)) return { error: required('constraints', action) }
  if (list.length > RULES_MAX) return { error: tooMany('constraints', RULES_MAX) }
  const constraints = []
  for (const item of list) {
    const text = String(item ?? '').trim()
    if (text === '') continue
    if (text.length > RULE_MAX) return { error: tooLong('a constraint', RULE_MAX) }
    constraints.push(text)
  }
  return { constraints }
}

function cleanFields(input, fields) {
  for (const [field, max] of fields) {
    const value = input[field]
    if (value === undefined) continue
    if (String(value).trim().length > max) return { error: tooLong(field, max) }
  }
  return {}
}

// A cleaned stage becomes a stored one: fresh ids, tasks pending unless the same
// member had the same task in the stage this one replaces (a revise keeps it).
function buildStage(goal, stage, position, previous, status) {
  return {
    id: `s${++goal.counter.stage}`,
    title: stage.title,
    acceptance: stage.acceptance,
    status,
    tasks: stage.tasks.map((task) => {
      const kept = previous?.tasks.find(old => old.botId === task.botId && old.task === task.task)
      return { id: `t${++goal.counter.task}`, ...task, status: kept?.status ?? 'pending' }
    }),
    reworks: 0,
  }
}

export function draftGoal(room, { brief = '', title, by = 'user' } = {}, now = Date.now()) {
  const goal = room.goal
  if (goal !== undefined && (goal.status === 'active' || goal.status === 'paused')) {
    return { error: wrongState(room, goal, 'draft', 'new or drafting') }
  }
  const text = String(brief ?? '').trim()
  if (text === '') return { error: required('brief', 'draft') }
  if (text.length > BRIEF_MAX) return { error: tooLong('brief', BRIEF_MAX) }
  const cut = cleanFields({ title }, [['title', TITLE_MAX]])
  if (cut.error !== undefined) return cut
  if (goal?.status === 'complete' || goal?.status === 'stopped') archiveGoal(room)
  const drafting = room.goal?.status === 'drafting' ? room.goal : undefined
  if (drafting !== undefined) {
    drafting.brief = text
    drafting.title = (title !== undefined && String(title).trim() !== '' ? String(title).trim() : text.split('\n')[0]).slice(0, TITLE_MAX)
    touchGoal(drafting, { kind: 'draft', by, text: headOf(text, EVENT_TEXT_MAX) }, now)
    return { goal: drafting, reply: { event: 'draft', title: drafting.title, count: drafting.stages.length } }
  }
  const next = newGoal({ brief: text, title, by }, now)
  room.goal = next
  return { goal: next, reply: { event: 'draft', title: next.title, count: 0 } }
}

export function startGoal(room, input, by, memberOf, memberNames, now = Date.now()) {
  const goal = room.goal
  if (goal !== undefined && (goal.status === 'active' || goal.status === 'paused')) {
    return { error: wrongState(room, goal, 'start', 'new or drafting') }
  }
  const objective = String(input.objective ?? '').trim()
  if (objective === '') return { error: required('objective', 'start') }
  const acceptance = String(input.acceptance ?? '').trim()
  if (acceptance === '') return { error: required('acceptance', 'start') }
  const cut = cleanFields(input, [['objective', TEXT_MAX], ['acceptance', TEXT_MAX], ['title', TITLE_MAX]])
  if (cut.error !== undefined) return cut
  const rules = cleanConstraints(input.constraints, 'start')
  if (rules.error !== undefined) return rules
  const cleaned = cleanStages(room, input.stages, 'start', memberOf, memberNames)
  if (cleaned.error !== undefined) return cleaned
  if (goal?.status === 'complete' || goal?.status === 'stopped') archiveGoal(room)
  const draft = room.goal?.status === 'drafting' ? room.goal : undefined
  const next = draft ?? newGoal({ by, event: undefined }, now)
  if (draft === undefined) room.goal = next
  next.status = 'active'
  next.objective = objective
  next.acceptance = acceptance
  next.constraints = rules.constraints ?? []
  next.title = String(input.title ?? '').trim() || next.title || objective.split('\n')[0].slice(0, TITLE_MAX)
  delete next.brief
  next.stages = cleaned.stages.map((stage, index) => buildStage(next, stage, index, undefined, index === 0 ? 'active' : 'pending'))
  next.current = 0
  next.startedAt = now
  delete next.endedAt
  delete next.summary
  delete next.evidence
  delete next.reason
  delete next.pausedBy
  touchGoal(next, { kind: 'start', by }, now)
  return { goal: next, reply: { event: 'start', title: next.title, stage: 1, count: next.stages.length, next: next.stages[0].title } }
}

export function reviseGoal(room, input, by, memberOf, memberNames, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status !== 'active' && goal.status !== 'paused') return { error: wrongState(room, goal, 'revise', 'active or paused') }
  const reason = String(input.reason ?? '').trim()
  if (reason === '') return { error: required('reason', 'revise') }
  if (reason.length > FEEDBACK_MAX) return { error: tooLong('reason', FEEDBACK_MAX) }
  const cut = cleanFields(input, [['title', TITLE_MAX], ['objective', TEXT_MAX], ['acceptance', TEXT_MAX]])
  if (cut.error !== undefined) return cut
  if (input.objective !== undefined && String(input.objective).trim() === '') return { error: required('objective', 'revise') }
  if (input.acceptance !== undefined && String(input.acceptance).trim() === '') return { error: required('acceptance', 'revise') }
  const rules = cleanConstraints(input.constraints, 'revise')
  if (rules.error !== undefined) return rules
  // Everything validates before anything changes: a refused revise leaves the goal as it was.
  let cleaned
  let keep = []
  if (input.stages !== undefined) {
    cleaned = cleanStages(room, input.stages, 'revise', memberOf, memberNames)
    if (cleaned.error !== undefined) return cleaned
    keep = goal.stages.slice(0, Math.max(0, goal.current))
    if (keep.length + cleaned.stages.length > STAGES_MAX) return { error: tooMany('stages', STAGES_MAX) }
  }
  if (input.title !== undefined && String(input.title).trim() !== '') goal.title = String(input.title).trim()
  if (input.objective !== undefined) goal.objective = String(input.objective).trim()
  if (input.acceptance !== undefined) goal.acceptance = String(input.acceptance).trim()
  if (rules.constraints !== undefined) goal.constraints = rules.constraints
  if (cleaned !== undefined) {
    const previous = goal.stages[goal.current]
    const replacement = cleaned.stages.map((stage, index) => {
      const position = keep.length + index
      return buildStage(goal, stage, position, position === goal.current ? previous : undefined, position === goal.current ? 'active' : 'pending')
    })
    goal.stages = [...keep, ...replacement]
  }
  touchGoal(goal, { kind: 'revise', by, text: headOf(reason, EVENT_TEXT_MAX) }, now)
  return { goal, reply: { event: 'revise', title: goal.title, count: goal.stages.length, text: reason } }
}

export function taskGoal(room, input, by, memberOf, memberNames, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status !== 'active') return { error: wrongState(room, goal, 'task', 'active') }
  const number = input.stage === undefined ? goal.current + 1 : Number(input.stage)
  const stage = Number.isInteger(number) ? goal.stages[number - 1] : undefined
  if (stage === undefined) return { error: `The goal of "${room.name}" has no stage ${number}.` }
  const taskId = String(input.task_id ?? '').trim()
  const name = String(input.bot ?? '').trim()
  let task
  if (taskId !== '') {
    task = stage.tasks.find(item => item.id === taskId)
    if (task === undefined) return { error: `Stage ${number} of "${room.name}" has no task ${taskId}.` }
    if (name !== '') {
      const bot = memberOf(name)
      if (bot === undefined) return { error: `${name} is not a member of "${room.name}". Members: ${memberNames.join(', ')}.` }
      if (task.botId !== bot.id) return { error: `Task ${taskId} in stage ${number} of "${room.name}" does not belong to ${name}.` }
    }
  } else {
    if (name === '') return { error: required('bot', 'task') }
    const bot = memberOf(name)
    if (bot === undefined) return { error: `${name} is not a member of "${room.name}". Members: ${memberNames.join(', ')}.` }
    task = stage.tasks.find(item => item.botId === bot.id)
    if (task === undefined) return { error: `${name} has no task in stage ${number} of "${room.name}".` }
  }
  const status = input.status === undefined ? undefined : String(input.status)
  const note = input.note === undefined ? undefined : String(input.note).trim()
  if (status === undefined && note === undefined) return { error: required('status or note', 'task') }
  if (note !== undefined && note.length > NOTE_MAX) return { error: tooLong('note', NOTE_MAX) }
  if (status !== undefined) task.status = status
  if (note !== undefined) {
    if (note === '') delete task.note
    else task.note = note
  }
  touchGoal(goal, { kind: 'task', by, stage: stage.id, text: headOf(note ?? status, EVENT_TEXT_MAX) }, now, { keepNudges: true })
  return { goal }
}

export function passGoal(room, input, by, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status === 'paused') return { error: pausedRun(room) }
  if (goal.status !== 'active') return { error: wrongState(room, goal, 'pass', 'active') }
  const stage = goal.stages[goal.current]
  if (stage === undefined) return { error: allPassed(room) }
  const evidence = String(input.evidence ?? '').trim()
  if (evidence === '') return { error: required('evidence', 'pass') }
  if (evidence.length > TEXT_MAX) return { error: tooLong('evidence', TEXT_MAX) }
  stage.status = 'passed'
  stage.evidence = evidence
  stage.passedAt = now
  for (const task of stage.tasks) task.status = 'done'
  goal.current += 1
  const next = goal.stages[goal.current]
  if (next !== undefined) next.status = 'active'
  touchGoal(goal, { kind: 'pass', by, stage: stage.id, text: headOf(evidence, EVENT_TEXT_MAX) }, now)
  return { goal, reply: { event: 'pass', title: goal.title, stage: goal.current, count: goal.stages.length, ...(next !== undefined ? { next: next.title } : {}), text: evidence } }
}

export function reworkGoal(room, input, by, memberOf, memberNames, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status === 'paused') return { error: pausedRun(room) }
  if (goal.status !== 'active') return { error: wrongState(room, goal, 'rework', 'active') }
  const stage = goal.stages[goal.current]
  if (stage === undefined) return { error: allPassed(room) }
  const reason = String(input.reason ?? '').trim()
  if (reason === '') return { error: required('reason', 'rework') }
  if (reason.length > FEEDBACK_MAX) return { error: tooLong('reason', FEEDBACK_MAX) }
  let only
  if (input.bot !== undefined && String(input.bot).trim() !== '') {
    const name = String(input.bot).trim()
    only = memberOf(name)
    if (only === undefined) return { error: `${name} is not a member of "${room.name}". Members: ${memberNames.join(', ')}.` }
  }
  for (const task of stage.tasks) {
    if (only !== undefined && task.botId !== only.id) continue
    task.status = 'pending'
    delete task.note
  }
  stage.reworks += 1
  stage.reworksSinceResume = (stage.reworksSinceResume ?? 0) + 1
  stage.feedback = reason
  touchGoal(goal, { kind: 'rework', by, stage: stage.id, text: headOf(reason, EVENT_TEXT_MAX) }, now)
  if (stage.reworksSinceResume >= GOAL_STAGE_REWORK_LIMIT) {
    const pauseReason = `Paused after ${stage.reworksSinceResume} consecutive reworks on stage ${goal.current + 1} ("${stage.title}"). Review progress or resume to continue.`
    goal.status = 'paused'
    goal.pausedBy = 'system'
    goal.pauseCause = 'rework-limit'
    touchGoal(goal, { kind: 'pause', by: 'system', stage: stage.id, text: headOf(pauseReason, EVENT_TEXT_MAX) }, now)
    return {
      goal,
      autoPaused: true,
      reply: { event: 'pause', title: goal.title, count: goal.stages.length, text: pauseReason },
    }
  }
  return { goal, reply: { event: 'rework', title: goal.title, stage: goal.current + 1, count: goal.stages.length, text: reason } }
}

export function completeGoal(room, input, by, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status === 'paused') return { error: pausedRun(room) }
  if (goal.status !== 'active') return { error: wrongState(room, goal, 'complete', 'active') }
  const open = goal.stages.findIndex(stage => stage.status !== 'passed')
  if (open !== -1) return { error: `Stage ${open + 1} "${goal.stages[open].title}" has not passed yet. Pass every stage before complete.` }
  const evidence = String(input.evidence ?? '').trim()
  if (evidence === '') return { error: required('evidence', 'complete') }
  if (evidence.length > TEXT_MAX) return { error: tooLong('evidence', TEXT_MAX) }
  const summary = String(input.summary ?? '').trim()
  if (summary === '') return { error: required('summary', 'complete') }
  if (summary.length > TEXT_MAX) return { error: tooLong('summary', TEXT_MAX) }
  goal.status = 'complete'
  goal.summary = summary
  goal.evidence = evidence
  goal.endedAt = now
  touchGoal(goal, { kind: 'complete', by }, now)
  return { goal, reply: { event: 'complete', title: goal.title, count: goal.stages.length, text: summary } }
}

export function pauseGoal(room, by, now = Date.now(), reason) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status !== 'active') return { error: wrongState(room, goal, 'pause', 'active') }
  goal.status = 'paused'
  goal.pausedBy = by
  const text = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : undefined
  touchGoal(goal, { kind: 'pause', by, ...(text ? { text: headOf(text, EVENT_TEXT_MAX) } : {}) }, now)
  return { goal, reply: { event: 'pause', title: goal.title, count: goal.stages.length, ...(text ? { text } : {}) } }
}

export function resumeGoal(room, by, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (goal.status !== 'paused') return { error: wrongState(room, goal, 'resume', 'paused') }
  if (by !== 'user' && (goal.pauseCause === 'rework-limit' || goal.pausedBy === 'user')) {
    return { error: `The goal of "${room.name}" is paused and must be resumed by the user.` }
  }
  goal.status = 'active'
  delete goal.pausedBy
  delete goal.pauseCause
  const stage = goal.stages[goal.current]
  if (stage !== undefined) stage.reworksSinceResume = 0
  touchGoal(goal, { kind: 'resume', by }, now)
  return { goal, reply: { event: 'resume', title: goal.title, count: goal.stages.length } }
}

export function stopGoal(room, reason, by, now = Date.now()) {
  const goal = room.goal
  if (goal === undefined) return { error: noGoal(room) }
  if (!['drafting', 'active', 'paused'].includes(goal.status)) {
    return { error: wrongState(room, goal, 'stop', 'drafting, active or paused') }
  }
  const text = String(reason ?? '').trim()
  if (text === '') return { error: required('reason', 'stop') }
  if (text.length > REASON_MAX) return { error: tooLong('reason', REASON_MAX) }
  goal.status = 'stopped'
  goal.reason = text
  goal.endedAt = now
  touchGoal(goal, { kind: 'stop', by, text: headOf(text, EVENT_TEXT_MAX) }, now)
  return { goal, reply: { event: 'stop', title: goal.title, count: goal.stages.length, text } }
}

// Automatic task status, from what happens in the room rather than the tool:
// the admin calling a member moves its task to working, the member's answer
// moves it to reported, and a failure or a user stop puts it back to pending.
// No log line, no round reply — only a new revision.
export function markTasks(room, botId, from, to, note, now = Date.now(), { keepIdle = false } = {}) {
  const goal = room.goal
  if (goal?.status !== 'active') return false
  const stage = goal.stages[goal.current]
  if (stage === undefined) return false
  let changed = false
  for (const task of stage.tasks) {
    if (task.botId !== botId || task.status !== from) continue
    task.status = to
    if (note === undefined) delete task.note
    else task.note = note
    changed = true
  }
  if (!changed) return false
  goal.nudges = 0
  if (!keepIdle) delete goal.idle
  goal.revision += 1
  goal.updatedAt = now
  return true
}

const GOAL_FOLLOW_UP = 'When a completed delegation opens this turn, pass its work reference as follow_up_to for a distinct new task.'
const DUTY_ACTIVE = [
  'You run this goal. Assign pending tasks in the current stage to their members with delegate_work.',
  'When they report back, check the results against the stage\'s "done when" yourself or assign the review to a member with delegate_work.',
  'Call group_goal pass with the evidence, then assign the next stage\'s tasks with delegate_work. To send work back, call group_goal rework and use delegate_work to explain what is missing to the members who need to act.',
  GOAL_FOLLOW_UP,
  'Keep all work inside the objective and the rules. When the user corrects the direction, call group_goal revise first. Ask the user only for decisions you cannot make.',
].join(' ')
const DUTY_PASSED = 'Every stage passed. Check the overall "done when", then call group_goal complete with the evidence and a summary for the user.'
const DUTY_PAUSED = 'The user paused this goal. Do not hand out stage work or pass stages. Talk with the user, and write their corrections into the goal with group_goal revise. The user resumes it.'
const DUTY_PAUSED_SYSTEM = 'DS Bot automatically paused this goal after repeated reworks or missing admin. Do not hand out stage work, pass stages, or resume it yourself. Wait for the user to review and resume it.'
const dutyOf = goal => (goal.status === 'paused'
  ? (goal.pausedBy === 'system' ? DUTY_PAUSED_SYSTEM : DUTY_PAUSED)
  : goal.stages[goal.current] === undefined ? DUTY_PASSED : DUTY_ACTIVE)

const DUTY_DRAFT = [
  `Align with the user before you write it, following the goal-grill skill. If you have no skill loader, use your read tool to open ${JSON.stringify(goalSkillPath('goal-grill'))}.`,
  `1. Find the facts yourself (files, code, records) or use delegate_work for a specific question a member can answer. ${GOAL_FOLLOW_UP} Ask the user only for facts you cannot look up.`,
  '2. List the decisions only the user can make. Ask them in one message, numbered, each with your recommended answer, so the user can reply "as recommended". Skip this when nothing is open.',
  '3. Then call group_goal start: the objective, how to check it is done (commands, tests, files, evidence), the rules to keep, and the stages in order, each with its own check and its tasks for named members.',
].join('\n')
const NUDGE_LINE = 'Goal check from DS Bot: nothing is running in this group and the goal is not finished. Use delegate_work to assign pending tasks, check a stage whose members have reported, or complete the goal if every stage passed. If you are waiting for the user, reply [PASS].'
const RESUME_LINE = 'The user resumed the goal. Take the next step now.'

export function install(rt) {
  const { ctx } = rt

  const memberOf = room => (ref) => {
    const bot = rt.findBot(ref)
    return bot !== undefined && room.members.includes(bot.id) ? bot : undefined
  }
  const memberNames = room => room.members.map(id => rt.botOf(id)?.name).filter(Boolean)
  const nameOf = id => rt.botOf(id)?.name ?? 'a member'

  // The admin's ledger: the whole goal, for the prompt block and the tool's answer.
  function ledgerLines(goal) {
    const lines = [`Goal: ${goal.title}`, `Objective: ${goal.objective}`, `Done when: ${goal.acceptance}`]
    if (goal.constraints.length > 0) lines.push('Rules:', ...goal.constraints.map(rule => `- ${rule}`))
    lines.push('Stages:')
    goal.stages.forEach((stage, index) => {
      const n = index + 1
      if (stage.status === 'passed') lines.push(`[passed] ${n}. ${stage.title}`)
      else if (index === goal.current) {
        lines.push(`[current] ${n}. ${stage.title} — done when: ${stage.acceptance}`)
        const botCounts = new Map()
        for (const task of stage.tasks) botCounts.set(task.botId, (botCounts.get(task.botId) ?? 0) + 1)
        for (const task of stage.tasks) {
          const idTag = (botCounts.get(task.botId) ?? 0) > 1 && task.id ? ` (${task.id})` : ''
          lines.push(`  - ${nameOf(task.botId)}${idTag}: ${task.task} [${TASK_LABEL[task.status]}]${task.note ? ` — ${task.note}` : ''}`)
        }
        if (stage.reworks > 0) lines.push(`  Sent back ${stage.reworks} ${stage.reworks === 1 ? 'time' : 'times'}. Latest feedback: ${stage.feedback ?? ''}`)
      } else lines.push(`[next] ${n}. ${stage.title}: ${[...new Set(stage.tasks.map(task => nameOf(task.botId)))].join(', ')}`)
    })
    const corrections = (goal.events ?? []).filter(event => event.kind === 'revise' && event.text).slice(-3).map(event => event.text)
    if (corrections.length > 0) lines.push(`Latest corrections from the user: ${corrections.join(' / ')}`)
    return lines
  }

  // A member's share of the goal: the current stage and its own task in it.
  function memberLines(room, goal, member) {
    const count = goal.stages.length
    const stage = goal.stages[goal.current]
    const lines = [
      `The group works toward: ${goal.title} — ${headOf(goal.objective, 600)}`,
      ...(goal.constraints.length > 0 ? [`Rules: ${goal.constraints.join('; ')}`] : []),
    ]
    if (stage === undefined) lines.push('Every stage passed; the admin is checking the whole goal.')
    else {
      lines.push(`Current stage ${goal.current + 1} "${stage.title}", done when: ${stage.acceptance}`)
      const tasks = stage.tasks.filter(task => task.botId === member.id)
      if (tasks.length === 0) lines.push('You have no task in this stage.')
      else for (const task of tasks) lines.push(`Your task in it: ${task.task} (${TASK_LABEL[task.status]}).`)
    }
    lines.push('Work only toward this. When you finish your task, end your reply with the evidence: the files you changed, the commands you ran and what they printed.')
    if (goal.status === 'paused') lines.push('The goal is paused: finish only what you are doing now and start no new stage work.')
    return { lines, stage: `${stage === undefined ? count : goal.current + 1}/${count}` }
  }

  // The <group_goal> block in every round's prompt; nudge and resume add a line
  // after it for the admin. No block at all with no goal or a finished one.
  function goalBlock(room, member, { nudge = false, resume = false } = {}) {
    const goal = room.goal
    if (goal === undefined || goal.status === 'complete' || goal.status === 'stopped') return ''
    const isAdmin = rt.isAdminOf(room, member.id)
    let block
    if (goal.status === 'drafting') {
      block = isAdmin
        ? ['<group_goal status="drafting">', `The user wants this group to reach a goal: ${goal.brief ?? ''}`, DUTY_DRAFT, '</group_goal>'].join('\n')
        : ['<group_goal status="drafting">', `The admin is aligning a new goal for this group with the user: ${headOf(goal.brief ?? '', 300)}. Help with facts when you are asked.`, '</group_goal>'].join('\n')
    } else if (isAdmin) {
      block = [`<group_goal status="${goal.status}">`, ...ledgerLines(goal), dutyOf(goal), '</group_goal>'].join('\n')
    } else {
      const view = memberLines(room, goal, member)
      block = [`<group_goal status="${goal.status}" stage="${view.stage}">`, ...view.lines, '</group_goal>'].join('\n')
    }
    if (isAdmin && nudge) block += `\n${NUDGE_LINE}`
    if (isAdmin && resume) block += `\n${RESUME_LINE}`
    return block
  }

  // The tool's answer: the ledger as the caller sees it, without the block's tags.
  function goalLedger(room, member) {
    const goal = room.goal
    if (goal === undefined) return noGoal(room)
    if (goal.status === 'complete') return `Goal "${goal.title}" is complete.`
    if (goal.status === 'stopped') return `Goal "${goal.title}" was stopped${goal.reason ? `: ${goal.reason}` : ''}.`
    if (goal.status === 'drafting') {
      return rt.isAdminOf(room, member.id)
        ? `The user wants this group to reach a goal: ${goal.brief ?? ''}`
        : `The admin is aligning a new goal for this group with the user: ${headOf(goal.brief ?? '', 300)}. Help with facts when you are asked.`
    }
    if (rt.isAdminOf(room, member.id)) return ledgerLines(goal).join('\n')
    return memberLines(room, goal, member).lines.join('\n')
  }

  // Every non-task change is a group event: a notice the members read, which the
  // group chat shows as a goal row.
  const announce = (room, reply) => {
    rt.logRoom?.(room, { who: 'DS Bot', kind: 'notice', reason: 'goal', ...reply })
  }

  const isLiveRoom = room => room !== undefined && (typeof rt.roomOf !== 'function' || rt.roomOf(room.id) === room)

  // A goal message into the room's own Session, which relays it as a new round:
  // the user's draft request, a resume after the user continues, or an idle nudge.
  async function queueGoalRelay(room, goal, text, senderName = 'You', origin, { stopGen: capturedStopGen, goalId: capturedGoalId } = {}) {
    const exchangeId = randomUUID()
    const stopGen = Number.isInteger(capturedStopGen) ? capturedStopGen : (rt.roomStopGenOf?.(room.id) ?? 0)
    const goalId = capturedGoalId ?? room.goal?.id
    const isStaleGoalRelay = () => (
      !isLiveRoom(room)
      || (rt.roomStopGenOf?.(room.id) ?? 0) > stopGen
      || room.goal?.id !== goalId
      || room.goal?.status !== (goal === 'draft' ? 'drafting' : 'active')
    )
    if (isStaleGoalRelay()) return
    if (goal !== 'draft') rt.noteRoomRelayQueued?.(room.id, exchangeId)
    try {
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      if (isStaleGoalRelay()) {
        if (goal !== 'draft') rt.roomRelayTaken?.(room.id, exchangeId)
        return
      }
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: SOURCE_KIND, form: 'relay', role: 'goal', goal, goalId, exchangeId, stopGen, senderName, roomId: room.id, ...(origin?.via === undefined ? {} : { via: origin.via }) },
      }))
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      if (goal !== 'draft') rt.roomRelayTaken?.(room.id, exchangeId)
      throw error
    }
  }

  // When a group goal finishes or stops without a pending post_to_group report already
  // delivering to the primary Main Bot, send a short outcome report to that Main Bot's
  // own chat so it can inform the user (#1894).
  // `parked` is the third outcome worth telling the Main Bot about: a goal that gave up
  // waiting is not finished, but it now needs a second pair of eyes — the admin it was
  // nudging may simply not have seen the check. Without this, a parked goal goes silent
  // in a room where nobody else was told anything.
  function notifyMainGoalOutcome(room, goal, { by, fromOwnChat = false, skip = false, parked = false } = {}) {
    if (skip || !goal) return
    if (!isLiveRoom(room)) return
    if (!parked && goal.status !== 'complete' && goal.status !== 'stopped') return
    // A parked report waits on an await before it is sent, so the state it describes can move
    // out from under it: the user speaks, the goal is resumed, cleared or deleted. Only report
    // a park that is still a park.
    if (parked && !(goal.status === 'active' && goal.idle === true && room.goal === goal)) return
    const mainBotId = rt.state?.mainBotIds?.[0]
    if (mainBotId === undefined || rt.botOf(mainBotId) === undefined) return
    if (fromOwnChat && by === mainBotId) return
    if (rt.hasRoomReportFor?.(room.id, mainBotId) === true) return
    const stage = goal.stages?.[goal.current]
    // Every stage passed but the goal is still active: current is past the last stage, so
    // there is no stage to name and `pass` would be refused. Point at `complete` instead.
    const parkedText = stage === undefined
      ? `Goal "${goal.title}" in "${room.name}" is parked, not finished: every stage passed, but the final acceptance was never completed.\nAcceptance: ${goal.acceptance || '(none written)'}\nRead the evidence, then call group_goal with action "complete" and a summary, or say what is still missing.`
      : `Goal "${goal.title}" in "${room.name}" is parked, not finished: stage ${goal.current + 1} "${stage.title}" stopped moving after its checks went unanswered, so the room will not nudge again on its own.\nOpen tasks: ${(stage.tasks ?? []).filter(task => task.status !== 'done').map(task => task.task).join('; ') || 'none'}\nLook at the stage and either pass it with the evidence or say what is missing.`
    const text = parked
      ? parkedText
      : goal.status === 'complete'
        ? `Goal "${goal.title}" in "${room.name}" is complete.\nSummary: ${goal.summary}\nEvidence: ${goal.evidence}\nTell the user the outcome if it matters to them.`
        : `Goal "${goal.title}" in "${room.name}" was stopped${goal.reason ? `: ${goal.reason}` : ''}.\nTell the user if it matters to them.`
    void rt.deliver({
      toId: mainBotId,
      role: 'report',
      roomId: room.id,
      note: parked ? 'goal parked' : goal.status === 'complete' ? 'goal complete' : 'goal stopped',
      text,
    }).catch(error => rt.warn('ds-bot: goal outcome report for %s failed: %s', room.name, error))
  }

  const roomGoalQueues = new Map()
  // Monotonic per-room counter bumped on every `goalUserMessage` call before any
  // early return, so `goalDrive` aborts in `beforeCommit` if the user speaks while
  // `stage()` reverted `goal.idle`/`goal.nudges` during `writeFile`.
  /** @type {Map<string, number>} */
  const userMessageGens = new Map()
  const userMessageGenOf = roomId => userMessageGens.get(roomId) ?? 0
  // Async mutex per roomId. Runs uncontended operations synchronously into the
  // caller's frame (and keeps full async stack traces when contended) while
  // strictly serializing overlapping goal transactions on the same room.
  const withRoomGoalLock = async (roomId, operation) => {
    const prev = roomGoalQueues.get(roomId)
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const tail = prev === undefined ? gate : prev.then(() => gate)
    roomGoalQueues.set(roomId, tail)
    try {
      if (prev !== undefined) await prev
      return await operation()
    } finally {
      release()
      if (roomGoalQueues.get(roomId) === tail) roomGoalQueues.delete(roomId)
    }
  }

  const snapshotGoalState = (room) => ({
    hasGoal: Object.hasOwn(room, 'goal'),
    goal: room.goal === undefined ? undefined : structuredClone(room.goal),
    hasPastGoals: Object.hasOwn(room, 'pastGoals'),
    pastGoals: room.pastGoals === undefined ? undefined : structuredClone(room.pastGoals),
  })

  const shadowRoomForGoal = (room) => {
    const shadow = { ...room }
    if (Object.hasOwn(room, 'goal')) {
      shadow.goal = room.goal === undefined ? undefined : structuredClone(room.goal)
    } else {
      delete shadow.goal
    }
    if (Object.hasOwn(room, 'pastGoals')) {
      shadow.pastGoals = room.pastGoals === undefined ? undefined : structuredClone(room.pastGoals)
    } else {
      delete shadow.pastGoals
    }
    return shadow
  }

  const TX_STAGE_REFUSED = Symbol('goal-stage-refused')
  const TX_STAGE_SUPERSEDED = Symbol('goal-stage-superseded')
  const TX_STOP_SUPERSEDED = Symbol('goal-stop-superseded')
  const TX_CONFLICT_RETRY = Symbol('goal-conflict-retry')
  const MAX_GOAL_TX_ATTEMPTS = 4

  // Structural fingerprint of goal + admin state (excluding `members`), used by
  // `goalDrive` to distinguish a harmless roster change (such as adding a member)
  // or renewed room activity from a change to the goal or admin themselves.
  const goalCoreFingerprint = (room) => JSON.stringify({
    hasGoal: Object.hasOwn(room, 'goal'),
    goal: room.goal,
    hasPastGoals: Object.hasOwn(room, 'pastGoals'),
    pastGoals: room.pastGoals,
    admin: room.admin ?? null,
    adminAlive: room.admin !== undefined && room.admin !== null && typeof rt.botOf === 'function'
      ? rt.botOf(room.admin) !== undefined
      : null,
  })

  // Structural fingerprint of every room field that affects goal invariants or
  // can be mutated in place by unlocked synchronous helpers (`goalAdminCleared`,
  // `goalUserStopped`, `goalMemberRemoved`, `goalTask*`, `goalUserMessage`,
  // `updateRoom`, `deleteBot`) during `store.js`'s async writeFile window.
  const goalTxFingerprint = (room) => JSON.stringify({
    core: goalCoreFingerprint(room),
    members: Array.isArray(room.members) ? room.members : null,
  })

  const isRoomIdleFor = (room) => (
    (rt.workingInRoom?.(room) ?? []).length === 0
    && rt.roomBatchPending?.(room.id) !== true
    && (rt.roomInbox?.get?.(room.id)?.length ?? 0) === 0
  )

  // Persist a goal mutation transactionally through store.js's stage /
  // beforeCommit / commit (`syncRename: true`) contract so:
  // 1) uncommitted edits are never exposed to concurrent readers or coalesced saves,
  // 2) failed saves never leak into room.goal / room.pastGoals,
  // 3) unlocked synchronous mutators or room deletion/adopt() racing during the
  //    async writeFile window abort `replaceFile` in `beforeCommit` with zero
  //    disk overwrite and zero memory clobber (retrying boundedly against live
  //    state when `abortIfStale` is false, or exiting cleanly when true).
  // Minimal test doubles whose rt.save ignores stage/beforeCommit/commit still
  // commit cleanly after rt.save({ required: true, ... }) resolves while never
  // mutating room on error or stale/deleted room.
  async function commitGoalTransaction(room, mutate, { abortIfStale = false, expectedStopGen, guard, extraFingerprint } = {}) {
    const maxAttempts = abortIfStale ? 1 : MAX_GOAL_TX_ATTEMPTS
    const isStopGenStale = () => (
      Number.isInteger(expectedStopGen)
      && (rt.roomStopGenOf?.(room.id) ?? 0) !== expectedStopGen
    )
    const isGuardRejected = () => typeof guard === 'function' && guard() !== true
    const fullFingerprint = () => {
      const base = goalTxFingerprint(room)
      return typeof extraFingerprint === 'function' ? `${base}|${extraFingerprint()}` : base
    }
    const stoppedConcurrentlyOutcome = () => ({ error: 'The goal was stopped concurrently. Try again.', code: 'bot/stale' })

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (!isLiveRoom(room)) {
        return abortIfStale
          ? { outcome: { skip: true }, committed: false, superseded: true }
          : { outcome: { error: 'Unknown group chat' }, committed: false, superseded: false }
      }
      if (isStopGenStale()) {
        return { outcome: stoppedConcurrentlyOutcome(), committed: false, superseded: true }
      }
      if (isGuardRejected()) {
        return { outcome: { skip: true }, committed: false, superseded: true }
      }
      if (attempt > 0) {
        const readOnly = rt.readOnly?.()
        if (readOnly !== undefined) {
          return { outcome: { error: readOnly, code: 'bot/read-only' }, committed: false, superseded: false }
        }
      }

      const attemptGoalRef = room.goal
      const attemptPastRef = room.pastGoals
      const attemptFingerprint = fullFingerprint()
      const initialShadow = shadowRoomForGoal(room)
      let currentOutcome = mutate(initialShadow)
      if (currentOutcome?.error !== undefined || currentOutcome?.skip === true) {
        return { outcome: currentOutcome, committed: false, superseded: false }
      }
      let nextSnap = snapshotGoalState(initialShadow)

      const applyNext = () => {
        if (nextSnap.hasGoal) room.goal = nextSnap.goal === undefined ? undefined : structuredClone(nextSnap.goal)
        else delete room.goal
        if (nextSnap.hasPastGoals) room.pastGoals = nextSnap.pastGoals === undefined ? undefined : structuredClone(nextSnap.pastGoals)
        else delete room.pastGoals
      }

      let staged = false
      let stagedGoalRef = attemptGoalRef
      let stagedPastRef = attemptPastRef
      let stagedFingerprint = attemptFingerprint
      let committed = false
      let committedGoal
      let superseded = false
      let conflict = false
      let stageRefusedOutcome
      let activeRevert

      const matchesExpected = (goalRef, pastRef, fingerprint) => (
        room.goal === goalRef
        && room.pastGoals === pastRef
        && fullFingerprint() === fingerprint
      )

      const stage = () => {
        if (staged) return activeRevert
        if (!isLiveRoom(room)) {
          if (abortIfStale) {
            superseded = true
            throw Object.assign(new Error('goal room is no longer live'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
          }
          stageRefusedOutcome = { error: 'Unknown group chat' }
          throw Object.assign(new Error('goal room is no longer live'), { [TX_STAGE_REFUSED]: true, retryStage: true })
        }
        if (isStopGenStale()) {
          superseded = true
          stageRefusedOutcome = stoppedConcurrentlyOutcome()
          throw Object.assign(new Error('goal stopped concurrently before stage'), { [TX_STOP_SUPERSEDED]: true, retryStage: true })
        }
        if (isGuardRejected()) {
          superseded = true
          throw Object.assign(new Error('goal transaction guard no longer holds before stage'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
        }
        if (!matchesExpected(attemptGoalRef, attemptPastRef, attemptFingerprint)) {
          if (abortIfStale) {
            superseded = true
            throw Object.assign(new Error('goal state superseded before stage'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
          }
          const liveShadow = shadowRoomForGoal(room)
          const recomputed = mutate(liveShadow)
          if (recomputed?.error !== undefined || recomputed?.skip === true) {
            stageRefusedOutcome = recomputed
            throw Object.assign(new Error('goal mutation no longer applicable'), { [TX_STAGE_REFUSED]: true, retryStage: true })
          }
          currentOutcome = recomputed
          nextSnap = snapshotGoalState(liveShadow)
        }
        stagedGoalRef = room.goal
        stagedPastRef = room.pastGoals
        stagedFingerprint = fullFingerprint()

        const hadGoal = Object.hasOwn(room, 'goal')
        const prevGoal = room.goal
        const hadPastGoals = Object.hasOwn(room, 'pastGoals')
        const prevPastGoals = room.pastGoals
        staged = true
        applyNext()
        activeRevert = () => {
          if (!staged) return
          staged = false
          activeRevert = undefined
          if (hadGoal) room.goal = prevGoal
          else delete room.goal
          if (hadPastGoals) room.pastGoals = prevPastGoals
          else delete room.pastGoals
        }
        return activeRevert
      }

      const beforeCommit = () => {
        if (!isLiveRoom(room)) {
          if (abortIfStale) {
            superseded = true
            throw Object.assign(new Error('goal room is no longer live before commit'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
          }
          stageRefusedOutcome = { error: 'Unknown group chat' }
          throw Object.assign(new Error('goal room is no longer live before commit'), { [TX_STAGE_REFUSED]: true, retryStage: true })
        }
        if (isStopGenStale()) {
          superseded = true
          stageRefusedOutcome = stoppedConcurrentlyOutcome()
          throw Object.assign(new Error('goal stopped concurrently before commit'), { [TX_STOP_SUPERSEDED]: true, retryStage: true })
        }
        if (isGuardRejected()) {
          superseded = true
          throw Object.assign(new Error('goal transaction guard no longer holds before commit'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
        }
        if (!matchesExpected(stagedGoalRef, stagedPastRef, stagedFingerprint)) {
          if (abortIfStale) {
            superseded = true
            throw Object.assign(new Error('goal state superseded before commit'), { [TX_STAGE_SUPERSEDED]: true, retryStage: true })
          }
          conflict = true
          throw Object.assign(new Error('goal state changed concurrently before commit'), { [TX_CONFLICT_RETRY]: true, retryStage: true })
        }
      }

      const commit = () => {
        if (committed || superseded || conflict) return
        if (!isLiveRoom(room)) {
          if (abortIfStale) {
            superseded = true
            return
          }
          stageRefusedOutcome = { error: 'Unknown group chat' }
          return
        }
        if (isStopGenStale()) {
          superseded = true
          stageRefusedOutcome = stoppedConcurrentlyOutcome()
          return
        }
        if (isGuardRejected()) {
          superseded = true
          return
        }
        if (!matchesExpected(stagedGoalRef, stagedPastRef, stagedFingerprint)) {
          if (abortIfStale) {
            superseded = true
            return
          }
          conflict = true
          return
        }
        committed = true
        applyNext()
        committedGoal = room.goal
      }

      try {
        // Use atomic flushed rename (`syncRename: true`) matching all other single-store
        // `state.json` transactional writers (`roster.js`, `computer/index.js`, `capabilities.js`,
        // `memory.js`). `requireDurable: true` is intentionally reserved for cross-store
        // credential-swap barriers (`im/index.js`): on POSIX filesystems where directory fsync
        // returns EINVAL/ENOTSUP, `requireDurable` rejects with `EDURABILITY` (`published: true`)
        // AFTER `renameSync` + `commit()` have already published the new goal state, which would
        // strand an already-committed goal without its post-commit relay/stopWork/announcement.
        await rt.save({ required: true, stage, beforeCommit, commit, syncRename: true })
      } catch (error) {
        if (staged) activeRevert?.()
        if (error?.[TX_STOP_SUPERSEDED] === true) {
          return {
            outcome: stageRefusedOutcome ?? stoppedConcurrentlyOutcome(),
            committed: false,
            superseded: true,
          }
        }
        if (error?.[TX_STAGE_SUPERSEDED] === true) {
          return { outcome: { ...currentOutcome, goal: room.goal }, committed: false, superseded: true }
        }
        if (error?.[TX_STAGE_REFUSED] === true) {
          return { outcome: stageRefusedOutcome, committed: false, superseded: false }
        }
        if (error?.[TX_CONFLICT_RETRY] === true) {
          continue
        }
        const readOnly = rt.readOnly?.()
        if (error?.code === 'bot/read-only' || readOnly !== undefined) {
          return {
            outcome: { error: readOnly ?? error?.message ?? 'Host is read-only', code: 'bot/read-only' },
            committed: false,
            superseded: false,
          }
        }
        throw error
      }

      if (!committed && !superseded && !conflict && stageRefusedOutcome === undefined) {
        commit()
      }
      if (superseded) {
        return {
          outcome: stageRefusedOutcome ?? { ...currentOutcome, goal: room.goal },
          committed: false,
          superseded: true,
        }
      }
      if (stageRefusedOutcome !== undefined) {
        return { outcome: stageRefusedOutcome, committed: false, superseded: false }
      }
      if (conflict) {
        continue
      }
      return {
        outcome: { ...currentOutcome, goal: committedGoal },
        committed: true,
        superseded: false,
      }
    }

    return {
      outcome: { error: 'The goal changed concurrently. Try again.', code: 'bot/stale' },
      committed: false,
      superseded: false,
    }
  }

  const flushRoomLog = (room) => {
    if (typeof rt.save !== 'function') return Promise.resolve()
    return Promise.resolve()
      .then(() => rt.save())
      .catch((error) => {
        rt.warn('ds-bot: saving goal notice for %s failed: %s', room.name, error)
      })
  }

  // goal-draft { roomId, text }: the user's one-line ask opens a drafting goal.
  // `origin` marks an external channel's ask (the API passes via 'api') so the
  // ledger line it becomes is never mistaken for the owner's own words.
  async function goalDraft(roomId, text, origin) {
    const initialReadOnly = rt.readOnly?.()
    if (initialReadOnly !== undefined) return { error: initialReadOnly, code: 'bot/read-only' }
    const initialRoom = rt.roomOf(roomId)
    if (initialRoom === undefined) return { error: 'Unknown group chat' }
    const canonicalId = initialRoom.id
    const input = String(text ?? '').trim()
    if (input === '' || input.length > BRIEF_MAX) return { error: 'Write what this group should achieve, in at most 2000 characters.', code: 'bot/invalid' }

    const committed = await withRoomGoalLock(canonicalId, async () => {
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) return { error: readOnly, code: 'bot/read-only' }
      const room = rt.roomOf(canonicalId)
      if (room === undefined) return { error: 'Unknown group chat' }
      const entryStopGen = rt.roomStopGenOf?.(room.id) ?? 0
      const tx = await commitGoalTransaction(room, (shadow) => {
        const admin = shadow.members.map(rt.botOf).filter(Boolean).find(bot => rt.isAdminOf(shadow, bot.id))
        if (admin === undefined) return { error: 'This group has no admin. Set one in the group settings first.' }
        if (shadow.goal !== undefined && (shadow.goal.status === 'active' || shadow.goal.status === 'paused')) {
          return { error: 'This group already has a goal. Stop it first.' }
        }
        return draftGoal(shadow, { brief: input, by: 'user' })
      }, { expectedStopGen: entryStopGen })
      if (!tx.committed) {
        return tx.outcome?.error !== undefined ? tx.outcome : { error: 'The goal has changed. Look again.', code: 'bot/stale' }
      }
      const goalId = tx.outcome.goal?.id ?? room.goal?.id
      announce(room, tx.outcome.reply)
      const logFlush = flushRoomLog(room)
      return { room, entryStopGen, goalId, logFlush }
    })
    if (committed.error !== undefined) return committed
    try {
      await queueGoalRelay(committed.room, 'draft', `[Goal request]\n${input}`, 'You', origin, { stopGen: committed.entryStopGen, goalId: committed.goalId })
    } finally {
      await committed.logFlush
    }
    return {}
  }

  // goal-control { roomId, goalId, action, stopWork? }: the user's pause, resume,
  // stop and clear from the goal panel.
  async function goalControl(roomId, body = {}, origin = undefined) {
    const initialReadOnly = rt.readOnly?.()
    if (initialReadOnly !== undefined) return { error: initialReadOnly, code: 'bot/read-only' }
    const initialRoom = rt.roomOf(roomId)
    if (initialRoom === undefined) return { error: 'Unknown group chat' }
    const canonicalId = initialRoom.id

    const expectedGoalId = String(body.goalId ?? '')
    const committed = await withRoomGoalLock(canonicalId, async () => {
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) return { error: readOnly, code: 'bot/read-only' }
      const room = rt.roomOf(canonicalId)
      if (room === undefined) return { error: 'Unknown group chat' }
      const goal = room.goal
      if (goal === undefined || goal.id !== expectedGoalId) return { error: 'The goal has changed. Look again.', code: 'bot/stale' }
      const action = String(body.action ?? '')
      if (action === 'pause') {
        if (goal.status !== 'active') return { error: wrongState(room, goal, 'pause', 'active') }
        const tx = await commitGoalTransaction(room, (shadow) => {
          const cur = shadow.goal
          if (cur === undefined || cur.id !== expectedGoalId) return { error: 'The goal has changed. Look again.', code: 'bot/stale' }
          return pauseGoal(shadow, 'user')
        })
        if (!tx.committed) {
          return tx.outcome?.error !== undefined ? tx.outcome : { error: 'The goal has changed. Look again.', code: 'bot/stale' }
        }
        announce(room, tx.outcome.reply)
        return { action, room, goalId: tx.outcome.goal?.id ?? expectedGoalId, logFlush: flushRoomLog(room) }
      }
      if (action === 'resume') {
        if (goal.status !== 'paused') return { error: wrongState(room, goal, 'resume', 'paused') }
        const admin = room.members.map(rt.botOf).filter(Boolean).find(bot => rt.isAdminOf(room, bot.id))
        if (admin === undefined) return { error: 'This group has no admin. Set one in the group settings first.' }
        const entryStopGen = rt.roomStopGenOf?.(room.id) ?? 0
        const tx = await commitGoalTransaction(room, (shadow) => {
          const cur = shadow.goal
          if (cur === undefined || cur.id !== expectedGoalId) return { error: 'The goal has changed. Look again.', code: 'bot/stale' }
          if (cur.status !== 'paused') return { error: wrongState(shadow, cur, 'resume', 'paused') }
          const liveAdmin = shadow.members.map(rt.botOf).filter(Boolean).find(bot => rt.isAdminOf(shadow, bot.id))
          if (liveAdmin === undefined) return { error: 'This group has no admin. Set one in the group settings first.' }
          return resumeGoal(shadow, 'user')
        }, { expectedStopGen: entryStopGen })
        if (!tx.committed) {
          return tx.outcome?.error !== undefined ? tx.outcome : { error: 'The goal has changed. Look again.', code: 'bot/stale' }
        }
        rt.clearRoomIdleStreak?.(room.id)
        announce(room, tx.outcome.reply)
        return { action, room, entryStopGen, goalId: tx.outcome.goal?.id ?? expectedGoalId, logFlush: flushRoomLog(room) }
      }
      if (action === 'stop') {
        if (!['drafting', 'active', 'paused'].includes(goal.status)) return { error: wrongState(room, goal, 'stop', 'drafting, active or paused') }
        const tx = await commitGoalTransaction(room, (shadow) => {
          const cur = shadow.goal
          if (cur === undefined || cur.id !== expectedGoalId) return { error: 'The goal has changed. Look again.', code: 'bot/stale' }
          return stopGoal(shadow, 'Stopped by the user', 'user')
        })
        if (!tx.committed) {
          return tx.outcome?.error !== undefined ? tx.outcome : { error: 'The goal has changed. Look again.', code: 'bot/stale' }
        }
        announce(room, tx.outcome.reply)
        return { action, room, goal: tx.outcome.goal, goalId: tx.outcome.goal?.id ?? expectedGoalId, logFlush: flushRoomLog(room) }
      }
      if (action === 'clear') {
        if (goal.status === 'active' || goal.status === 'paused') {
          return { error: `The goal of "${room.name}" is ${goal.status}; clear needs it to be drafting, complete or stopped.` }
        }
        const tx = await commitGoalTransaction(room, (shadow) => {
          const cur = shadow.goal
          if (cur === undefined || cur.id !== expectedGoalId) return { error: 'The goal has changed. Look again.', code: 'bot/stale' }
          if (cur.status === 'active' || cur.status === 'paused') {
            return { error: `The goal of "${shadow.name}" is ${cur.status}; clear needs it to be drafting, complete or stopped.` }
          }
          if (cur.status === 'drafting') delete shadow.goal
          else archiveGoal(shadow)
          return {}
        })
        if (!tx.committed) {
          return tx.outcome?.error !== undefined ? tx.outcome : { error: 'The goal has changed. Look again.', code: 'bot/stale' }
        }
        return { action, room }
      }
      return { error: 'Nothing to do', code: 'bot/invalid' }
    })

    if (committed.error !== undefined) return committed
    try {
      if (committed.action === 'pause') {
        const stillPaused = isLiveRoom(committed.room)
          && committed.room.goal?.id === committed.goalId
          && committed.room.goal?.status === 'paused'
        if (body.stopWork === true) {
          if (stillPaused) await rt.stopRoomWork(committed.room.id)
        } else if (stillPaused) {
          void rt.settleRoomReports?.(committed.room.id).catch(() => {})
        }
      } else if (committed.action === 'resume') {
        await queueGoalRelay(committed.room, 'resume', '[Goal resumed]', 'You', origin, { stopGen: committed.entryStopGen, goalId: committed.goalId })
      } else if (committed.action === 'stop') {
        const mainBotId = rt.state?.mainBotIds?.[0]
        const mainWaiting = mainBotId !== undefined && rt.hasRoomReportFor?.(committed.room.id, mainBotId) === true
        const supersededByNewGoal = !isLiveRoom(committed.room)
          || (committed.room.goal !== undefined
            && (committed.room.goal.id !== committed.goalId
              || committed.room.goal.status === 'active'
              || committed.room.goal.status === 'drafting'))
        if (!supersededByNewGoal) await rt.stopRoomWork(committed.room.id)
        notifyMainGoalOutcome(committed.room, committed.goal, { by: 'user', skip: mainWaiting })
      }
    } finally {
      await committed.logFlush
    }
    return {}
  }

  // The idle driver: once a round ends with the goal active and nothing running,
  // wake the admin for a goal check. Progress — a user message or a member's work
  // (the admin's own tools do not count) — only resets the check count; the round
  // still gets its check. An admin that passes waits for the user, and two checks
  // without progress mark the goal idle until something happens.
  async function goalDrive(room, round) {
    if (room === undefined || rt.readOnly?.() !== undefined || !isLiveRoom(room)) return
    const step = await withRoomGoalLock(room.id, async () => {
      if (rt.readOnly?.() !== undefined || !isLiveRoom(room)) return { action: 'none' }
      const initialGoal = room.goal
      const admin = room.admin === undefined || room.admin === null ? undefined : rt.botOf(room.admin)
      if (initialGoal === undefined || initialGoal.status !== 'active' || initialGoal.idle === true || admin === undefined || !room.members.includes(admin.id)) return { action: 'none' }
      // A round nobody spoke in — e.g. a stop notice or a stale check — never nudges.
      if (round.stoppedOnly === true || round.slots.length === 0) return { action: 'none' }
      const resetNudges = round.userMessage === true || round.slots.some(slot => slot.worked === true && slot.id !== admin.id)
      const adminPassedNudge = round.goalNudge === true && round.slots.some(slot => slot.id === admin.id && slot.status === 'passed')
      const entryUserMsgGen = userMessageGenOf(room.id)
      const entryStopGen = rt.roomStopGenOf?.(room.id) ?? 0
      const entryGoalRef = initialGoal
      const entryGoalCore = goalCoreFingerprint(room)
      const goalId = initialGoal.id
      const isNoNewUserMessage = () => userMessageGenOf(room.id) === entryUserMsgGen
      const isSameStopGen = () => (rt.roomStopGenOf?.(room.id) ?? 0) === entryStopGen
      const isRoomIdle = () => isRoomIdleFor(room)
      const isGoalAndAdminStillEligible = () => (
        rt.readOnly?.() === undefined
        && isLiveRoom(room)
        && isNoNewUserMessage()
        && isSameStopGen()
        && room.goal === entryGoalRef
        && goalCoreFingerprint(room) === entryGoalCore
        && room.admin === admin.id
        && Array.isArray(room.members)
        && room.members.includes(admin.id)
      )

      // Persist a progress-only `nudges = 0` reset when the room is busy (either at
      // entry or because renewed non-user work arrived while a check save was in flight)
      // without overriding any concurrent goal mutation, stop, deletion, or read-only flip.
      const persistProgressReset = async () => {
        if (!resetNudges) return
        for (let resetAttempt = 0; resetAttempt < MAX_GOAL_TX_ATTEMPTS; resetAttempt += 1) {
          if (!isGoalAndAdminStillEligible()) return
          if (room.goal.nudges === 0) return
          const tx = await commitGoalTransaction(room, (shadow) => {
            shadow.goal.nudges = 0
            shadow.goal.revision += 1
            shadow.goal.updatedAt = Date.now()
            return { goal: shadow.goal }
          }, { abortIfStale: true, expectedStopGen: entryStopGen, guard: isNoNewUserMessage })
          if (tx.committed || !tx.superseded) return
          if (!isGoalAndAdminStillEligible()) return
        }
      }

      for (let attempt = 0; attempt < MAX_GOAL_TX_ATTEMPTS; attempt += 1) {
        if (!isGoalAndAdminStillEligible()) return { action: 'none' }
        const effectiveNudges = resetNudges ? 0 : room.goal.nudges
        if (adminPassedNudge) {
          const tx = await commitGoalTransaction(room, (shadow) => {
            shadow.goal.nudges = effectiveNudges
            shadow.goal.idle = true
            shadow.goal.revision += 1
            shadow.goal.updatedAt = Date.now()
            return { goal: shadow.goal }
          }, { abortIfStale: true, expectedStopGen: entryStopGen, guard: isNoNewUserMessage })
          if (tx.committed || !tx.superseded) return { action: 'none' }
          if (!isGoalAndAdminStillEligible()) return { action: 'none' }
          continue
        }
        if (!isRoomIdle()) {
          await persistProgressReset()
          return { action: 'none' }
        }
        if (effectiveNudges >= GOAL_IDLE_NUDGES) {
          const tx = await commitGoalTransaction(room, (shadow) => {
            shadow.goal.nudges = effectiveNudges
            shadow.goal.idle = true
            shadow.goal.revision += 1
            shadow.goal.updatedAt = Date.now()
            return { goal: shadow.goal }
          }, { abortIfStale: true, expectedStopGen: entryStopGen, guard: () => isNoNewUserMessage() && isRoomIdle() })
          if (tx.committed) return { action: 'parked', goal: tx.outcome.goal }
          if (!tx.superseded) return { action: 'none' }
          if (!isGoalAndAdminStillEligible()) return { action: 'none' }
          continue
        }
        const tx = await commitGoalTransaction(room, (shadow) => {
          shadow.goal.nudges = effectiveNudges + 1
          shadow.goal.revision += 1
          shadow.goal.updatedAt = Date.now()
          return { goal: shadow.goal }
        }, { abortIfStale: true, expectedStopGen: entryStopGen, guard: () => isNoNewUserMessage() && isRoomIdle() })
        if (tx.committed) {
          return {
            action: 'nudge',
            entryStopGen,
            entryUserMsgGen,
            goalId,
            committedRevision: tx.outcome.goal?.revision,
          }
        }
        if (!tx.superseded) return { action: 'none' }
        if (!isGoalAndAdminStillEligible()) return { action: 'none' }
      }
      if (isGoalAndAdminStillEligible() && !isRoomIdle()) {
        await persistProgressReset()
      }
      return { action: 'none' }
    })

    if (step.action === 'parked') {
      // The checks went unanswered. Parking the goal keeps the room quiet, which is the
      // point — but going quiet is not the same as being done, and nobody else in the
      // room was ever told. Hand it to the Main Bot so the user-facing side knows.
      notifyMainGoalOutcome(room, step.goal, { by: 'system', parked: true })
      return
    }
    if (step.action !== 'nudge') return
    if (!isLiveRoom(room)) return
    try {
      await queueGoalRelay(room, 'nudge', '[Goal check]', 'DS Bot', undefined, { stopGen: step.entryStopGen, goalId: step.goalId })
    } catch (error) {
      rt.warn('ds-bot: goal check relay in %s failed: %s', room.name, error)
      const parked = await withRoomGoalLock(room.id, async () => {
        const isCatchFallbackStillValid = () => (
          rt.readOnly?.() === undefined
          && isLiveRoom(room)
          && userMessageGenOf(room.id) === step.entryUserMsgGen
          && (rt.roomStopGenOf?.(room.id) ?? 0) === step.entryStopGen
          && room.goal?.id === step.goalId
          && room.goal?.status === 'active'
          && room.goal?.idle !== true
          && room.goal?.revision === step.committedRevision
          && isRoomIdleFor(room)
        )
        if (!isCatchFallbackStillValid()) return false
        const entryGoalRef = room.goal
        const entryGoalCore = goalCoreFingerprint(room)
        for (let attempt = 0; attempt < MAX_GOAL_TX_ATTEMPTS; attempt += 1) {
          if (!isCatchFallbackStillValid()) return false
          try {
            const tx = await commitGoalTransaction(room, (shadow) => {
              shadow.goal.idle = true
              shadow.goal.revision += 1
              shadow.goal.updatedAt = Date.now()
              return { goal: shadow.goal }
            }, {
              abortIfStale: true,
              expectedStopGen: step.entryStopGen,
              guard: isCatchFallbackStillValid,
            })
            if (tx.committed) return true
            if (!tx.superseded) return false
            if (room.goal !== entryGoalRef || goalCoreFingerprint(room) !== entryGoalCore) return false
          } catch (saveError) {
            rt.warn('ds-bot: goal park save after relay failure in %s failed: %s', room.name, saveError)
            return false
          }
        }
        return false
      })
      if (parked && isLiveRoom(room)) void rt.settleRoomReports?.(room.id).catch(() => {})
    }
  }

  // Work can outlive its round, so settlement checks an otherwise quiet room.
  // A settlement event is not evidence of progress: turn/end and subagent/end
  // also fire after an admin [PASS] or a failed turn. Keep the slot non-empty
  // to allow the check, but do not reset the idle check budget.
  const SETTLE_ROUND = Object.freeze({ stoppedOnly: false, slots: Object.freeze([{ id: '', worked: false }]) })

  async function goalSettled(room) {
    if (room === undefined || rt.readOnly?.() !== undefined || !isLiveRoom(room)) return
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id)) return
    await goalDrive(room, SETTLE_ROUND)
  }

  // Per-room durability state for `goalUserStopped`: distinguishes "parked in
  // memory" from "park confirmed on disk" for a specific `(goalId, revision)`.
  // Overlapping stops join the in-flight required save; retries after a failed
  // save re-run `rt.save({ required: true })`; any newer revision or wake clears
  // it without letting a late stop re-park a woken goal.
  /** @type {Map<string, {goalId:string, revision:number, persisted:boolean, inFlight?:Promise<void>}>} */
  const goalParkDurability = new Map()

  const persistGoalPark = (roomId, goal) => {
    if (typeof rt.save !== 'function') return undefined
    const canonicalId = rt.roomOf(roomId)?.id ?? roomId
    const goalId = goal.id
    const revision = goal.revision
    const prev = goalParkDurability.get(canonicalId)
    if (prev?.goalId === goalId && prev.revision === revision) {
      if (prev.persisted === true) return undefined
      if (prev.inFlight !== undefined) return prev.inFlight
    }
    const entry = { goalId, revision, persisted: false, inFlight: undefined }
    goalParkDurability.set(canonicalId, entry)
    let settled = false
    let run
    run = (async () => {
      try {
        await rt.save({ required: true })
        if (goalParkDurability.get(canonicalId) !== entry) return
        const current = rt.roomOf(canonicalId)?.goal
        if (current?.id === goalId && current.revision === revision && current.idle === true) {
          entry.persisted = true
        } else {
          goalParkDurability.delete(canonicalId)
        }
      } catch (error) {
        if (goalParkDurability.get(canonicalId) === entry) entry.persisted = false
        throw error
      } finally {
        settled = true
        if (run !== undefined && entry.inFlight === run) entry.inFlight = undefined
      }
    })()
    if (!settled) entry.inFlight = run
    void run.catch(() => {})
    return run
  }

  // The user pressed stop in the group: the goal waits for them instead of
  // waking the admin through the stop-notice round.
  const goalUserStopped = (roomId, { expectedRevision } = {}) => {
    if (rt.readOnly?.() !== undefined) return undefined
    const room = rt.roomOf(roomId)
    const goal = room?.goal
    if (goal?.status !== 'active') return undefined
    if (Number.isInteger(expectedRevision) && goal.revision !== expectedRevision) return undefined
    const canonicalId = room.id
    const settleAfterPark = (saved) => {
      if (saved === undefined) {
        void Promise.resolve(rt.settleRoomReports?.(canonicalId)).catch(() => {})
        return
      }
      void saved.then(() => {
        if (rt.roomOf(canonicalId)?.goal?.idle === true) {
          return Promise.resolve(rt.settleRoomReports?.(canonicalId)).catch(() => {})
        }
      }, () => {})
    }
    if (goal.idle === true) {
      const saved = persistGoalPark(canonicalId, goal)
      if (saved !== undefined) settleAfterPark(saved)
      return saved
    }
    goal.idle = true
    goal.revision += 1
    goal.updatedAt = Date.now()
    const saved = persistGoalPark(canonicalId, goal)
    settleAfterPark(saved)
    return saved
  }

  // A user post in the room — its own message or a goal draft — brings the goal
  // out of its idle wait and resets the count of fruitless wakes.
  const goalUserMessage = (roomId) => {
    if (rt.readOnly?.() !== undefined) return
    const room = rt.roomOf(roomId)
    const canonicalId = room?.id ?? roomId
    if (room !== undefined) userMessageGens.set(room.id, userMessageGenOf(room.id) + 1)
    goalParkDurability.delete(canonicalId)
    if (roomId !== canonicalId) goalParkDurability.delete(roomId)
    const goal = room?.goal
    const stage = goal?.stages?.[goal.current]
    const hasReworkStreak = (stage?.reworksSinceResume ?? 0) > 0
    if (goal === undefined || (goal.idle === undefined && goal.nudges === 0 && !hasReworkStreak)) return
    delete goal.idle
    goal.nudges = 0
    if (hasReworkStreak) stage.reworksSinceResume = 0
    goal.revision += 1
    goal.updatedAt = Date.now()
    void rt.save().catch(() => {})
  }

  // When the group loses its admin (unset in updateRoom or admin Bot deleted), an active
  // goal cannot drive itself; auto-pause with a notice and settle any waiting roomReports.
  const goalAdminCleared = (room, reason = 'no admin is assigned') => {
    if (rt.readOnly?.() !== undefined) return false
    if (room?.goal?.status !== 'active') return false
    const result = pauseGoal(room, 'system', Date.now(), reason)
    if (result.error !== undefined) return false
    announce(room, result.reply)
    void rt.settleRoomReports?.(room.id).catch(() => {})
    return true
  }

  // When a member leaves the group, annotate its open current-stage goal tasks so the
  // admin knows to reassign them with group_goal revise.
  const goalMemberRemoved = (room, botId) => {
    if (rt.readOnly?.() !== undefined) return false
    const goal = room?.goal
    if (goal === undefined || (goal.status !== 'active' && goal.status !== 'paused')) return false
    const stage = goal.stages[goal.current]
    if (stage === undefined) return false
    let changed = false
    for (const task of stage.tasks) {
      if (task.botId !== botId || (task.status !== 'pending' && task.status !== 'working')) continue
      task.status = 'pending'
      task.note = 'Member left the group; use revise to reassign'
      changed = true
    }
    if (!changed) return false
    goal.revision += 1
    goal.updatedAt = Date.now()
    return true
  }

  const mark = (roomId, botId, from, to, note, options) => {
    if (rt.readOnly?.() !== undefined) return
    const room = rt.roomOf(roomId)
    if (room !== undefined && markTasks(room, botId, from, to, note, Date.now(), options)) void rt.save().catch(() => {})
  }

  rt.teamTools.push(defineTool({
    name: 'group_goal',
    description: 'Set and run a group chat\'s goal: one outcome for the whole group, how to check it is done, and stages whose tasks go to members. Only the group\'s admin or a Main Bot changes it; any member can show it. Inside that group\'s own conversation the group is implied; elsewhere name it. Actions: show; draft (you are aligning the goal with the user before writing it); start (write it and begin stage 1); revise (change it when the user corrects the direction; reason required); task (set one member\'s task status or note); pass (the current stage meets its check; evidence required); rework (the current stage falls short; reason required); complete (every stage passed and the overall check is met; evidence and summary required); pause; resume; stop (reason required).',
    parameters: {
      group: { type: 'string', description: 'Exact group chat name from list_bots; leave out inside that group' },
      action: { type: 'string', required: true, enum: ['show', 'draft', 'start', 'revise', 'task', 'pass', 'rework', 'complete', 'pause', 'resume', 'stop'], description: 'What to do' },
      title: { type: 'string', description: 'Short title, up to 80 characters' },
      brief: { type: 'string', description: 'draft: what the user wants, in their words' },
      objective: { type: 'string', description: 'start, revise: the one outcome the group must reach' },
      acceptance: { type: 'string', description: 'start, revise: how to check the whole goal is done: commands or tests to run, files or results to look at, and the evidence to show' },
      constraints: { type: 'array', items: { type: 'string' }, description: 'start, revise: rules every member keeps, including the user\'s corrections. Replaces the list' },
      stages: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          // Not schema-required so a missing field gets the refusal text the
          // caller can fix, not a bare argument error.
          properties: {
            title: { type: 'string' },
            acceptance: { type: 'string' },
            tasks: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  bot: { type: 'string' },
                  task: { type: 'string' },
                },
              },
            },
          },
        },
        description: 'start: every stage, in order. revise: replaces the current stage and every stage after it; passed stages stay. Each stage has a title, its own check (how to tell this stage is done) and its tasks, each for one member by exact name',
      },
      bot: { type: 'string', description: 'task: the member whose task changes. rework: only this member\'s task goes back' },
      task_id: { type: 'string', description: 'task: optional task id (e.g. t1) to pick one task when the same member has multiple tasks in one stage' },
      stage: { type: 'integer', description: 'task: stage number, 1 for the first; the current stage when left out' },
      status: { type: 'string', enum: ['pending', 'working', 'reported', 'done'], description: 'task: the task\'s new status' },
      note: { type: 'string', description: 'task: where the task stands, in a few words' },
      evidence: { type: 'string', description: 'pass, complete: what shows it is done: test output, changed files, check results' },
      reason: { type: 'string', description: 'revise, rework, stop: why' },
      summary: { type: 'string', description: 'complete: what the group delivered, for the user' },
    },
    output,
    isConcurrencySafe: args => args?.action === 'show',
    async execute(args, exec) {
      await rt.load()
      const sessionId = exec.agent?.id
      const self = rt.selfOf(sessionId)
      const member = rt.botOf(self)
      if (member === undefined) return 'Only Bots on the team can use group_goal.'
      const action = String(args.action ?? '')
      const groupRoomId = rt.groupOwners.get(sessionId)?.roomId
      const taskRoomId = rt.taskOwners?.get(sessionId)?.roomId
      let room = rt.roomOf(groupRoomId ?? taskRoomId)
      if (room === undefined) {
        if (String(args.group ?? '').trim() === '') return required('group', action)
        const picked = rt.pickRoom(args.group, self)
        if (picked.error !== undefined) return picked.error
        room = picked.room
      }
      const change = action !== 'show'
      if (!change) return goalLedger(room, member)
      const initialReadOnly = rt.readOnly?.()
      if (initialReadOnly !== undefined) throw Object.assign(new Error(initialReadOnly), { code: 'bot/read-only' })

      const targetRoomId = room.id
      const committed = await withRoomGoalLock(targetRoomId, async () => {
        const readOnly = rt.readOnly?.()
        if (readOnly !== undefined) throw Object.assign(new Error(readOnly), { code: 'bot/read-only' })
        const curRoom = rt.roomOf(targetRoomId)
        if (curRoom === undefined) return { text: 'Unknown group chat' }
        const dispatchStageWork = groupRoomId === curRoom.id && taskRoomId === undefined
          ? `Use delegate_work to assign the pending tasks to their members. ${GOAL_FOLLOW_UP}`
          : `Use post_to_group with intent "request" to send the tasks to "${curRoom.name}". Include @Name in that tool's message for each member who should act.`

        const mutate = (shadow) => {
          if (rt.botOf(self) === undefined) return { error: 'Only Bots on the team can use group_goal.' }
          const liveAdmin = shadow.members.map(rt.botOf).filter(Boolean).find(bot => rt.isAdminOf(shadow, bot.id))
          if (!rt.isMain(self) && !rt.isAdminOf(shadow, self)) {
            return {
              error: liveAdmin !== undefined
                ? `Only ${liveAdmin.name}, the admin of "${shadow.name}", or a Main Bot changes its goal. Tell the admin in the group.`
                : `Only a Main Bot changes the goal of "${shadow.name}".`,
            }
          }
          if ((action === 'draft' || action === 'start' || action === 'resume') && liveAdmin === undefined) {
            return { error: `"${shadow.name}" has no admin, and a goal needs one to run it. Set an admin with update_group first.` }
          }
          const of = memberOf(shadow)
          const names = memberNames(shadow)
          switch (action) {
            case 'draft':
              return draftGoal(shadow, { brief: args.brief, title: args.title, by: self })
            case 'start':
              return startGoal(shadow, args, self, of, names)
            case 'revise':
              return reviseGoal(shadow, args, self, of, names)
            case 'task':
              return taskGoal(shadow, args, self, of, names)
            case 'pass':
              return passGoal(shadow, args, self)
            case 'rework':
              return reworkGoal(shadow, args, self, of, names)
            case 'complete':
              return completeGoal(shadow, args, self)
            case 'pause':
              return pauseGoal(shadow, self)
            case 'resume':
              return resumeGoal(shadow, self)
            case 'stop':
              return stopGoal(shadow, args.reason, self)
            default:
              return { error: `Unknown action ${action}.` }
          }
        }

        const entryStopGen = ['start', 'resume', 'revise', 'pass', 'rework', 'task', 'complete'].includes(action)
          ? (rt.roomStopGenOf?.(curRoom.id) ?? 0)
          : undefined
        const extraFingerprint = () => JSON.stringify({
          alive: rt.botOf(self) !== undefined,
          main: Boolean(rt.isMain(self)),
        })
        const tx = await commitGoalTransaction(curRoom, mutate, {
          ...(entryStopGen === undefined ? {} : { expectedStopGen: entryStopGen }),
          extraFingerprint,
        })
        if (!tx.committed) {
          if (tx.outcome?.code === 'bot/read-only') {
            throw Object.assign(new Error(tx.outcome.error), { code: 'bot/read-only' })
          }
          return { text: tx.outcome?.error ?? 'The goal has changed. Look again.' }
        }
        const result = tx.outcome
        let next = ''
        let post
        switch (action) {
          case 'draft':
            next = 'Aligning. Ask the user only what is still open, then call group_goal start.'
            break
          case 'start':
            next = `Started. Hand out the tasks of stage 1 now. ${dispatchStageWork}`
            break
          case 'revise':
            next = 'Changed. Tell the group what changed, and go on with the current stage.'
            break
          case 'pass':
            next = result.goal === undefined ? ''
              : result.goal.stages[result.goal.current] !== undefined
                ? `Stage ${result.goal.current} passed. Stage ${result.goal.current + 1} "${result.goal.stages[result.goal.current].title}" is current. ${dispatchStageWork}`
                : 'Every stage passed. Check the overall "done when", then call group_goal complete with the evidence and a summary for the user.'
            break
          case 'rework':
            next = result.autoPaused
              ? 'Paused after repeated reworks on this stage. Wait for the user to review and resume before calling members again.'
              : `Sent back. Include what is missing when you reassign the tasks. ${dispatchStageWork}`
            break
          case 'complete':
            next = 'Complete. Tell the user what was delivered.'
            break
          case 'pause':
            next = 'Paused. Hand out no stage work until the goal is resumed.'
            break
          case 'resume':
            next = 'Resumed. Take the next step now.'
            break
          case 'stop': {
            next = 'Stopped.'
            // Inside the target group, keep the caller running while stopping other members,
            // waiting slots, and queued relays; outside it, stop the whole room's active work.
            const fromInsideTargetRoom = rt.groupOwners.get(exec.agent?.id)?.roomId === curRoom.id
              || rt.taskOwners?.get(exec.agent?.id)?.roomId === curRoom.id
            const stoppedGoalId = result.goal?.id
            const isSupersededStop = () => !isLiveRoom(curRoom)
              || (curRoom.goal !== undefined
                && (curRoom.goal.id !== stoppedGoalId
                  || curRoom.goal.status === 'active'
                  || curRoom.goal.status === 'drafting'))
            post = fromInsideTargetRoom
              ? async () => {
                if (isSupersededStop()) return
                if (rt.stopOtherRoomWork !== undefined) await rt.stopOtherRoomWork(curRoom.id, self)
                else for (const id of curRoom.members.filter(other => other !== self)) await rt.stopMemberWork?.(curRoom.id, id)
              }
              : async () => {
                if (isSupersededStop()) return
                if (rt.stopRoomWork !== undefined) await rt.stopRoomWork(curRoom.id)
                else for (const id of curRoom.members.filter(other => other !== self)) await rt.stopMemberWork?.(curRoom.id, id)
              }
            break
          }
        }
        if (['start', 'revise', 'pass', 'resume'].includes(action) || (action === 'rework' && !result.autoPaused)) rt.clearRoomIdleStreak?.(curRoom.id)
        let logFlush
        if (result.reply !== undefined) {
          announce(curRoom, result.reply)
          logFlush = flushRoomLog(curRoom)
        }
        return { curRoom, result, next, post, logFlush }
      })

      if (committed.text !== undefined) return committed.text
      const { curRoom, result, next, post, logFlush } = committed
      const mainBotId = rt.state?.mainBotIds?.[0]
      const mainWaiting = mainBotId !== undefined && rt.hasRoomReportFor?.(curRoom.id, mainBotId) === true
      const fromOwnChat = !rt.groupOwners.has(exec.agent?.id) && !rt.taskOwners?.has(exec.agent?.id)
      try {
        if (post !== undefined) await post()
        if (action === 'complete' || action === 'stop') {
          notifyMainGoalOutcome(curRoom, result.goal, { by: self, fromOwnChat, skip: mainWaiting })
        }
        if (isLiveRoom(curRoom) && (action === 'complete' || action === 'stop' || action === 'pause' || result.autoPaused === true)) {
          void rt.settleRoomReports?.(curRoom.id).catch(() => {})
        }
      } finally {
        await logFlush
      }
      const ledger = goalLedger(curRoom, member)
      return next === '' ? ledger : `${ledger}\n${next}`
    },
  }))

  Object.assign(rt, {
    goalBlock, goalLedger, goalDraft, goalControl, goalDrive, goalSettled, goalUserMessage, goalUserStopped,
    goalAdminCleared, goalMemberRemoved,
    goalTaskWorking: (roomId, botId) => mark(roomId, botId, 'pending', 'working'),
    goalTaskReported: (roomId, botId) => mark(roomId, botId, 'working', 'reported'),
    goalTaskReset: (roomId, botId, note, options) => mark(roomId, botId, 'working', 'pending', note, options),
  })
}
