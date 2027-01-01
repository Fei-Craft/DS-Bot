import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { approvalQuestionTitle, matchApprovalShortcut } from '../src/client/approval-card.js'
import { isMandatoryApproval, isMandatoryApprovalTool, MANDATORY_EVIDENCE_KINDS, MANDATORY_TOOLS } from '../src/host/approval-review.js'
import { fakeContext } from './fake-ctx.js'
import { createTestSession } from './test-session.js'

function makeTeam(extraBots = {}, overrides = {}) {
  return {
    version: 1,
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: 'Lead the team', color: 'cobalt', avatar: {}, createdAt: 1 },
      alpha: { id: 'alpha', sessionId: 'alpha', name: 'Alpha', role: 'Temp QA', instructions: 'Test A', color: 'mint', avatar: {}, createdAt: 2 },
      beta: { id: 'beta', sessionId: 'beta', name: 'Beta', role: 'Draft Writer', instructions: 'Test B', color: 'amber', avatar: {}, createdAt: 3 },
      gamma: { id: 'gamma', sessionId: 'gamma', name: 'Gamma', role: '', instructions: 'Test C', color: 'coral', avatar: {}, createdAt: 4 },
      ...extraBots,
    },
    rooms: {},
    questions: {},
    views: {},
    exchangeTurns: {},
    switching: {},
    prefs: {},
    ...overrides,
  }
}

async function createPermissionStack(t, { defaultPreset = 'workspace-write', approvalPolicy = 'ask' } = {}) {
  const dsh = new Context()
  await mountAgentLoopTestDependencies(dsh)
  dsh.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await dsh.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await dsh.plugin(ApprovalService, { policy: approvalPolicy })
  await dsh.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset,
  })
  const autoDispose = dsh.permissionPresets.registerAuto(() => {})
  t.after(async () => {
    await autoDispose()
    await dsh.fiber.dispose()
  })
  return dsh
}

async function setupDeleteHost(t, { extraBots = {}, teamOverrides = {}, preset = 'workspace-write' } = {}) {
  const dsh = await createPermissionStack(t)
  const home = mkdtempSync(join(tmpdir(), 'dsb-delete-bot-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam(extraBots, teamOverrides)))
  const sessions = new Map()
  const agents = {
    get: id => sessions.get(id),
    list: () => [...sessions.values()],
  }
  const ctx = fakeContext({
    services: {
      approval: dsh.approval,
      sandboxPolicy: dsh.sandboxPolicy,
      permissionPresets: dsh.permissionPresets,
      sessionProjections: dsh.sessionProjections,
      agents: {
        ...agents,
        turnBoundaryOf: session => dsh.agents.turnBoundaryOf(session),
      },
    },
  })
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  // Bridge DSH's real ApprovalService waterfall into DS Bot's Cordis context listener.
  dsh.on('approval/request', (request, next) => {
    const handlers = ctx.listeners.get('approval/request') ?? []
    let idx = 0
    const step = () => {
      const fn = handlers[idx++]
      return fn ? fn(request, step) : next()
    }
    return step()
  }, { prepend: true })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const makeAgent = async (id, sessionPreset = preset) => {
    const session = await createTestSession(t, id)
    if (sessionPreset) dsh.permissionPresets.set(session, sessionPreset)
    session.append('turn/start', { turn: 1 })
    const agent = { id, session }
    sessions.set(id, agent)
    return agent
  }
  const chiefAgent = await makeAgent('chief')
  const alphaAgent = await makeAgent('alpha')
  const tool = rt.teamTools.find(def => def.name === 'delete_bot')
  assert.ok(tool, 'delete_bot tool must be registered')
  return { rt, ctx, dsh, tool, chiefAgent, alphaAgent, makeAgent }
}

const waitForApproval = (rt, timeoutMs = 2000) => new Promise((resolve, reject) => {
  const existing = rt.approvalsView().find(entry => entry.tool === 'delete_bot')
  if (existing) { resolve(existing); return }
  const timer = setTimeout(() => { off(); reject(new Error('Timed out waiting for delete_bot approval card')) }, timeoutMs)
  const off = rt.onApproval((kind, entry) => {
    if (kind === 'open' && entry.tool === 'delete_bot') {
      clearTimeout(timer)
      off()
      resolve(entry)
    }
  })
})

test('delete_bot is registered as a mandatory local-human-only approval boundary', () => {
  assert.ok(MANDATORY_EVIDENCE_KINDS.has('bot-delete'))
  assert.ok(MANDATORY_TOOLS.has('delete_bot'))
  assert.equal(isMandatoryApprovalTool('delete_bot'), true)
  assert.equal(isMandatoryApproval({ toolName: 'delete_bot' }, undefined), true)
  assert.equal(isMandatoryApproval({}, { kind: 'bot-delete' }), true)
})

test('delete_bot preflight blocks non-Main callers, Main Bots, Private Bots, and unknown names without opening a card', async (t) => {
  const { rt, tool, chiefAgent, alphaAgent } = await setupDeleteHost(t, {
    extraBots: {
      cochief: { id: 'cochief', sessionId: 'cochief', name: 'CoChief', role: 'Co-lead', instructions: 'Lead', color: 'indigo', avatar: {}, createdAt: 5 },
      secret: { id: 'secret', sessionId: 'secret', name: 'Vault', role: 'Private', instructions: 'Secret', color: 'plum', private: true, avatar: {}, createdAt: 6 },
    },
    teamOverrides: { mainBotIds: ['chief', 'cochief'] },
  })
  let opened = 0
  rt.onApproval(kind => { if (kind === 'open') opened += 1 })

  const nonMain = await tool.execute({ bots: ['Beta'] }, { agent: alphaAgent, callId: 'c1' })
  assert.match(nonMain, /Only a Main Bot can delete Bots/)

  const empty = await tool.execute({ bots: [] }, { agent: chiefAgent, callId: 'c2' })
  assert.match(empty, /Provide at least one exact Bot name/)

  const missing = await tool.execute({ bots: ['Alpha', 'GhostA', 'GhostB'] }, { agent: chiefAgent, callId: 'c3' })
  assert.match(missing, /unknown Bots \(GhostA, GhostB\)/)
  assert.match(missing, /No Bots were deleted/)

  const mainRefused = await tool.execute({ bots: ['Alpha', 'CoChief', 'Chief'] }, { agent: chiefAgent, callId: 'c4' })
  assert.match(mainRefused, /Main Bots cannot be deleted/)
  assert.match(mainRefused, /CoChief/)
  assert.match(mainRefused, /Chief/)

  const privateRefused = await tool.execute({ bots: ['Alpha', 'Vault'] }, { agent: chiefAgent, callId: 'c5' })
  assert.match(privateRefused, /private Bot/i)
  assert.match(privateRefused, /No Bots were deleted/)

  assert.equal(opened, 0, 'preflight refusals must never open a confirmation card')
  assert.ok(rt.botOf('alpha') && rt.botOf('beta') && rt.botOf('cochief') && rt.botOf('secret'))
})

test('delete_bot batches multiple Bots into one confirmation card and deletes all upon local approval', async (t) => {
  const { rt, tool, chiefAgent } = await setupDeleteHost(t)
  const pending = tool.execute(
    { bots: ['Alpha', 'alpha', 'Beta', 'Gamma'], reason: 'Remove finished test Bots' },
    { agent: chiefAgent, callId: 'batch-1' },
  )
  const card = await waitForApproval(rt)
  assert.equal(card.tool, 'delete_bot')
  assert.equal(card.alwaysAllow, undefined, 'delete_bot must never offer Always allow')
  assert.deepEqual(card.detail?.bots, [
    { id: 'alpha', name: 'Alpha', role: 'Temp QA' },
    { id: 'beta', name: 'Beta', role: 'Draft Writer' },
    { id: 'gamma', name: 'Gamma' },
  ])
  assert.equal(card.detail?.note, 'Remove finished test Bots')
  assert.match(card.displayReason?.en ?? '', /Delete 3 Bots\?/)
  assert.match(card.displayReason?.zh ?? '', /删除这 3 个 Bot？/)
  assert.equal(rt.isLocalOnlyApproval(card.id), true)

  // External IM / API channels must be refused from approving bot deletion.
  assert.throws(() => rt.answerApproval(card.id, 'allow', { channel: 'im' }), /computer or phone/)
  assert.throws(() => rt.answerApproval(card.id, 'allow', { channel: 'api' }), /computer or phone/)

  // Local user approves once -> entire batch deletes.
  rt.answerApproval(card.id, 'allow')
  const result = await pending
  assert.equal(result, 'Deleted 3 Bots: "Alpha", "Beta", "Gamma". Their chat history is archived.')
  assert.equal(rt.botOf('alpha'), undefined)
  assert.equal(rt.botOf('beta'), undefined)
  assert.equal(rt.botOf('gamma'), undefined)
  assert.ok(rt.botOf('chief'), 'Main Bot remains untouched')
})

test('delete_bot rejection leaves every Bot untouched', async (t) => {
  const { rt, tool, chiefAgent } = await setupDeleteHost(t)
  const pending = tool.execute({ bots: ['Alpha', 'Beta'] }, { agent: chiefAgent, callId: 'reject-1' })
  const card = await waitForApproval(rt)
  rt.answerApproval(card.id, 'reject')
  const result = await pending
  assert.equal(result, 'Deletion was declined by the user. No Bots were deleted.')
  assert.ok(rt.botOf('alpha') && rt.botOf('beta'))
})

test('delete_bot forces manual confirmation under Auto review without calling review model', async (t) => {
  const { rt, tool, makeAgent } = await setupDeleteHost(t, {
    teamOverrides: {
      bots: {
        ...makeTeam().bots,
        chief: { ...makeTeam().bots.chief, permission: 'review' },
      },
    },
  })
  const reviewChief = await makeAgent('chief', 'workspace-write')
  const reviewCall = tool.execute({ bots: ['Alpha'] }, { agent: reviewChief, callId: 'rev-1' })
  const reviewCard = await waitForApproval(rt)
  assert.equal(reviewCard.review?.status, 'manual')
  assert.equal(reviewCard.review?.reasonCode, 'policy-manual')
  rt.answerApproval(reviewCard.id, 'reject')
  assert.match(await reviewCall, /declined by the user/)
  assert.ok(rt.botOf('alpha'))
})

test('delete_bot still requires local human confirmation under Full access (danger-full-access)', async (t) => {
  const { rt, tool, makeAgent } = await setupDeleteHost(t, {
    preset: 'danger-full-access',
    teamOverrides: {
      bots: {
        ...makeTeam().bots,
        chief: { ...makeTeam().bots.chief, permission: 'danger-full-access' },
      },
    },
  })
  const fullChief = await makeAgent('chief', 'danger-full-access')
  assert.equal(rt.isFullAccessSession(fullChief), true)
  const fullCall = tool.execute({ bots: ['Alpha'] }, { agent: fullChief, callId: 'full-1' })
  const fullCard = await waitForApproval(rt)
  assert.equal(fullCard.tool, 'delete_bot')
  assert.equal(fullCard.answerable, true)
  rt.answerApproval(fullCard.id, 'allow')
  const fullResult = await fullCall
  assert.equal(fullResult, 'Deleted Bot "Alpha". Its chat history is archived.')
  assert.equal(rt.botOf('alpha'), undefined)
})

test('delete_bot rejects execution if caller loses Main Bot rights while confirmation is pending', async (t) => {
  const { rt, tool, chiefAgent } = await setupDeleteHost(t)
  const pending = tool.execute({ bots: ['Alpha'] }, { agent: chiefAgent, callId: 'demote-1' })
  const card = await waitForApproval(rt)
  rt.state.mainBotIds = ['beta']
  rt.state.mainBotId = 'beta'
  rt.answerApproval(card.id, 'allow')
  const result = await pending
  assert.match(result, /Only a Main Bot can delete Bots/)
  assert.ok(rt.botOf('alpha'), 'Alpha must remain untouched after caller demotion')
})

test('delete_bot re-validates targets after approval against TOCTOU promotion, rename, privacy, and prior deletion', async (t) => {
  const { rt, tool, chiefAgent } = await setupDeleteHost(t, {
    extraBots: {
      delta: { id: 'delta', sessionId: 'delta', name: 'Delta', role: 'Extra', instructions: 'Test D', color: 'teal', avatar: {}, createdAt: 5 },
      epsilon: { id: 'epsilon', sessionId: 'epsilon', name: 'Epsilon', role: 'Extra', instructions: 'Test E', color: 'rose', avatar: {}, createdAt: 6 },
    },
  })
  const pending = tool.execute(
    { bots: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'] },
    { agent: chiefAgent, callId: 'toctou-1' },
  )
  const card = await waitForApproval(rt)

  // Mutate state while waiting for user confirmation:
  rt.state.mainBotIds = ['chief', 'beta'] // Beta promoted to Main Bot
  rt.state.bots.gamma.name = 'Important Gamma' // Gamma renamed
  rt.state.bots.delta.private = true // Delta turned private
  delete rt.state.bots.epsilon // Epsilon already removed

  rt.answerApproval(card.id, 'allow')
  const result = await pending
  assert.match(result, /^Deleted Bot "Alpha"\./)
  assert.match(result, /Beta \(became a Main Bot\)/)
  assert.match(result, /Gamma \(renamed to Important Gamma\)/)
  assert.match(result, /Delta \(became private\)/)
  assert.match(result, /Epsilon \(already deleted\)/)
  assert.equal(rt.botOf('alpha'), undefined)
  assert.ok(rt.botOf('beta'), 'promoted Main Bot must not be deleted')
  assert.ok(rt.botOf('gamma'), 'renamed Bot must not be deleted')
  assert.ok(rt.botOf('delta'), 'newly private Bot must not be deleted')
})

test('delete_bot formats large batches cleanly within 500-char reason limit while preserving full detail.bots', async (t) => {
  const extraBots = {}
  const names = []
  for (let i = 1; i <= 20; i += 1) {
    const id = `temp_${i}`
    const name = `TempWorkerBotNumber_${i}`
    extraBots[id] = { id, sessionId: id, name, role: `Worker ${i}`, instructions: 'Temp', color: 'mint', avatar: {}, createdAt: 10 + i }
    names.push(name)
  }
  const { rt, tool, chiefAgent } = await setupDeleteHost(t, { extraBots })
  const pending = tool.execute({ bots: names }, { agent: chiefAgent, callId: 'large-1' })
  const card = await waitForApproval(rt)
  assert.equal(card.detail?.bots?.length, 20, 'detail.bots must preserve all 20 targets for the confirmation card')
  assert.ok(card.reason.length <= 500)
  assert.ok((card.displayReason?.zh?.length ?? 0) <= 500)
  assert.match(card.reason, /\+\d+ more/)
  assert.match(card.displayReason?.zh ?? '', /等共 20 个/)
  rt.answerApproval(card.id, 'reject')
  await pending
})

test('delete_bot aborts remaining batch immediately on ELOCKLOST / read-only transition or mid-batch demotion', async (t) => {
  // 1) ELOCKLOST mid-batch stops immediately without calling deleteBot on remaining Bots.
  {
    const { rt, tool, chiefAgent } = await setupDeleteHost(t)
    const attempted = []
    let readOnlyMessage
    const origDelete = rt.deleteBot
    rt.readOnly = () => readOnlyMessage
    rt.deleteBot = async (id) => {
      attempted.push(id)
      if (id === 'alpha') {
        readOnlyMessage = 'Another host took the team lock.'
        throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      }
      return origDelete(id)
    }
    const pending = tool.execute({ bots: ['Alpha', 'Beta', 'Gamma'] }, { agent: chiefAgent, callId: 'locklost-1' })
    const card = await waitForApproval(rt)
    rt.answerApproval(card.id, 'allow')
    const result = await pending
    assert.deepEqual(attempted, ['alpha'], 'remaining Bots must never be touched after ELOCKLOST')
    assert.match(result, /Failed: Alpha \(lock lost\)/)
    assert.match(result, /Beta \(stopped after losing write lock\)/)
    assert.match(result, /Gamma \(stopped after losing write lock\)/)
    assert.ok(rt.botOf('beta') && rt.botOf('gamma'))
    // Defense-in-depth: direct roster.deleteBot also refuses while read-only.
    await assert.rejects(() => origDelete('beta'), err => err?.code === 'bot/read-only')
  }

  // 2) Mid-batch caller demotion stops before deleting remaining Bots.
  {
    const { rt, tool, chiefAgent } = await setupDeleteHost(t)
    const attempted = []
    const origDelete = rt.deleteBot
    rt.deleteBot = async (id) => {
      attempted.push(id)
      await origDelete(id)
      if (id === 'alpha') {
        rt.state.mainBotIds = ['beta']
        rt.state.mainBotId = 'beta'
      }
    }
    const pending = tool.execute({ bots: ['Alpha', 'Gamma'] }, { agent: chiefAgent, callId: 'mid-demote-1' })
    const card = await waitForApproval(rt)
    rt.answerApproval(card.id, 'allow')
    const result = await pending
    assert.deepEqual(attempted, ['alpha'])
    assert.match(result, /Deleted Bot "Alpha"\./)
    assert.match(result, /Gamma \(caller lost Main Bot rights\)/)
    assert.ok(rt.botOf('gamma'), 'Gamma must remain intact after mid-batch caller demotion')
  }
})

test('privacy execute guard blocks delete_bot targeting a Private Bot before tool execution', async (t) => {
  const { ctx, chiefAgent } = await setupDeleteHost(t, {
    extraBots: {
      secret: { id: 'secret', sessionId: 'secret', name: 'Vault', role: 'Private', instructions: 'Secret', color: 'plum', private: true, avatar: {}, createdAt: 6 },
    },
  })
  const executeHooks = ctx.listeners.get('tools/execute') ?? []
  assert.ok(executeHooks.length > 0, 'privacy tools/execute listeners must be installed')
  let reachedNext = false
  const exec = { name: 'delete_bot', agent: chiefAgent, arguments: { bots: ['Alpha', 'Vault'] }, callId: 'priv-1' }
  const runChain = async (idx = 0) => {
    const fn = executeHooks[idx]
    if (!fn) { reachedNext = true; return 'ok' }
    return fn(exec, () => runChain(idx + 1))
  }
  await assert.rejects(() => runChain(), /Vault is a private Bot/)
  assert.equal(reachedNext, false, 'privacy guard must reject before delete_bot executes')
})

test('approvalQuestionTitle renders clear single and batch titles for delete_bot', () => {
  assert.equal(
    approvalQuestionTitle({ tool: 'delete_bot', detail: { bots: [{ id: 'a', name: 'Alpha' }] } }, 'Chief'),
    'Delete Alpha?',
  )
  assert.equal(
    approvalQuestionTitle({ tool: 'delete_bot', detail: { bots: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }] } }, 'Chief'),
    'Delete 2 Bots?',
  )
  assert.equal(
    approvalQuestionTitle({ tool: 'delete_bot', detail: {} }, 'Chief'),
    'Delete Bots?',
  )
  // Sanity: shortcut helper still identifies Enter/Escape for non-delete cards; ToolApprovalCard guards delete_bot Enter.
  const cardEl = { contains: node => node === cardEl }
  const doc = { activeElement: cardEl, querySelector: () => null }
  assert.equal(matchApprovalShortcut({ key: 'Escape', target: cardEl, currentTarget: cardEl }, { cardEl, doc, escapeLayerOpen: false }), 'reject')
})
