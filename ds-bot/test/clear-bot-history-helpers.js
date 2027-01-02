import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

export const CANARY = 'CANARY_OLD_SECRET_4715'
export const CANARY_TOOL = 'CANARY_TOOL_OUTPUT_4715'

export function makeSession(id, { events = [], cwd = '/tmp/work' } = {}) {
  const session = {
    id,
    header: { cwd, config: { provider: 'deepseek', model: 'deepseek-chat' } },
    get seq() { return events.length },
    events,
    deriveMessages() { return [] },
    requestHeader() { return session.header },
    snapshotEvents() { return events },
    append(event) { events.push(event) },
  }
  return session
}

export function makeAgent(id, options = {}) {
  const session = makeSession(id, options)
  return {
    id,
    status: options.status ?? 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, remove() {} },
    followed: [],
    whenIdle: async () => {},
    async runMaintenance(fn) {
      return fn(new AbortController().signal)
    },
    followup(msg) { this.followed.push(msg) },
    send() {},
  }
}

export function dmEvents(prefix, time = 1000) {
  return [
    { seq: 0, time, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: time + 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${prefix} user said ${CANARY}` }] } },
    { seq: 2, time: time + 2, type: 'tool/call', data: { callId: `call-${prefix}`, name: 'read_file', arguments: JSON.stringify({ path: `src/${prefix}.js`, marker: CANARY_TOOL }) } },
    { seq: 3, time: time + 3, type: 'tool/result', data: { message: { toolCallId: `call-${prefix}`, ok: true, content: [{ type: 'text', text: `${prefix} tool output ${CANARY_TOOL}` }] } } },
    { seq: 4, time: time + 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `${prefix} reply ${CANARY}` }] } } },
  ]
}

export function baseTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    revision: 7,
    workspaceId: 'ws-1',
    bots: {
      b1: {
        id: 'b1', sessionId: 'dm-2', name: 'Chief', role: 'Lead', instructions: 'Stay sharp', createdAt: 1,
        model: 'deepseek/deepseek-chat', effort: 'high', workDir: '/tmp/work', permission: 'ask', color: 'deepseek',
        segments: [{ sessionId: 'dm-1', endedAt: 900, note: 'old part' }],
        agentPresetDefault: true,
        agentPresetDefaultPending: ['dm-1', 'dm-2'],
        cacheAffinitySessionId: 'dm-2', cacheAffinityId: 'aff-2', foregroundNoteGeneration: 'dm-2',
        failures: { 'dm-1': { code: 'SERVER', consecutive: 1 }, 'dm-2': { code: 'TIMEOUT', consecutive: 2 }, 'g-b1-1': { code: 'KEEP', consecutive: 1 } },
        blocked: { sessionId: 'dm-2', code: 'X' },
        sessionMissing: 'dm-1',
        tasks: [
          { id: 't1', title: 'Own task', status: 'done', sessionId: 'task-1', segments: [], inheritedSegments: [{ sessionId: 'dm-1', throughSeq: 4 }, { sessionId: 'other-part', throughSeq: 2 }] },
          { id: 't2', title: 'Inherits only cleared', status: 'done', sessionId: 'task-2', segments: [], inheritedSegments: [{ sessionId: 'dm-2' }] },
        ],
        schedules: [{ id: 'sch-1', text: 'daily ping' }],
        pinned: true,
      },
      b2: {
        id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: 'Write', createdAt: 1,
        segments: [], failures: { 'dm-b2': { code: 'KEEP', consecutive: 1 } }, schedules: [{ id: 'sch-b2', text: 'keep' }],
      },
    },
    rooms: {
      r1: {
        id: 'r1', sessionId: 'grp-1', name: 'Launch', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'admin', notice: 'Keep it civil',
        seq: 3, log: [{ seq: 3, who: 'User', text: 'group CANARY_GROUP keep' }], sessions: { b1: 'g-b1-1', b2: 'g-b2-1' }, segments: {}, seen: { b1: 3, b2: 3 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: { 'dm-1': 2, 'dm-2': 3, 'dm-b2': 1 },
    questions: { 'dm-2': { id: 'q-2', callId: 'call-q', question: 'Proceed?', options: [{ label: 'Yes' }], askedAt: 1 }, 'dm-b2': { id: 'q-b2', question: 'Other?', options: [{ label: 'Yes' }], askedAt: 1 } },
    views: { 'dm-1': { id: 'v-1', callId: 'call-v', view: { title: 'Pick' } }, 'dm-b2': { id: 'v-b2', view: { title: 'Other' } } },
    resolvedViews: { 'dm-1': { id: 'v-0' }, 'dm-b2': { id: 'v-b' } },
    closedCards: { 'dm-2': ['c1'], 'dm-b2': ['c2'] },
    closedCardSeqs: { 'dm-1': 4, 'dm-b2': 1 },
    switching: { 'dm-1': { botId: 'b1', archiveOnly: true, since: 1, attempts: 1 } },
    prefs: {},
    ...extra,
  }
}

export function writeTeam(home, team) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
}

export function openHost(t, { team = baseTeam(), events = {}, beforeApply, home: existingHome, agents: existingAgents, keep = false } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'dsb-clear-history-'))
  if (existingHome === undefined) writeTeam(home, team)
  beforeApply?.(home)
  const agents = existingAgents ?? new Map()
  for (const [id, list] of Object.entries(events)) {
    const existing = agents.get(id)
    if (existing !== undefined) {
      existing.session.events.splice(0, existing.session.events.length, ...list)
      continue
    }
    const agent = makeAgent(id, { events: [...list] })
    agents.set(id, agent)
  }
  if (existingAgents === undefined) {
    for (const id of ['dm-1', 'dm-2', 'dm-b2', 'g-b1-1', 'g-b2-1', 'grp-1', 'task-1', 'task-2', 'other-part']) {
      if (!agents.has(id)) agents.set(id, makeAgent(id, { events: [...(events[id] ?? [])] }))
    }
  }
  const ctx = fakeContext({ services: { agents } })
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const archived = []
  const created = []
  let seqCounter = 0
  ctx.workspaceRegistry = {
    archivedSessionIds: archived,
    get: id => (agents.has(id) || id === 'ws-1' ? { id, path: id === 'ws-1' ? '/tmp/team-ws' : `/tmp/work/${id}`, archived: archived.includes(id) } : undefined),
    list: () => [...agents.keys()].map(id => ({ id, archived: archived.includes(id) })),
    resolveByPath: async path => ({ id: 'ws-1', path }),
    create: async path => ({ id: 'ws-1', path }),
    createSession: async (_title, opts = {}) => {
      const id = `fresh-${++seqCounter}`
      agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
      return { id }
    },
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async () => {},
    renameSession: async () => {},
  }
  ctx.sessionController = {
    create: async (request = {}) => {
      const sessionId = `fresh-${++seqCounter}`
      created.push({ sessionId, ...request })
      agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
      return { sessionId }
    },
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
      return { agent }
    },
    selectModel: async () => {},
    page: async ({ address, throughSeq, beforeSeq, maxMessages }) => {
      const all = (agents.get(address.sessionId)?.session.events ?? []).filter(event => (throughSeq === undefined || event.seq <= throughSeq) && (beforeSeq === undefined || event.seq < beforeSeq))
      const records = maxMessages === undefined ? all : all.slice(-maxMessages)
      return { records: records.map(event => ({ event })), hasMore: records.length < all.length }
    },
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessions = { flush: async () => {} }

  // `browserPlugin: false` pins the browser slot to the zero-write read-only fallback so
  // hosts without a Chromium install (bare CI containers) never emit the asynchronous
  // plugin-slot fallback warning into `warnings` — that noise is unrelated to the
  // chat-history clearing contracts these suites validate.
  const rt = apply(ctx, { home, github: false, browserPlugin: false })
  const lifecycle = []
  const origClose = rt.closeLocalAgentSession
  const origForget = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (id, why) => {
    lifecycle.push(['close', id])
    return origClose?.(id, why)
  }
  rt.forgetLocalAgentSession = (id) => {
    lifecycle.push(['forget', id])
    return origForget?.(id)
  }
  rt.applyPermission = async () => {}
  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  t.after(dispose)
  return { home, ctx, rt, agents, archived, created, warnings, lifecycle, dispose }
}

export function seedArtifacts(home) {
  mkdirSync(join(home, 'btw', 'b1'), { recursive: true })
  mkdirSync(join(home, 'btw', 'b2'), { recursive: true })
  writeFileSync(join(home, 'btw', 'b1', 'dm-2.json'), JSON.stringify([{ id: 'card-2', botId: 'b1', partId: 'dm-2', atSeq: 1, question: 'CANARY_BTW_CURRENT', answer: 'a', status: 'done', createdAt: 1, finishedAt: 2 }]))
  writeFileSync(join(home, 'btw', 'b1', 'dm-1.json'), JSON.stringify([{ id: 'card-1', botId: 'b1', partId: 'dm-1', atSeq: 1, question: 'CANARY_BTW_OLD', answer: 'b', status: 'done', createdAt: 1, finishedAt: 2 }]))
  writeFileSync(join(home, 'btw', 'b2', 'dm-b2.json'), JSON.stringify([{ id: 'card-b2', botId: 'b2', partId: 'dm-b2', atSeq: 1, question: 'CANARY_BTW_B2', answer: 'c', status: 'done', createdAt: 1, finishedAt: 2 }]))
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(join(home, 'side', 'b1.json'), JSON.stringify([{ id: 'side-1', botId: 'b1', createdAt: 1, updatedAt: 2, entries: [{ id: 'e1', question: 'CANARY_SIDE_Q', answer: 'CANARY_SIDE_A', status: 'done' }] }]))
  writeFileSync(join(home, 'side', 'b2.json'), JSON.stringify([{ id: 'side-b2', botId: 'b2', createdAt: 1, updatedAt: 2, entries: [{ id: 'eb2', question: 'CANARY_SIDE_B2', answer: 'keep', status: 'done' }] }]))
  mkdirSync(join(home, 'chat-tails'), { recursive: true })
  writeFileSync(join(home, 'chat-tails', 'b1.json'), JSON.stringify({ session: 'dm-2', lastAt: 1000, preview: 'CANARY_TAIL_PREVIEW' }))
  writeFileSync(join(home, 'chat-tails', 'b2.json'), JSON.stringify({ session: 'dm-b2', lastAt: 1000, preview: 'CANARY_TAIL_B2' }))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  writeFileSync(join(home, 'segment-notes', 'dm-1.md'), 'CANARY_NOTE_1')
  writeFileSync(join(home, 'segment-notes', 'dm-2.md'), 'CANARY_NOTE_2')
  writeFileSync(join(home, 'segment-notes', 'dm-b2.md'), 'CANARY_NOTE_B2')
  mkdirSync(join(home, 'memory', 'snapshots'), { recursive: true })
  writeFileSync(join(home, 'memory', 'snapshots', 'dm-1.md'), 'CANARY_SNAP_1')
  writeFileSync(join(home, 'memory', 'snapshots', 'dm-2.md'), 'CANARY_SNAP_2')
  writeFileSync(join(home, 'memory', 'snapshots', 'dm-b2.md'), 'CANARY_SNAP_B2')
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function exists(path) {
  return existsSync(path)
}
