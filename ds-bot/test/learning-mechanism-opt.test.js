// Contract tests for PR2 learning mechanism overhaul: zero-token signal gate,
// AGENTS.md-first unified routing, skill retirement lifecycle (exclusive & shared),
// team learned-skill budget, structure-preserving 16 KB AGENTS.md context,
// compaction mode (>= 10 KB), periodic subtraction hygiene, hidden-bot exclusion,
// and Retire skill card rendering.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  agentsProblem,
  hasLearningSignal,
  LEARNING,
  scanAgentsHygiene,
  skillProblem,
} from '../src/host/learning.js'
import { lineDiff } from '../src/client/learning-card-model.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: 'Coordinate cleanly.', capabilities: [], createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Builder', role: 'Engineer', model: 'deepseek/v4', instructions: 'Focus on backend host stability.', capabilities: [], createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Peer', role: 'Reviewer', model: 'deepseek/v4', instructions: 'Review diffs read-only.', capabilities: [], createdAt: 3 },
    h4: { id: 'h4', sessionId: 'h4', name: 'Retired', role: 'Old', model: 'deepseek/v4', instructions: '', hidden: true, capabilities: [], createdAt: 4 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const noneReply = JSON.stringify({ action: 'none', reason: 'Nothing reusable.' })

function start({ seed = TEAM, replies = [], history = {}, learningSeed = {}, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-learn-opt-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(JSON.parse(JSON.stringify(seed))))
  if (Object.keys(learningSeed).length > 0) {
    mkdirSync(join(home, 'learning'), { recursive: true })
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify(learningSeed))
  }
  const ctx = fakeContext()
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: (history[sessionId]?.at(-1)?.event?.seq ?? 11) + 1,
            requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
          },
        },
      }),
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(r => beforeSeq === undefined || r.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    memoryTidy: false,
    ...config,
    learningTimes: { minTurnMs: 0, idleMs: 0, intervalMs: 0, tickMs: 100_000, agentsHygieneIntervalMs: 0, ...config.learningTimes },
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const learningState = () => existsSync(join(home, 'learning', 'state.json'))
    ? JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    : {}
  const teamState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, requests, learningState, teamState, stop }
}

async function finishTurn(ctx, id = 'b2') {
  const { agent } = await ctx.sessionController.resolveAgent(id)
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
}

function projectFolder(t, { agents = '# Project\n- Keep PRs small.\n' } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'ds-bot-learn-proj-'))
  mkdirSync(join(folder, '.git'))
  if (agents !== null) writeFileSync(join(folder, 'AGENTS.md'), agents)
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  return folder
}

test('hasLearningSignal filters routine execution turns and passes rules, corrections, and multi-turn steering', () => {
  // Routine execution and trivial acknowledgements must NOT trigger learning.
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Fix the layout overflow on mobile.' },
    { owner: false, text: 'Bot: Done, pushed commit.' },
  ]), false)
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: ok' },
    { owner: true, text: 'User: continue' },
    { owner: true, text: 'User: 继续' },
    { owner: true, text: 'User: 好的' },
  ]), false)
  // Bot lines claiming "never" or "always" must never trigger the owner signal gate.
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Run the checks.' },
    { owner: false, text: 'Bot: Never force-push and always run lint.' },
  ]), false)

  // Explicit rules and corrections (EN & ZH) pass.
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Never leave background preview servers running.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 以后统一走验收窗，不要再挂常驻预览。' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 不对，这个应该修在宿主层。' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: That\'s wrong, use the shared helper instead.' }]), true)

  // Three substantive multi-turn steering messages pass.
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Check the sidebar spacing across light and dark mode first.' },
    { owner: true, text: 'User: Compare the padding against the existing settings panel cards.' },
    { owner: true, text: 'User: Trim the outer margin by four pixels so the header aligns.' },
  ]), true)
})

test('live requireSignal=true skips routine turns with 0 LLM calls and skips hidden Bots', async (t) => {
  const folder = projectFolder(t)
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the test suite on this branch.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'All tests passed.' }] } } } },
    ],
    h4: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never skip lint checks.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
    ],
  }
  const env = start({ seed, history, replies: [noneReply, noneReply], config: { learningTimes: { requireSignal: true } } })
  t.after(() => env.stop())
  await env.call('state')

  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'h4')
  await env.rt.learningRun()

  // Routine turn on b2 and hidden h4 produce 0 LLM calls; b2 cursor still advances.
  assert.equal(env.requests.length, 0)
  assert.equal(env.learningState().cursors?.b2, 11)
  assert.equal(env.learningState().pending?.b2, undefined)
  assert.equal(env.learningState().pending?.h4, undefined)

  // Adding an explicit user rule triggers review cleanly.
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '以后严禁在提交前跳过 lint 检查。' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到。' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  assert.equal(env.requests.length, 2) // Phase 2 AGENTS.md + Phase 3 skill
})

test('skillProblem enforces retire validation, team learned limit, and rejects task/date/version descriptions', () => {
  const skills = {
    'old-flow': { kind: 'skill', name: 'old-flow', description: 'Old workflow', content: 'Old steps.' },
  }
  assert.equal(skillProblem({ action: 'retire', name: 'old-flow', why: 'Covered by AGENTS.md.' }, { skills, learned: ['old-flow'] }), undefined)
  assert.match(skillProblem({ action: 'retire', name: 'old-flow', why: '' }, { skills, learned: ['old-flow'] }), /needs a reason/)
  assert.match(skillProblem({ action: 'retire', name: 'old-flow', why: 'Not learned' }, { skills, learned: [] }), /not a learned skill/)
  // Shared skill (editable=false) is still valid to retire/detach from this Bot.
  assert.equal(skillProblem({ action: 'retire', name: 'old-flow', why: 'Superseded by AGENTS.md.' }, { skills, learned: ['old-flow'], editable: () => false }), undefined)

  // Team learned cap blocks create while permitting retire/update.
  assert.match(
    skillProblem(
      { action: 'create', name: 'new-flow', description: 'Reusable checklist.', content: 'Steps.', why: 'Repeated.' },
      { skills, learned: [], limit: 3, teamLearnedCount: 12, teamLimit: 12 },
    ),
    /team already keeps 12 learned skills/,
  )
  // Ephemeral PR/date/version in description is rejected.
  assert.match(
    skillProblem(
      { action: 'create', name: 'new-flow', description: 'Checklist for PR #1234 release.', content: 'Steps.', why: 'Repeated.' },
      { skills: {}, learned: [] },
    ),
    /task number, date, or version/,
  )
})

test('retire skill deletes orphan exclusive skills, detaches shared skills without breaking peers, and checks staleness', async (t) => {
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.capabilities = ['exclusive-old', 'shared-old']
  seed.bots.b3.capabilities = ['shared-old']
  seed.capabilities.items['exclusive-old'] = { name: 'exclusive-old', kind: 'skill', description: 'Legacy solo flow.', content: 'Run legacy preview.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  seed.capabilities.items['shared-old'] = { name: 'shared-old', kind: 'skill', description: 'Legacy shared flow.', content: 'Run shared legacy.', createdBy: 'm1', createdAt: 1, updatedAt: 1 }

  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using the legacy preview flow; AGENTS.md already covers it.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Switched to the new flow.' }] } } } },
    ],
  }
  const retireExclusive = JSON.stringify({ action: 'retire', name: 'exclusive-old', why: 'Superseded by AGENTS.md.' })
  const retireShared = JSON.stringify({ action: 'retire', name: 'shared-old', why: 'No longer fits this Bot.' })

  const env = start({
    seed,
    history,
    replies: [retireExclusive, retireShared],
    learningSeed: { learned: { b2: ['exclusive-old', 'shared-old'] } },
  })
  t.after(() => env.stop())
  await env.call('state')

  // 1. Exclusive skill retirement detaches AND deletes the orphan skill.
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const p1 = (await env.call('state')).value.learning.b2[0]
  assert.equal(p1.action, 'retire')
  assert.equal(p1.name, 'exclusive-old')
  assert.equal(p1.content, '')
  assert.equal(p1.previous.content, 'Run legacy preview.')
  // Verify client diff model renders all-removed lines for retire.
  assert.deepEqual(lineDiff(p1.previous.content, ''), [{ kind: 'removed', line: 'Run legacy preview.' }])

  const a1 = await env.call('learning-answer', { id: p1.id, approve: true })
  assert.equal(a1.value.applied, true)
  assert.equal(env.teamState().capabilities.items['exclusive-old'], undefined, 'orphan retired skill should be deleted')
  assert.equal(env.teamState().bots.b2.capabilities.includes('exclusive-old'), false)
  assert.equal(env.learningState().learned.b2.includes('exclusive-old'), false)

  // 2. Shared skill retirement detaches from b2 while keeping shared-old alive on b3.
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never use the shared legacy flow on Builder.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const p2 = (await env.call('state')).value.learning.b2[0]
  assert.equal(p2.action, 'retire')
  assert.equal(p2.name, 'shared-old')
  const a2 = await env.call('learning-answer', { id: p2.id, approve: true })
  assert.equal(a2.value.applied, true)
  assert.equal(env.teamState().bots.b2.capabilities.includes('shared-old'), false)
  assert.equal(env.teamState().bots.b3.capabilities.includes('shared-old'), true, 'peer Bot must keep shared skill')
  assert.ok(env.teamState().capabilities.items['shared-old'] !== undefined, 'shared skill must stay in library for peer')
})

test('AGENTS.md >= 10 KB enforces compaction-only mode and periodic hygiene pass removes stale dead paths', async (t) => {
  // 1. Direct agentsProblem compaction-mode enforcement.
  const largeAgents = `# Rules\n- Obsolete line to remove.\n${'- Standing rule line.\n'.repeat(500)}`
  assert.ok(largeAgents.length >= LEARNING.agentsTrimThreshold)
  assert.match(
    agentsProblem({ action: 'edit', edits: [{ op: 'add', after: '- Obsolete line to remove.', text: '- One more rule.', why: 'Repeated.' }] }, largeAgents),
    /only remove or compact/,
  )
  assert.match(
    agentsProblem({ action: 'edit', edits: [{ op: 'replace', old: '- Obsolete line to remove.', text: '- An even longer replacement rule line that bloats the file.', why: 'Clarified.' }] }, largeAgents),
    /must reduce total length/,
  )
  assert.equal(
    agentsProblem({ action: 'edit', edits: [{ op: 'remove', old: '- Obsolete line to remove.', why: 'Stale.' }] }, largeAgents),
    undefined,
  )

  // 2. scanAgentsHygiene detects dead local paths and stale dates while ignoring existing files and URLs.
  const folder = projectFolder(t, {
    agents: [
      '# Project Rules',
      '- Run `scripts/existing.mjs` before push.',
      '- Legacy helper `scripts/deleted-tool.mjs` was used on 2025-01-10.',
      '- Docs at `https://example.com/a/b.md` and `../outside/secret.js` are ignored.',
    ].join('\n') + '\n',
  })
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  writeFileSync(join(folder, 'scripts', 'existing.mjs'), '// ok\n')
  const scan = await scanAgentsHygiene(folder, readFileSync(join(folder, 'AGENTS.md'), 'utf8'), { nowMs: Date.parse('2026-12-18T00:00:00Z') })
  assert.equal(scan.needed, true)
  assert.deepEqual(scan.missingPaths, ['scripts/deleted-tool.mjs'])
  assert.equal(scan.oldDates.length, 1)
  assert.match(scan.oldDates[0], /2025-01-10/)

  // 3. End-to-end Phase 4 periodic hygiene pass produces an AGENTS.md subtraction proposal and stamps hygieneLastRun.
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  const removeDeadPath = JSON.stringify({
    action: 'edit',
    edits: [{
      op: 'remove',
      old: '- Legacy helper `scripts/deleted-tool.mjs` was used on 2025-01-10.',
      why: 'Referenced script no longer exists on disk and dated clause is obsolete.',
    }],
  })
  const env = start({
    seed,
    replies: [removeDeadPath],
    config: { learningTimes: { agentsHygieneIntervalMs: 1_000 } },
  })
  t.after(() => env.stop())
  await env.call('state')

  const made = await env.rt.learningRun()
  assert.equal(made, 1)
  assert.equal(env.requests.length, 1)
  assert.match(env.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  assert.match(env.requests[0].messages[0].content[0].text, /scripts\/deleted-tool\.mjs/)
  const proposal = (await env.call('state')).value.learning.b2[0]
  assert.equal(proposal.kind, 'agents')
  const approved = await env.call('learning-answer', { id: proposal.id, approve: true })
  assert.equal(approved.value.applied, true)
  assert.doesNotMatch(readFileSync(join(folder, 'AGENTS.md'), 'utf8'), /deleted-tool\.mjs/)
  // Subsequent run within interval skips hygiene (0 extra calls).
  assert.equal(await env.rt.learningRun(), 0)
  assert.equal(env.requests.length, 1)
})

test('skill review sees tail rules of 20 KB AGENTS.md and Bot instructions without half-blind truncation', async (t) => {
  const bigAgents = [
    '# Project Rules',
    '## Top Rules',
    '- Top rule line.',
    'Padding content '.repeat(1_200),
    '## Bottom Rules',
    '- Critical tail rule that must stay visible to skill dedup.',
  ].join('\n')
  assert.ok(bigAgents.length > 18_000 && bigAgents.length < LEARNING.agentsFileMax)
  const folder = projectFolder(t, { agents: bigAgents })
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always follow the bottom rule for checks.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Followed.' }] } } } },
    ],
  }
  const env = start({ seed, history, replies: [noneReply, noneReply] })
  t.after(() => env.stop())
  await env.call('state')
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()

  assert.equal(env.requests.length, 2)
  // Request 0 is AGENTS.md compaction mode; Request 1 is skill review with full outline + tail + instructions.
  assert.match(env.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  const skillPrompt = env.requests[1].messages[0].content[0].text
  assert.match(skillPrompt, /Focus on backend host stability\./)
  assert.match(skillPrompt, /## Bottom Rules/)
  assert.match(skillPrompt, /Critical tail rule that must stay visible to skill dedup\./)
})
