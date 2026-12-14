// #3871: a group whose admin turn fails with a local agent's
// `transport error (InvalidArgument, HTTP 400): Request contains an invalid argument.`
// must not look like an ordinary idle round. On the base build the failure is
// mistaken for "nothing running, goal not finished", so two goal-check wake-ups fire
// back to back, and the failed turn leaves nothing behind in the host log.
//
// The assertions below only describe what a user of the group observes: how many
// goal-check wake-ups the room gets, that recovery still works, that the reported
// HTTP status survives, and that `main.log` gets one privacy-safe line per failed turn.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { format } from 'node:util'
import { install as installGoals, startGoal } from '../src/host/goals.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const FAKE_ACP = FIXTURE('fake-acp.mjs')

// ---------------------------------------------------------------------------
// Goal side: the real goals module on a small room, with the relays it queues
// visible as the `[Goal check]` texts the room's Session would receive.
// ---------------------------------------------------------------------------

function goalRoom() {
  const checks = []
  const warnings = []
  const bots = new Map([
    ['chief', { id: 'chief', name: 'Chief' }],
    ['writer', { id: 'writer', name: 'Writer' }],
  ])
  const room = {
    id: 'r1',
    name: 'Ops',
    members: ['chief', 'writer'],
    mode: 'admin',
    admin: 'chief',
    named: true,
    sessions: { chief: 'gc', writer: 'gw' },
    log: [],
    seq: 0,
    seen: {},
  }
  const rt = {
    ctx: { sessions: { flush: async () => {} } },
    teamTools: [],
    state: { mainBotIds: ['main'], works: {}, exchanges: {} },
    roomProgress: new Map(),
    roomInbox: new Map(),
    warn: (pattern, ...args) => { warnings.push(format(pattern, ...args)) },
    botOf: id => bots.get(id),
    findBot: ref => bots.get(ref) ?? [...bots.values()].find(bot => bot.name === ref),
    isAdminOf: (target, id) => target.admin === id,
    isMain: id => id === 'main',
    roomOf: id => (id === room.id ? room : undefined),
    sessionOfRoom: target => target.sessions[target.admin],
    resolveAgent: async () => ({
      session: { id: 'gc' },
      followup: message => { checks.push(message.content?.[0]?.text ?? '') },
    }),
    logRoom: () => {},
    save: async () => {},
    roomStopGenOf: () => 0,
    noteRoomRelayQueued: () => {},
    roomRelayTaken: () => {},
    workingInRoom: () => [],
    roomBatchPending: () => false,
    deliver: async () => {},
    settleRoomReports: async () => {},
    stopRoomWork: async () => {},
    clearRoomIdleStreak: () => {},
  }
  installGoals(rt)
  const started = startGoal(room, {
    title: 'Ship v2',
    objective: 'Ship v2 with the new local agent',
    acceptance: 'the release is verified',
    stages: [{ title: 'Build', acceptance: 'the build passes', tasks: [{ bot: 'Writer', task: 'build it' }] }],
  }, 'chief', ref => rt.findBot(ref), () => [...bots.values()].map(bot => bot.name))
  assert.equal(started.error, undefined, started.error)
  // The admin's own turn failed: the group is still in the same stage and no other
  // member worked, exactly the round groups.js closes after a local-agent 400.
  const failedRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: ['Chief'],
    slots: [{ id: 'chief', name: 'Chief', status: 'failed', worked: false }],
  })
  const idleRound = () => ({
    stoppedOnly: false,
    userMessage: false,
    goalNudge: false,
    failed: [],
    slots: [{ id: 'chief', name: 'Chief', status: 'posted', worked: false }],
  })
  return { rt, room, checks, warnings, failedRound, idleRound }
}

const checksOnly = checks => checks.filter(text => text.includes('[Goal check]'))

test('#3871 a failed admin turn is not treated as an idle round', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  assert.deepEqual(
    checksOnly(host.checks),
    [],
    'a turn that failed must not wake the admin with a [Goal check] right away',
  )
})

test('#3871 a failed turn and its settlement do not wake the admin twice', async () => {
  const host = goalRoom()
  // The round that ended failed; a late `turn/end` settlement reaches the same room.
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  assert.ok(
    checksOnly(host.checks).length <= 1,
    `a failed turn woke the admin ${checksOnly(host.checks).length} times back to back`,
  )
  assert.deepEqual(checksOnly(host.checks), [])
})

test('#3871 an ordinary idle round still gets its goal check', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.equal(checksOnly(host.checks).length, 1, 'the idle check must survive the fix')
})

test('#3871 the goal still moves once the admin answers again', async () => {
  const host = goalRoom()
  await host.rt.goalDrive(host.room, host.failedRound())
  await host.rt.goalSettled(host.room)
  await host.rt.goalDrive(host.room, host.idleRound())
  assert.ok(
    checksOnly(host.checks).length >= 1,
    'a room that recovered must still be checked, or the goal is abandoned',
  )
  assert.equal(host.room.goal.status, 'active')
})

// ---------------------------------------------------------------------------
// Local agent side: the real ACP adapter against the fake CLI. The turn streams
// part of its answer, opens a tool call, then fails with the reported 400.
// ---------------------------------------------------------------------------

function makeAdapter({ rt, cwd }) {
  return new LocalAgentAdapter({
    rt,
    idleCloseMs: 10 * 60_000,
    activeToolCloseMs: 10 * 60_000,
    turnIdleGraceMs: 2 * 60_000,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => {
      assert.equal(kind, 'acp', 'these tests only run ACP engines')
      return new AcpEngine(route, { ...spec, command: process.execPath, args: [FAKE_ACP] }, { findExecutable: path => path })
    },
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const options = (sessionId, messages) => ({
  provider: 'local-antigravity',
  model: 'default',
  sessionId,
  messages,
  tools: [],
  signal: AbortSignal.timeout(120_000),
})

async function collect(stream) {
  const out = { text: '', finish: undefined, error: undefined }
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') out.text += chunk.text
      else if (chunk.type === 'finish') out.finish = chunk.reason
    }
  } catch (error) {
    out.error = error
  }
  return out
}

test('#3871 a failed local-agent turn keeps its HTTP 400 and lands one privacy-safe log line', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3871-'))
  const warnings = []
  const adapter = makeAdapter({ rt: { warn: (pattern, ...args) => { warnings.push(format(pattern, ...args)) } }, cwd })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const prompt = 'fail-http-400-after-output answer the release question, prompt-text-must-not-be-logged'
  const turn = await collect(adapter.stream(options('s-400', [user('m1', prompt)])))
  assert.ok(turn.error !== undefined, 'the turn must fail so the failure path is exercised')
  assert.match(turn.text, /partial answer before the failure/, 'the user saw output before the failure')

  // The reported status survives to the UI: 400, with no unconfirmed root cause.
  const { error } = turn
  const status = error.failure?.status ?? error.status
  assert.equal(status, 400, `expected HTTP 400, got ${status} (${error.code}: ${error.message})`)
  assert.doesNotMatch(String(error.code ?? ''), /CONTEXT_WINDOW_EXCEEDED|LOCAL_AGENT_QUOTA|REQUEST_TOO_LARGE/)
  assert.match(String(error.message ?? ''), /HTTP 400/)

  // main.log: one line that names the failure without the prompt or a credential.
  const logged = warnings.filter(line => line.includes('s-400'))
  assert.equal(logged.length, 1, `expected one diagnostic line for the failed turn, got: ${JSON.stringify(warnings)}`)
  const line = logged[0]
  assert.match(line, /(?:local-antigravity|antigravity)/i, `the line must name the provider: ${line}`)
  assert.match(line, /\b400\b/, `the line must keep the HTTP status: ${line}`)
  assert.match(line, /LOCAL_AGENT_ERROR|INVALID_ARGUMENT|invalid_argument/i, `the line must carry the normalised code: ${line}`)
  assert.doesNotMatch(line, /prompt-text-must-not-be-logged/, 'the line must not carry the prompt')
  assert.doesNotMatch(line, /sk-[A-Za-z0-9]|Bearer\s+[A-Za-z0-9]/i, 'the line must not carry a credential')
})
