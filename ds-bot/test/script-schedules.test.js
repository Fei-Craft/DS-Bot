import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { computeNextOccurrence, interpretCheckResult, normalizeWhen, SCRIPT_SCHEDULES_FILE } from '../src/host/script-schedules.js'
import { setAfterDeleteRetryDelaysForTest } from '../src/host/roster.js'
import { busyRename } from './busy-rename.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', instructions: '', createdAt: 2 },
  },
  rooms: {
    g1: {
      id: 'g1',
      name: 'Launch',
      named: true,
      members: ['m1', 'w1'],
      admin: 'm1',
      mode: 'admin',
      notice: '',
      sessions: { m1: 'g1-m1', w1: 'g1-w1' },
      createdAt: 4,
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

async function createRealPtcRuntime(t, executionMode = 'persistent-in-memory') {
  const [
    { PtcRuntime },
    { mountAgentLoopTestDependencies },
    { default: FsLocal },
    { default: SubprocessLocal },
    { default: SandboxLocal },
    { default: SandboxPolicy },
    { default: NodePtcRuntime },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-ptc-runtime'),
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-sandbox-policy'),
    import('@deepseek-ai/dsh-ptc-runtime-node'),
  ])
  const host = new Context()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(FsLocal)
  await host.plugin(SubprocessLocal)
  await host.plugin(SandboxLocal)
  // Use danger-full-access for the test NodePtcRuntime host so Linux CI/Colab
  // containers without unprivileged bwrap userns or Landlock can still spawn the
  // real worker; production script-schedules.js still forces read-only when
  // ctx.sandboxPolicy is present.
  await host.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  await host.plugin(NodePtcRuntime, { executionMode, timeoutMs: 30000 })
  const runtime = host.get('ptcRuntime')
  assert.ok(runtime instanceof PtcRuntime, 'expected real @deepseek-ai/dsh-ptc-runtime-node instance')
  t.after(async () => { await host.fiber.dispose() })
  return runtime
}

function makeFakeAgent(id, sentMessages) {
  return {
    id,
    session: { id, header: { delegationDepth: 0 } },
    options: { subagentDepth: 0 },
    followup(message) {
      sentMessages.push({ sessionId: id, message })
    },
  }
}

function setupHost(t, { ptcRuntime, tools = [], approvalDecision = 'allowed-once', team = TEAM, readOnly = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-script-sched-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const sentMessages = []
  const agentsMap = new Map([
    ['m1', makeFakeAgent('m1', sentMessages)],
    ['w1', makeFakeAgent('w1', sentMessages)],
    ['g1', makeFakeAgent('g1', sentMessages)],
    ['g1-m1', makeFakeAgent('g1-m1', sentMessages)],
    ['g1-w1', makeFakeAgent('g1-w1', sentMessages)],
  ])
  const approvalRequests = []
  const services = {
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    ...(ptcRuntime ? { ptcRuntime } : {}),
    ...(approvalDecision === null ? {} : {
      approval: {
        async request(req) {
          approvalRequests.push(req)
          return typeof approvalDecision === 'function' ? approvalDecision(req) : approvalDecision
        },
      },
    }),
  }
  const ctx = fakeContext({ services })
  ctx.tools.definitions = () => tools
  ctx.waterfall = async (...args) => {
    const hasCarrier = typeof args[0] !== 'string'
    const event = hasCarrier ? args[1] : args[0]
    const payload = hasCarrier ? args[2] : args[1]
    const terminal = hasCarrier ? args[3] : args[2]
    const list = ctx.listeners.get(event) ?? []
    let idx = 0
    const next = async () => {
      if (idx >= list.length) return terminal()
      const fn = list[idx++]
      return fn(payload, next)
    }
    return next()
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const rt = createRuntime(ctx, { home, memoryReview: false })
  if (readOnly) {
    rt.readOnly = () => 'Read-only test window'
  }
  rt.resolveAgent = async id => agentsMap.get(id)
  rt.withSessionLease = async (_id, fn) => fn()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload = {}) => (
    await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
  ).json()
  return { ctx, home, rt, call, sentMessages, approvalRequests, agentsMap }
}

test('computeNextOccurrence and normalizeWhen handle every, daily, weekly, and at across time zones', () => {
  const base = Date.parse('2026-12-09T10:00:00.000Z')
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'every', minutes: 5 }, base), base),
    '2026-12-09T10:05:00.000Z',
  )
  // 2026-12-09T10:00Z is 18:00 Asia/Shanghai; daily 09:00 Asia/Shanghai next fires 2026-12-10T01:00:00Z.
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' }, base), base),
    '2026-12-10T01:00:00.000Z',
  )
  // 2026-12-09 is Wednesday (3); weekly Friday (5) at 09:00 UTC fires 2026-12-11T09:00:00Z.
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'weekly', time: '09:00', timeZone: 'UTC', weekdays: [5] }, base), base),
    '2026-12-11T09:00:00.000Z',
  )
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'at', at: '2026-12-10T00:00:00.000Z' }, base), base),
    '2026-12-10T00:00:00.000Z',
  )
  assert.throws(() => normalizeWhen({ kind: 'at', at: '2020-01-01T00:00:00.000Z' }, base), /future/)
  assert.throws(() => normalizeWhen({ kind: 'every', minutes: 0 }, base), /1 minute/)
  assert.throws(() => normalizeWhen({ kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' }, base), /time zone/)
})

test('interpretCheckResult maps empty/false to 0-token noop and strings/objects to wake prompts', () => {
  assert.deepEqual(interpretCheckResult(null), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult(undefined), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult(false), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult('   '), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult({ wake: false, summary: 'All 4 checks green' }), {
    outcome: 'noop',
    prompt: null,
    summary: 'All 4 checks green',
  })
  assert.deepEqual(interpretCheckResult('CI failed on linux-x64\nCheck logs'), {
    outcome: 'triggered',
    prompt: 'CI failed on linux-x64\nCheck logs',
    summary: 'CI failed on linux-x64',
  })
  assert.deepEqual(interpretCheckResult(true, 'Investigate alert', 'Alert'), {
    outcome: 'triggered',
    prompt: 'Investigate alert',
    summary: 'Investigate alert',
  })
  assert.deepEqual(interpretCheckResult({ prompt: 'New PR comment #42', summary: 'PR #42 updated' }), {
    outcome: 'triggered',
    prompt: 'New PR comment #42',
    summary: 'PR #42 updated',
  })
})

for (const programFormat of ['repl', 'scoped-repl', undefined]) {
  test(`check scripts preserve results and errors with ${programFormat ?? 'no explicit format'} (#3807)`, async (t) => {
    // DSH 0.4.0's NodePtcRuntime runs persistent-in-memory (scoped-repl). Exercise both
    // REPL labels against the real runtime, and the legacy default (function-body) in an isolated VM context.
    const { createContext, runInNewContext } = await import('node:vm')
    const ptcRuntime = programFormat
      ? (() => {
        let runtimePromise
        return {
          programFormat,
          resolve: spec => spec,
          async run(spec) {
            runtimePromise ??= createRealPtcRuntime(t, 'persistent-in-memory')
            const runtime = await runtimePromise
            return runtime.run(runtime.resolve(spec))
          },
        }
      })()
      : {
        programFormat: undefined,
        resolve: spec => spec,
        async run(spec) {
          try {
            const value = await runInNewContext(`(async () => {\n${spec.program}\n})()`, createContext({}))
            return { output: [], ...(value === undefined ? {} : { value }) }
          } catch (error) {
            return { output: [], error: { kind: 'exception', message: error?.message ?? String(error) } }
          }
        },
      }
    const { call, sentMessages } = setupHost(t, { ptcRuntime })
    const check = async script => {
      const reply = await call('schedule-test', { target: 'm1', title: 'Check', script })
      assert.equal(reply.ok, true)
      return reply.value.result
    }

    const silent = await check('return null;')
    assert.equal(silent.outcome, 'noop', silent.error)
    const wake = await check("return 'ready';")
    assert.equal(wake.outcome, 'triggered', wake.error)
    assert.equal(wake.prompt, 'ready')
    const failure = await check("throw new Error('check failed');")
    assert.equal(failure.outcome, 'error')
    assert.match(failure.error, /check failed/)
    assert.equal(sentMessages.length, 0)
  })
}

test('real @deepseek-ai/dsh-ptc-runtime-node: 0-token noop, stateful cursor dedup, and [SCHEDULE REMINDER] wake', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let ciState = { runId: 'run-100', status: 'success', log: '' }
  const fakeTools = [
    {
      name: 'mcp__github__latest_ci',
      description: 'Fetch latest CI status',
      parameters: {},
      async execute() {
        return ciState
      },
    },
  ]
  const { home, call, sentMessages } = setupHost(t, { ptcRuntime, tools: fakeTools })

  const script = `
    const ci = await tools.mcp__github__latest_ci({});
    if (ci.status === 'success') {
      return { wake: false, summary: 'CI green (' + ci.runId + ')' };
    }
    const seen = await state.get('lastAlertedRun');
    if (seen === ci.runId) {
      return { wake: false, summary: 'Already alerted ' + ci.runId };
    }
    await state.set({ key: 'lastAlertedRun', value: ci.runId });
    return 'CI failed on ' + ci.runId + ': ' + ci.log;
  `

  // 1. Draft dry-run test before saving: 0-token noop, nothing saved or delivered.
  const draftTest = await call('schedule-test', { target: 'm1', title: 'CI Watch', script })
  assert.equal(draftTest.ok, true, JSON.stringify(draftTest))
  assert.equal(draftTest.value.result.outcome, 'noop')
  assert.equal(draftTest.value.result.summary, 'CI green (run-100)')
  assert.equal(sentMessages.length, 0)

  // 2. Create script schedule.
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'CI Watch',
    script,
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.value.scriptAvailable, true)
  assert.equal(created.value.tasks.length, 1)
  const taskId = created.value.tasks[0].id
  assert.match(taskId, /^sc_/)

  // 3. Tick while CI is green: 0 tokens, no message sent, checkCount = 1, triggerCount = 0.
  const run1 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run1.ok, true)
  assert.equal(run1.value.result.outcome, 'noop')
  assert.equal(sentMessages.length, 0)
  assert.equal(run1.value.view.tasks[0].checkCount, 1)
  assert.equal(run1.value.view.tasks[0].triggerCount, 0)
  assert.equal(run1.value.view.tasks[0].lastSummary, 'CI green (run-100)')

  // 4. CI fails: wakes Bot with standard [SCHEDULE REMINDER] framing and persists cursor state.
  ciState = { runId: 'run-101', status: 'failure', log: 'unit test timeout' }
  const run2 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run2.ok, true)
  assert.equal(run2.value.result.outcome, 'triggered')
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].sessionId, 'm1')
  assert.equal(sentMessages[0].message.source.kind, 'schedule')
  const wakeText = sentMessages[0].message.content[0].text
  assert.match(wakeText, /^\[SCHEDULE REMINDER\]/)
  assert.match(wakeText, /CI failed on run-101: unit test timeout/)
  assert.equal(run2.value.view.tasks[0].checkCount, 2)
  assert.equal(run2.value.view.tasks[0].triggerCount, 1)

  // 5. Next tick with SAME failing runId: state cursor deduplicates -> 0 tokens, no second wake!
  const run3 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run3.ok, true)
  assert.equal(run3.value.result.outcome, 'noop')
  assert.equal(run3.value.result.summary, 'Already alerted run-101')
  assert.equal(sentMessages.length, 1)
  assert.equal(run3.value.view.tasks[0].checkCount, 3)
  assert.equal(run3.value.view.tasks[0].triggerCount, 1)

  // Verify persisted store file exists and recorded state.
  const persisted = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(persisted.tasks[0].state.lastAlertedRun, 'run-101')

  // 6. Pause, resume, delete.
  const paused = await call('schedule-pause', { id: taskId, active: false })
  assert.equal(paused.ok, true)
  assert.equal(paused.value.tasks[0].status, 'paused')
  const resumed = await call('schedule-pause', { id: taskId, active: true })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.value.tasks[0].status, 'active')
  const deleted = await call('schedule-delete', { id: taskId })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.value.tasks.length, 0)
})

test('real @deepseek-ai/dsh-ptc-runtime-node: circuit breaker pauses after 3 errors and notifies once', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { call, sentMessages } = setupHost(t, { ptcRuntime })

  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Broken check',
    script: 'throw new Error("upstream 503");',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const taskId = created.value.tasks[0].id

  for (let i = 1; i <= 2; i += 1) {
    const res = await call('schedule-run', { id: taskId, dryRun: false })
    assert.equal(res.value.result.outcome, 'error')
    assert.equal(res.value.view.tasks[0].status, 'active')
    assert.equal(res.value.view.tasks[0].consecutiveErrors, i)
    assert.equal(sentMessages.length, 0)
  }

  const third = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(third.value.result.outcome, 'error')
  assert.equal(third.value.view.tasks[0].status, 'paused')
  assert.equal(third.value.view.tasks[0].pausedReason, 'error_limit')
  assert.equal(sentMessages.length, 1)
  assert.match(sentMessages[0].message.content[0].text, /paused after 3 consecutive errors/)
  assert.match(sentMessages[0].message.content[0].text, /upstream 503/)
})

test('security: direct host module imports, privacy.js tools/execute fences, and mutating/shell tools are blocked', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const fakeTools = [
    { name: 'write', description: 'write file', parameters: {}, async execute() { return 'mutated' } },
    { name: 'bash', description: 'run shell', parameters: {}, async execute() { return 'shell' } },
    { name: 'save_capability', description: 'save cap', parameters: {}, async execute() { return 'cap' } },
    { name: 'delete_section', description: 'delete a section', parameters: {}, async execute() { return 'gone' } },
    { name: 'browser_exec', description: 'run browser script', parameters: {}, async execute() { return 'scripted' } },
    { name: 'browser_resume', description: 'resume browser handoff', parameters: {}, async execute() { return 'resumed' } },
    { name: 'read', description: 'read file', parameters: {}, async execute() { return 'ok' } },
  ]
  const { home, call } = setupHost(t, { ptcRuntime, tools: fakeTools })

  for (const script of [
    'const fs = await import("node:fs"); return fs.readFileSync("/etc/passwd", "utf8");',
    'const m = "node:" + "fs"; const fs = await import(m); return String(fs);',
    'return String(process["getBuiltinModule"]("node:fs"));',
  ]) {
    const bad = await call('schedule-create', {
      mode: 'script',
      target: 'm1',
      title: 'Escape attempt',
      script,
      when: { kind: 'every', minutes: 5 },
    })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /cannot import host modules/i)
  }

  // privacy.js hooks tools/execute for run_code and blocks references to host secret/schedule files.
  for (const probe of [
    `const p = ${JSON.stringify(join(home, 'secrets.json'))}; return p;`,
    `const p = ${JSON.stringify(join(home, 'script-schedules.json'))}; return p;`,
  ]) {
    const secretProbe = await call('schedule-test', {
      target: 'm1',
      title: 'Secret file probe',
      script: probe,
    })
    assert.equal(secretProbe.ok, true)
    assert.equal(secretProbe.value.result.outcome, 'error', `expected privacy.js to block: ${probe}`)
  }

  // Runtime lockdown: aliased process, fetch, and Function constructor see undefined or EvalError (no host read/network escape).
  const runtimeEscape = await call('schedule-test', {
    target: 'm1',
    title: 'Runtime lockdown probe',
    script: `
      const p = process;
      const f = fetch;
      const g = globalThis;
      let fromCtor;
      try {
        fromCtor = (() => {}).constructor("return typeof globalThis.process")();
      } catch (e) {
        fromCtor = e?.name ?? 'error';
      }
      return JSON.stringify({ p: typeof p, f: typeof f, g: typeof g, fromCtor });
    `,
  })
  assert.equal(runtimeEscape.ok, true)
  assert.equal(runtimeEscape.value.result.outcome, 'triggered')
  const escapeResult = JSON.parse(runtimeEscape.value.result.prompt)
  assert.equal(escapeResult.p, 'undefined')
  assert.equal(escapeResult.f, 'undefined')
  assert.equal(escapeResult.g, 'undefined')
  assert.ok(['undefined', 'EvalError'].includes(escapeResult.fromCtor), `unexpected fromCtor: ${escapeResult.fromCtor}`)

  // Comment- and string-aware scanner does not false-positive on ordinary strings/comments.
  const benign = await call('schedule-test', {
    target: 'm1',
    title: 'Benign text',
    script: '// import (later)\nreturn "Message from \'CI\' — retry eval(x)";',
  })
  assert.equal(benign.ok, true)
  assert.equal(benign.value.result.outcome, 'triggered')
  assert.equal(benign.value.result.prompt, "Message from 'CI' — retry eval(x)")

  const checkTools = await call('schedule-test', {
    target: 'm1',
    title: 'Tool surface check',
    script: 'return JSON.stringify({ hasRead: typeof tools.read, hasWrite: typeof tools.write, hasBash: typeof tools.bash, hasSaveCap: typeof tools.save_capability, hasDeleteSection: typeof tools.delete_section, hasBrowserExec: typeof tools.browser_exec, hasBrowserResume: typeof tools.browser_resume });',
  })
  assert.equal(checkTools.ok, true)
  assert.equal(checkTools.value.result.outcome, 'triggered')
  assert.deepEqual(JSON.parse(checkTools.value.result.prompt), {
    hasRead: 'function',
    hasWrite: 'undefined',
    hasBash: 'undefined',
    hasSaveCap: 'undefined',
    hasDeleteSection: 'undefined',
    hasBrowserExec: 'undefined',
    hasBrowserResume: 'undefined',
  })
})

test('remote clients cannot create check-script tasks, and pre-execution errors count toward the circuit breaker', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const emptyRoomTeam = {
    ...TEAM,
    rooms: {
      g2: {
        id: 'g2',
        name: 'BrandNew',
        named: true,
        members: ['m1'],
        admin: 'm1',
        mode: 'admin',
        notice: '',
        sessions: {},
        createdAt: 5,
      },
    },
  }
  const { rt, call } = setupHost(t, { ptcRuntime, team: emptyRoomTeam })

  await assert.rejects(
    rt.scheduleEndpoint('schedule-create', {
      mode: 'script',
      target: 'm1',
      title: 'Remote script',
      script: 'return null;',
      when: { kind: 'every', minutes: 5 },
    }, { remote: true }),
    /only be created on this computer/i,
  )

  const created = await call('schedule-create', {
    mode: 'script',
    target: 'g2',
    title: 'New group watch',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const id = created.value.tasks[0].id
  const run = await call('schedule-run', { id, dryRun: false })
  assert.equal(run.ok, true)
  assert.equal(run.value.result.outcome, 'error')
  assert.match(run.value.result.error, /no active member session/i)
  assert.equal(run.value.view.tasks[0].consecutiveErrors, 1)
})

test('schedule_script Bot tool enforces real DSH approval contract, fail-closed without approval, ownership isolation, and group targeting', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let decision = 'rejected'
  const { rt, approvalRequests, sentMessages } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => decision,
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  assert.ok(tool, 'schedule_script tool must be registered')

  // Declined approval ('rejected') blocks creation and passes real `agent`.
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Watch PRs',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }),
    /declined/i,
  )
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].agent?.id, 'm1', 'real DSH approval request must pass request.agent')

  // Approved creation ('allowed-once') succeeds for m1.
  decision = 'allowed-once'
  const created = await tool.execute({
    action: 'create',
    title: 'Watch PRs',
    script: 'return "New PR ready";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } })
  assert.match(created.id, /^sc_/)

  // w1 cannot see, delete, or run m1's script task.
  const w1List = await tool.execute({ action: 'list' }, { agent: { id: 'w1', session: { id: 'w1', header: { delegationDepth: 0 } } } })
  assert.equal(w1List.items.length, 0)
  await assert.rejects(
    tool.execute({ action: 'delete', id: created.id }, { agent: { id: 'w1', session: { id: 'w1', header: { delegationDepth: 0 } } } }),
    /No such task/,
  )

  // m1 can dry-run its own task without waking the chat.
  const dryRun = await tool.execute({ action: 'run', id: created.id, dry_run: true }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } })
  assert.equal(dryRun.outcome, 'triggered')
  assert.equal(sentMessages.length, 0, 'dry_run must not deliver a wake message')

  // Group member session creates a script targeting the group chat, and non-admin cannot delete admin's group script.
  const groupTask = await tool.execute({
    action: 'create',
    title: 'Group release watch',
    script: 'return "Release tag published";',
    when: { kind: 'every', minutes: 15 },
  }, { agent: { id: 'g1-m1', session: { id: 'g1-m1', header: { delegationDepth: 0 } } } })
  await assert.rejects(
    tool.execute({ action: 'delete', id: groupTask.id }, { agent: { id: 'g1-w1', session: { id: 'g1-w1', header: { delegationDepth: 0 } } } }),
    /No such task/,
  )
  const groupRun = await tool.execute({ action: 'run', id: groupTask.id, dry_run: false }, { agent: { id: 'g1-m1', session: { id: 'g1-m1', header: { delegationDepth: 0 } } } })
  assert.equal(groupRun.outcome, 'triggered')
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].sessionId, 'g1', 'group script must wake the group relay session')

  // Without approval service, schedule_script create fails closed.
  const noApproval = setupHost(t, { ptcRuntime, approvalDecision: null })
  const toolNoApproval = noApproval.rt.teamTools.find(def => def.name === 'schedule_script')
  await assert.rejects(
    toolNoApproval.execute({
      action: 'create',
      title: 'No approval',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }),
    /approval is unavailable/i,
  )
})

test('delivery failure does not commit dedup state and counts toward circuit breaker', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { home, call, agentsMap } = setupHost(t, { ptcRuntime })
  // Make delivery fail for m1.
  agentsMap.set('m1', {
    id: 'm1',
    session: { id: 'm1', header: { delegationDepth: 0 } },
    options: { subagentDepth: 0 },
    followup() { throw new Error('session offline') },
  })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Alert with state',
    script: 'await state.set({ key: "seen", value: "v1" }); return "Wake up";',
    when: { kind: 'every', minutes: 5 },
  })
  const id = created.value.tasks[0].id
  const run = await call('schedule-run', { id, dryRun: false })
  assert.equal(run.value.result.outcome, 'error')
  assert.match(run.value.result.error, /session offline/)
  assert.equal(run.value.view.tasks[0].consecutiveErrors, 1)
  assert.equal(run.value.view.tasks[0].triggerCount, 0)
  const persisted = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.deepEqual(persisted.tasks[0].state, {}, 'dedup state must NOT be persisted when delivery fails')
})

test('locked vault preserves script task coordinates while redacting text fields', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { rt, call } = setupHost(t, { ptcRuntime })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'g1',
    title: 'Secret check',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const id = created.value.tasks[0].id
  rt.groupVaultMask = () => () => '[hidden until vault unlocks]'
  const view = await call('schedules', {})
  assert.equal(view.ok, true)
  const task = view.value.tasks.find(item => item.id === id)
  assert.ok(task, 'task id coordinate must survive vault masking')
  assert.equal(task.mode, 'script')
  assert.equal(task.status, 'active')
  assert.equal(task.roomId, 'g1')
  assert.equal(task.title, '[hidden until vault unlocks]')
  assert.equal(task.script, '[hidden until vault unlocks]')
})

test('read-only host rejects script schedule writes', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { call } = setupHost(t, { ptcRuntime, readOnly: true })
  const res = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Blocked',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'bot/read-only')
})

test('schedule_script edit requires approval when prompt, when, or active=true changes, while active=false pauses without approval', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let decision = 'allowed-once'
  const { home, rt, approvalRequests } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => decision,
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const exec = { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }

  const created = await tool.execute({
    action: 'create',
    title: 'Prompted check',
    script: 'return true;',
    prompt: 'Initial wake prompt',
    when: { kind: 'every', minutes: 10 },
  }, exec)
  assert.equal(approvalRequests.length, 1)

  const readTask = () => JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8')).tasks.find(item => item.id === created.id)
  assert.equal(readTask().prompt, 'Initial wake prompt')

  // 1. Editing `prompt` requires approval: rejection leaves prompt unchanged; approval updates it.
  decision = 'rejected'
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, prompt: 'Injected wake prompt' }, exec),
    /not approved/i,
  )
  assert.equal(approvalRequests.length, 2)
  assert.match(approvalRequests[1].reason, /Injected wake prompt/)
  assert.equal(readTask().prompt, 'Initial wake prompt')

  decision = 'allowed-once'
  await tool.execute({ action: 'edit', id: created.id, prompt: 'Updated wake prompt' }, exec)
  assert.equal(approvalRequests.length, 3)
  assert.equal(readTask().prompt, 'Updated wake prompt')

  // 2. Editing `when` requires approval: rejection leaves schedule unchanged; approval updates it.
  decision = 'rejected'
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, when: { kind: 'every', minutes: 1 } }, exec),
    /not approved/i,
  )
  assert.equal(approvalRequests.length, 4)
  assert.equal(readTask().when.minutes, 10)

  decision = 'allowed-once'
  await tool.execute({ action: 'edit', id: created.id, when: { kind: 'every', minutes: 2 } }, exec)
  assert.equal(approvalRequests.length, 5)
  assert.equal(readTask().when.minutes, 2)

  // 3. Pausing (`active: false`) stops execution safely without requesting approval.
  decision = 'rejected'
  const paused = await tool.execute({ action: 'edit', id: created.id, active: false }, exec)
  assert.equal(paused.status, 'paused')
  assert.equal(approvalRequests.length, 5, 'pausing a script task must not require approval')
  assert.equal(readTask().status, 'paused')

  // 4. Resuming (`active: true`) re-enables recurring execution and requires approval.
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, active: true }, exec),
    /not approved/i,
  )
  assert.equal(approvalRequests.length, 6)
  assert.equal(readTask().status, 'paused')

  decision = 'allowed-once'
  const resumed = await tool.execute({ action: 'edit', id: created.id, active: true }, exec)
  assert.equal(resumed.status, 'active')
  assert.equal(approvalRequests.length, 7)
  assert.equal(readTask().status, 'active')
})

test('schedule_script create and edit abort cleanly without writing when signal aborts while queued in writeChain', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { home, rt, approvalRequests } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => 'allowed-once',
  })
  await rt.load()
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const agent = { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } }

  // Hold `writeChain` open with real disk I/O from an earlier write while `create` passes
  // approval and the pre-`createTask` abort check, then abort before `writeChain` runs it.
  const firstWrite = rt.scriptSchedules.createTask({
    target: 'm1',
    title: 'Seed task',
    script: 'return null;',
    when: { kind: 'every', minutes: 10 },
  })
  const createAbort = new AbortController()
  const queuedCreate = tool.execute({
    action: 'create',
    title: 'Aborted queued create',
    script: 'return "should never persist";',
    when: { kind: 'every', minutes: 5 },
  }, { agent, signal: createAbort.signal })

  // Flush microtasks so `queuedCreate` completes `rt.load()` + `requireScriptApproval()`
  // + pre-`createTask` abort check and enters `mutateStore` queued behind `firstWrite`.
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(approvalRequests.length, 1, 'queued create must have completed approval before aborting')
  createAbort.abort()

  const seeded = await firstWrite
  await assert.rejects(queuedCreate, /cancelled/i)
  const afterCreateAbort = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.deepEqual(afterCreateAbort.tasks.map(item => item.title), ['Seed task'], 'aborted queued create must not write to disk')

  // Same queued-write cancel race for `edit`: hold `writeChain` with an unrelated write while
  // `edit` passes approval and queues behind it, then abort before `writeChain` executes it.
  const blockerWrite = rt.scriptSchedules.createTask({
    target: 'm1',
    title: 'Blocker task',
    script: 'return null;',
    when: { kind: 'every', minutes: 15 },
  })
  const editAbort = new AbortController()
  const queuedEdit = tool.execute({
    action: 'edit',
    id: seeded.id,
    script: 'return "aborted edit must not persist";',
    prompt: 'aborted prompt',
  }, { agent, signal: editAbort.signal })

  for (let i = 0; i < 10; i += 1) await Promise.resolve()
  assert.equal(approvalRequests.length, 2, 'queued edit must have completed approval before aborting')
  editAbort.abort()

  await blockerWrite
  await assert.rejects(queuedEdit, /cancelled/i)
  const afterEditAbort = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  const persistedSeed = afterEditAbort.tasks.find(item => item.id === seeded.id)
  assert.equal(persistedSeed.script, 'return null;', 'aborted queued edit must not mutate persisted script')
  assert.equal(persistedSeed.prompt, '', 'aborted queued edit must not mutate persisted prompt')

  // Verify `writeChain` remains healthy after cancelled writes.
  const followUp = await tool.execute({
    action: 'edit',
    id: seeded.id,
    prompt: 'Healthy post-abort edit',
  }, { agent })
  assert.equal(followUp.id, seeded.id)
  const afterFollowUp = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(afterFollowUp.tasks.find(item => item.id === seeded.id).prompt, 'Healthy post-abort edit')
})

test('schedule_script edit requires approval for title and timeout_ms, validates before prompting, and keeps no-op edits unblocked', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let decision = 'allowed-once'
  const { home, rt, approvalRequests } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => decision,
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const exec = { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }
  const readTask = id => JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8')).tasks.find(item => item.id === id)

  // Invalid create parameters fail BEFORE requesting approval.
  await assert.rejects(
    tool.execute({ action: 'create', title: '   ', script: 'return true;', when: { kind: 'every', minutes: 10 } }, exec),
    /Give the task a name/,
  )
  await assert.rejects(
    tool.execute({ action: 'create', title: 'x'.repeat(121), script: 'return true;', when: { kind: 'every', minutes: 10 } }, exec),
    /Keep the name under 120 characters/,
  )
  await assert.rejects(
    tool.execute({ action: 'create', title: 'Bad timeout', script: 'return true;', when: { kind: 'every', minutes: 10 }, timeout_ms: Number.NaN }, exec),
    /finite JSON number|Invalid timeout/i,
  )
  assert.equal(approvalRequests.length, 0, 'invalid create arguments must fail before popping an approval card')

  const created = await tool.execute({
    action: 'create',
    title: 'Initial title',
    script: 'return true;',
    when: { kind: 'every', minutes: 60 },
    timeout_ms: 15000,
  }, exec)
  assert.equal(approvalRequests.length, 1)
  assert.match(approvalRequests[0].reason, /every 60 min/)
  assert.match(approvalRequests[0].reason, /Timeout: 15000ms/)
  assert.match(approvalRequests[0].displayReason.zh, /每 60 分钟/)
  assert.match(approvalRequests[0].displayReason.zh, /超时：15000ms/)

  // 1. Invalid edit args fail BEFORE approval.
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, title: '   ' }, exec),
    /Give the task a name/,
  )
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, title: 'x'.repeat(121) }, exec),
    /Keep the name under 120 characters/,
  )
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, timeout_ms: Number.POSITIVE_INFINITY }, exec),
    /finite JSON number|Invalid timeout/i,
  )
  assert.equal(approvalRequests.length, 1, 'invalid edit parameters must fail before requesting approval')

  // 2. Editing `title` alone requires approval (because `title` becomes the wake prompt when `prompt` is empty).
  decision = 'rejected'
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, title: 'Injected wake title' }, exec),
    /not approved/i,
  )
  assert.equal(approvalRequests.length, 2)
  assert.match(approvalRequests[1].reason, /Title: "Initial title" → "Injected wake title"/)
  assert.match(approvalRequests[1].displayReason.zh, /名称：「Initial title」→「Injected wake title」/)
  assert.equal(readTask(created.id).title, 'Initial title')

  decision = 'allowed-once'
  await tool.execute({ action: 'edit', id: created.id, title: 'Approved title' }, exec)
  assert.equal(approvalRequests.length, 3)
  assert.equal(readTask(created.id).title, 'Approved title')

  // 3. Editing `timeout_ms` alone requires approval.
  decision = 'rejected'
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, timeout_ms: 90000 }, exec),
    /not approved/i,
  )
  assert.equal(approvalRequests.length, 4)
  assert.match(approvalRequests[3].reason, /Timeout: 15000ms → 90000ms/)
  assert.match(approvalRequests[3].displayReason.zh, /超时：15000ms → 90000ms/)
  assert.equal(readTask(created.id).timeoutMs, 15000)

  decision = 'allowed-once'
  await tool.execute({ action: 'edit', id: created.id, timeout_ms: 90000 }, exec)
  assert.equal(approvalRequests.length, 5)
  assert.equal(readTask(created.id).timeoutMs, 90000)

  // 4. Completely no-op edits stay unblocked without requesting approval or resetting error counts.
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  const raw = JSON.parse(readFileSync(storePath, 'utf8'))
  raw.tasks[0].consecutiveErrors = 2
  writeFileSync(storePath, JSON.stringify(raw, null, 2))
  decision = 'rejected'
  const noop = await tool.execute({
    action: 'edit',
    id: created.id,
    title: 'Approved title',
    script: 'return true;',
    prompt: '',
    when: { kind: 'every', minutes: 60 },
    timeout_ms: 90000,
  }, exec)
  assert.equal(noop.id, created.id)
  assert.equal(approvalRequests.length, 5, 'no-op edit must not require approval')
  assert.equal(readTask(created.id).consecutiveErrors, 2, 'no-op edit must not reset consecutiveErrors')
})

test('schedule_script approval copy keeps timing, resume action, and changed prompt visible after host 500-char truncation', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let ctxRef = null
  const { ctx, rt } = setupHost(t, {
    ptcRuntime,
    // Route approval.request into the real approvals.js listener so host 500-char truncation runs.
    approvalDecision: (req) => {
      const chain = [...(ctxRef.listeners.get('approval/request') ?? [])]
      let i = 0
      const next = () => (i < chain.length ? chain[i++](req, next) : new Promise(() => {}))
      return next()
    },
  })
  ctxRef = ctx
  await rt.load()
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const exec = { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }

  const captureHostCard = async (run) => {
    let card = null
    const off = rt.onApproval((kind, entry) => {
      if (kind !== 'open' || card !== null) return
      card = entry
      queueMicrotask(() => rt.answerApproval(entry.id, 'allow'))
    })
    try {
      const result = await run()
      return { result, card }
    } finally {
      off()
    }
  }

  const longScript = `// ${'x'.repeat(650)}\nreturn true;`
  const { result: created } = await captureHostCard(() => tool.execute({
    action: 'create',
    title: 'Operations health and escalation check',
    script: longScript,
    when: { kind: 'every', minutes: 60 },
  }, exec))

  // 1. Prompt-only edit on a 650+ char script: proposed wake prompt must remain visible inside 500 chars!
  const { card: promptCard } = await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    prompt: 'Escalate failures to on-call.',
  }, exec))
  assert.ok(promptCard)
  assert.ok(promptCard.reason.length <= 500)
  assert.ok(promptCard.displayReason.en.length <= 500)
  assert.ok(promptCard.displayReason.zh.length <= 500)
  assert.match(promptCard.reason, /Escalate failures to on-call\./, 'prompt edit must not be clipped by 500-char host limit')
  assert.match(promptCard.displayReason.zh, /唤醒提示词：Escalate failures to on-call\./)

  // 2. Timing edit shows normalized before → after schedule timing inside 500 chars.
  const { card: timingCard } = await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    when: { kind: 'every', minutes: 1 },
  }, exec))
  assert.match(timingCard.reason, /every 1 min/)
  assert.match(timingCard.reason, /Schedule: every 60 min → every 1 min/)
  assert.match(timingCard.displayReason.zh, /计划：每 60 分钟 → 每 1 分钟/)

  // 3. Pause without approval, then resume: card explicitly states Resume + timing in both EN and ZH.
  await tool.execute({ action: 'edit', id: created.id, active: false }, exec)
  const { card: resumeCard } = await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    active: true,
  }, exec))
  assert.match(resumeCard.reason, /^Resume scheduled check script /)
  assert.match(resumeCard.reason, /every 1 min/)
  assert.match(resumeCard.reason, /Status: paused → active \(resume\)/)
  assert.match(resumeCard.displayReason.zh, /^恢复运行定时检查脚本/)
  assert.match(resumeCard.displayReason.zh, /每 1 分钟/)
  assert.match(resumeCard.displayReason.zh, /状态：已暂停 → 恢复运行/)

  // 4. Simultaneous edit of title + weekly schedule + timeout + long prompt + script + resume:
  //    both EN and ZH must stay within 500 chars AND still explicitly show script update + snippet.
  await tool.execute({ action: 'edit', id: created.id, active: false }, exec)
  const { card: allChangedCard } = await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    title: 'Critical production latency and billing monitor v2 with extra long title',
    when: { kind: 'weekly', time: '09:30', timeZone: 'Asia/Shanghai', weekdays: [1, 2, 3, 4, 5] },
    timeout_ms: 45_000,
    prompt: 'Immediately wake SRE on-call and inspect every degraded cluster region with full diagnostics ' + 'A'.repeat(180),
    script: 'const SENTINEL_SCRIPT_MARKER = 42;\nreturn SENTINEL_SCRIPT_MARKER > 0;\n' + '// '.repeat(120),
    active: true,
  }, exec))
  assert.ok(allChangedCard)
  assert.ok(allChangedCard.reason.length <= 500, `en length ${allChangedCard.reason.length} exceeded 500`)
  assert.ok(allChangedCard.displayReason.en.length <= 500)
  assert.ok(allChangedCard.displayReason.zh.length <= 500, `zh length ${allChangedCard.displayReason.zh.length} exceeded 500`)
  assert.match(allChangedCard.displayReason.en, /Status: paused → active \(resume\)/)
  assert.match(allChangedCard.displayReason.en, /Title:/)
  assert.match(allChangedCard.displayReason.en, /Schedule:/)
  assert.match(allChangedCard.displayReason.en, /Timeout: 30000ms → 45000ms/)
  assert.match(allChangedCard.displayReason.en, /Prompt: Immediately wake SRE/)
  assert.match(allChangedCard.displayReason.en, /Script updated:\n.*SENTINEL_SCRIPT_MARKER/s)
  assert.match(allChangedCard.displayReason.zh, /状态：已暂停 → 恢复运行/)
  assert.match(allChangedCard.displayReason.zh, /名称：/)
  assert.match(allChangedCard.displayReason.zh, /计划：/)
  assert.match(allChangedCard.displayReason.zh, /超时：30000ms → 45000ms/)
  assert.match(allChangedCard.displayReason.zh, /唤醒提示词：Immediately wake SRE/)
  assert.match(allChangedCard.displayReason.zh, /脚本已修改：\n.*SENTINEL_SCRIPT_MARKER/s)

  // 5. Weekly 7-day timezone-only edit (America/Los_Angeles -> America/New_York):
  //    both EN and ZH must clearly preserve the full time AND both before/after timezones.
  await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    when: { kind: 'weekly', time: '09:30', timeZone: 'America/Los_Angeles', weekdays: [1, 2, 3, 4, 5, 6, 7] },
  }, exec))
  const { card: tzCard } = await captureHostCard(() => tool.execute({
    action: 'edit',
    id: created.id,
    when: { kind: 'weekly', time: '09:30', timeZone: 'America/New_York', weekdays: [1, 2, 3, 4, 5, 6, 7] },
  }, exec))
  assert.ok(tzCard)
  assert.ok(tzCard.displayReason.en.length <= 500)
  assert.ok(tzCard.displayReason.zh.length <= 500)
  assert.match(tzCard.displayReason.en, /Schedule: weekly Mon-Sun 09:30:00 America\/Los_Angeles → weekly Mon-Sun 09:30:00 America\/New_York/)
  assert.match(tzCard.displayReason.zh, /计划：每周周一至周日 09:30:00 America\/Los_Angeles → 每周周一至周日 09:30:00 America\/New_York/)
})

test('schedule_script edit rejects expired one-shot task on active=true BEFORE opening approval card', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { home, rt, approvalRequests } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => 'allowed-once',
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const exec = { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }

  const futureAt = new Date(Date.now() + 60 * 60_000).toISOString()
  const created = await tool.execute({
    action: 'create',
    title: 'One-shot check',
    script: 'return true;',
    when: { kind: 'at', at: futureAt },
  }, exec)
  assert.equal(approvalRequests.length, 1)

  // Pause and backdate `when.at` into the past to simulate an expired paused one-shot task.
  await tool.execute({ action: 'edit', id: created.id, active: false }, exec)
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  const store = JSON.parse(readFileSync(storePath, 'utf8'))
  const pastAt = new Date(Date.now() - 60_000).toISOString()
  store.tasks[0].when = { kind: 'at', at: pastAt }
  store.tasks[0].scheduledAt = pastAt
  writeFileSync(storePath, JSON.stringify(store, null, 2))

  // Resuming without a new future `when` must fail BEFORE opening an approval card.
  await assert.rejects(
    tool.execute({ action: 'edit', id: created.id, active: true }, exec),
    /Pick a time in the future/,
  )
  assert.equal(approvalRequests.length, 1, 'expired one-shot resume must not pop an invalid approval card')

  // Supplying a new future `when` alongside `active: true` validates, asks approval, and activates.
  const nextFutureAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString()
  const reactivated = await tool.execute({
    action: 'edit',
    id: created.id,
    active: true,
    when: { kind: 'at', at: nextFutureAt },
  }, exec)
  assert.equal(approvalRequests.length, 2)
  assert.equal(reactivated.status, 'active')
})

test('schedule_script edit rejects stale approval (TOCTOU) when task config changes while approval is pending', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let resolvePendingApproval = null
  let autoApprove = true
  const { home, rt, approvalRequests } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => {
      if (autoApprove) return 'allowed-once'
      return new Promise((resolve) => { resolvePendingApproval = resolve })
    },
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const exec = { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }
  const readTask = id => JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8')).tasks.find(item => item.id === id)

  const created = await tool.execute({
    action: 'create',
    title: 'TOCTOU watch',
    script: 'return "original";',
    when: { kind: 'every', minutes: 10 },
  }, exec)
  await tool.execute({ action: 'edit', id: created.id, active: false }, exec)
  assert.equal(readTask(created.id).status, 'paused')

  // Start a resume edit that hangs waiting for user approval (showing "original").
  autoApprove = false
  const pendingResume = tool.execute({ action: 'edit', id: created.id, active: true }, exec)
  for (let i = 0; i < 10 && resolvePendingApproval === null; i += 1) await Promise.resolve()
  assert.ok(resolvePendingApproval, 'resume edit must be waiting on approval')
  assert.equal(approvalRequests.length, 2)

  // While approval is open, another edit rewrites the script to something the approver never saw.
  await rt.scriptSchedules.updateTask(created.id, { script: 'return "unseen-by-approver";' })
  assert.equal(readTask(created.id).status, 'paused')
  assert.equal(readTask(created.id).script, 'return "unseen-by-approver";')

  // Approving the stale card must fail with bot/stale and NEVER activate the modified script!
  resolvePendingApproval('allowed-once')
  await assert.rejects(
    pendingResume,
    err => err?.code === 'bot/stale' && /changed while approval was pending/i.test(err.message),
  )
  assert.equal(readTask(created.id).status, 'paused', 'stale approval must never activate modified script')
  assert.equal(readTask(created.id).script, 'return "unseen-by-approver";')
})

test('script-schedules mutateStore aborts Windows busy retry cleanly and removes temp files on write or retry failure', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { home, rt } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => 'allowed-once',
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  const agent = { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } }
  const listTmpFiles = () => readdirSync(home).filter(name => name.startsWith(`.${SCRIPT_SCHEDULES_FILE}.`) && name.endsWith('.tmp'))

  // Seed an existing schedule file.
  const seeded = await tool.execute({
    action: 'create',
    title: 'Baseline task',
    script: 'return null;',
    when: { kind: 'every', minutes: 10 },
  }, { agent })
  assert.deepEqual(listTmpFiles(), [])

  // 1. Simulate Windows EBUSY during renameSync (teamWriteLease sync path) and abort signal mid-retry.
  const syncAbort = new AbortController()
  const syncAttempts = busyRename(
    t,
    home,
    Infinity,
    Object.assign(new Error('EBUSY simulated sync'), { code: 'EBUSY' }),
    () => queueMicrotask(() => syncAbort.abort()),
  )
  const syncEdit = tool.execute({
    action: 'edit',
    id: seeded.id,
    prompt: 'Must not commit on Windows sync retry abort',
  }, { agent, signal: syncAbort.signal })
  await assert.rejects(
    syncEdit,
    err => err?.code === 'bot/refused' && /cancelled/i.test(err.message),
  )
  assert.equal(syncAttempts(), 1, 'aborted Windows sync retry must not re-attempt rename')
  assert.deepEqual(listTmpFiles(), [], 'aborted Windows sync retry must unlink temp file')
  const afterSyncAbort = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(afterSyncAbort.tasks[0].prompt, '')

  // 2. Simulate Windows EBUSY during async rename (no-lease path) and abort signal mid-retry.
  const origLease = rt.teamWriteLease
  rt.teamWriteLease = undefined
  const origRename = fsp.rename
  const origWriteFile = fsp.writeFile
  const retryAbort = new AbortController()
  let renameAttempts = 0
  fsp.rename = async () => {
    renameAttempts += 1
    queueMicrotask(() => retryAbort.abort())
    throw Object.assign(new Error('EBUSY simulated async'), { code: 'EBUSY' })
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(
      tool.execute({
        action: 'edit',
        id: seeded.id,
        prompt: 'Must not commit on Windows async retry abort',
      }, { agent, signal: retryAbort.signal }),
      err => err?.code === 'bot/refused' && /cancelled/i.test(err.message),
    )
    assert.equal(renameAttempts, 1, 'aborted Windows async retry must not re-attempt rename')
    assert.deepEqual(listTmpFiles(), [], 'aborted Windows async retry must unlink temp file')
    const afterBusyAbort = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(afterBusyAbort.tasks[0].prompt, '')
  } finally {
    rt.teamWriteLease = origLease
    fsp.rename = origRename
    syncBuiltinESMExports()
  }

  // 3. Simulate writeFile/flush failure after partial file creation -> temp file is cleaned up reliably.
  fsp.writeFile = async (targetPath) => {
    await origWriteFile(targetPath, 'partial', 'utf8')
    throw Object.assign(new Error('ENOSPC simulated flush error'), { code: 'ENOSPC' })
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(
      tool.execute({
        action: 'edit',
        id: seeded.id,
        prompt: 'Must not leave temp file on write failure',
      }, { agent }),
      err => err?.code === 'ENOSPC',
    )
    assert.deepEqual(listTmpFiles(), [], 'write/flush failure must unlink partial temp file')
  } finally {
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
})

test('a no-op store mutation does not rewrite script-schedules.json', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const before = readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8')
  const origRename = fsp.rename
  let renames = 0
  fsp.rename = async (...args) => { renames += 1; return origRename(...args) }
  syncBuiltinESMExports()
  try {
    await assert.rejects(rt.scriptSchedules.deleteTask('sc_missing'), /No such task/)
  } finally {
    fsp.rename = origRename
    syncBuiltinESMExports()
  }
  assert.equal(renames, 0, 'a no-op mutation must not replace the store file')
  assert.equal(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'), before)
})

test('deleting a Bot drops its check scripts synchronously and skips the store when it has none', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }

  // 1. A Bot with no check scripts deletes without ever creating the store file.
  const bare = setupHost(t, { ptcRuntime, team })
  await bare.call('state', {})
  await bare.rt.deleteBot('w1')
  assert.equal(existsSync(join(bare.home, SCRIPT_SCHEDULES_FILE)), false, 'no store write for a Bot with no check scripts')
  assert.equal(bare.rt.botOf('w1'), undefined)

  // 2. A Bot with one check script: the hook is awaited by roster.deleteBot, so by the
  //    time it returns the persisted store no longer lists the deleted Bot's task.
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const before = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(before.tasks.filter(task => task.target?.botId === 'w1').length, 1)

  await rt.deleteBot('w1')
  assert.equal(rt.botOf('w1'), undefined)
  const after = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(after.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the deleted Bot\'s task left the store')
  assert.ok(after.tasks.length < before.tasks.length)
})

test('scheduled check script retries danger-full-access only when read-only hits sandbox-unavailable on a danger-full-access host, and stays fail-closed on workspace-write', async (t) => {
  const seenModes = []
  const fakeRuntime = {
    programFormat: 'scoped-repl',
    async run(spec) {
      seenModes.push(spec.sandboxPolicy?.mode)
      if (spec.sandboxPolicy?.mode === 'read-only') {
        return { failure: { kind: 'sandbox-unavailable', message: 'sandbox mode "read-only" is requested but no sandbox backend is usable' } }
      }
      return { value: 'triggered-fallback', output: [] }
    },
  }

  // 1. danger-full-access basePolicy: tries read-only first, then falls back once to danger-full-access.
  const fullEnv = setupHost(t, { ptcRuntime: fakeRuntime })
  const origGetFull = fullEnv.ctx.get
  fullEnv.ctx.get = name => (name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: fullEnv.home }) } : origGetFull(name))
  await fullEnv.rt.load()
  const fullTool = fullEnv.rt.teamTools.find(d => d.name === 'schedule_script')
  const fullAgent = fullEnv.agentsMap.get('m1')
  const fullTask = await fullTool.execute({
    action: 'create',
    title: 'Full fallback check',
    script: 'return "ok";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: fullAgent })
  const fullRun = await fullTool.execute({ action: 'run', id: fullTask.id, dry_run: true }, { agent: fullAgent })
  assert.equal(fullRun.outcome, 'triggered')
  assert.equal(fullRun.prompt, 'triggered-fallback')
  assert.deepEqual(seenModes, ['read-only', 'danger-full-access'])

  // 2. workspace-write basePolicy: tries read-only and stays strictly fail-closed (never retries danger-full-access).
  seenModes.length = 0
  const wsEnv = setupHost(t, { ptcRuntime: fakeRuntime })
  const origGetWs = wsEnv.ctx.get
  wsEnv.ctx.get = name => (name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: wsEnv.home }) } : origGetWs(name))
  await wsEnv.rt.load()
  const wsTool = wsEnv.rt.teamTools.find(d => d.name === 'schedule_script')
  const wsAgent = wsEnv.agentsMap.get('m1')
  const wsTask = await wsTool.execute({
    action: 'create',
    title: 'Workspace-write fail closed',
    script: 'return "ok";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: wsAgent })
  const wsRun = await wsTool.execute({ action: 'run', id: wsTask.id, dry_run: true }, { agent: wsAgent })
  assert.equal(wsRun.outcome, 'error')
  assert.match(wsRun.error, /no sandbox backend is usable/i)
  assert.deepEqual(seenModes, ['read-only'])
})

test('a failed delete leaves the check scripts in the schedules store', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  rt.save = options => (options?.required === true
    ? Promise.reject(Object.assign(new Error('ds-bot lost the state lock to another dsh'), { code: 'ELOCKLOST' }))
    : origSave(options))
  try {
    await assert.rejects(rt.deleteBot('w1'), { code: 'ELOCKLOST' })
  } finally {
    rt.save = origSave
  }
  // A lost lock hands the team to the other dsh, so this host drops the Bot from
  // memory even though nothing was persisted; the schedules file must still keep the
  // deleted Bot's tasks because the cleanup hook runs only after a good save.
  assert.equal(rt.botOf('w1'), undefined)
  const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 1, 'the failed delete must not remove the schedules')
})

test('a transient save failure runs the deleted Bot\'s schedule cleanup after the next save persists it', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  let failOnce = true
  rt.save = options => {
    if (options?.required === true && failOnce) {
      failOnce = false
      return Promise.reject(Object.assign(new Error('EIO: disk write error'), { code: 'EIO' }))
    }
    return origSave(options)
  }
  const hooked = Promise.withResolvers()
  const offHook = rt.onBotDelete(() => { hooked.resolve() }, { after: true })
  try {
    await assert.rejects(rt.deleteBot('w1'), /EIO: disk write error/)
    assert.equal(rt.botOf('w1'), undefined)
    let store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 1, 'no cleanup before the deletion is persisted')

    await rt.save()
    await hooked.promise
    store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the persisted deletion must run the schedule cleanup hook')
  } finally {
    offHook()
    rt.save = origSave
  }
})

test('a concurrent save during post-delete archive runs the after-delete hooks once the deletion is persisted', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call, ctx } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  let failOnce = true
  rt.save = options => {
    if (options?.required === true && failOnce) {
      failOnce = false
      return Promise.reject(Object.assign(new Error('EIO: disk write error'), { code: 'EIO' }))
    }
    return origSave(options)
  }
  const origArchive = ctx.workspaceRegistry.archiveSession
  let concurrentSave
  ctx.workspaceRegistry.archiveSession = async (sid, opts) => {
    if (concurrentSave === undefined && (sid === 'w1' || sid === 'g1-w1')) {
      concurrentSave = rt.save()
      await concurrentSave
    }
    return origArchive(sid, opts)
  }
  const hooked = Promise.withResolvers()
  const offHook = rt.onBotDelete(() => { hooked.resolve() }, { after: true })
  try {
    await assert.rejects(rt.deleteBot('w1'), /EIO: disk write error/)
    await concurrentSave
    const hookRan = await Promise.race([
      hooked.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 1000)),
    ])
    assert.equal(hookRan, true, 'the after-delete hook must run once the concurrent save persists the deletion')
    const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the concurrent save persisted the deletion, so its cleanup hook must run')
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1, undefined, 'the concurrent save persisted the deletion')
  } finally {
    offHook()
    ctx.workspaceRegistry.archiveSession = origArchive
    rt.save = origSave
  }
})

test('a lease lost after the delete commits skips schedule cleanup instead of failing the delete', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  const origLease = rt.teamWriteLease
  rt.save = async options => {
    const result = await origSave.call(rt, options)
    rt.teamWriteLease = () => undefined
    return result
  }
  try {
    await rt.deleteBot('w1')
  } finally {
    rt.teamWriteLease = origLease
    rt.save = origSave
  }
  assert.equal(rt.botOf('w1'), undefined, 'the delete itself commits and reports success')
  const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 1, 'unfenced cleanup is skipped; the due driver pauses the orphan')
})

test('a lease lost while the post-delete cleanup is queued never writes the schedules store unfenced', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origLease = rt.teamWriteLease
  const origAssert = rt.assertTeamWriteLease
  const origSave = rt.save
  let leaseLost = false
  let armLeaseLoss = false
  // The delete's own commit completes while the lease is valid; the hook's entry
  // fence also passes, and the lease is lost right after it, while the cleanup write
  // waits in the serial write chain behind a slower disk write.
  rt.save = async options => {
    const result = await origSave.call(rt, options)
    if (options?.required === true) armLeaseLoss = true
    return result
  }
  rt.teamWriteLease = (...args) => (leaseLost ? undefined : origLease(...args))
  rt.assertTeamWriteLease = (lease, context) => {
    if (leaseLost && context === 'script-schedules') {
      throw Object.assign(new Error(`ds-bot lost the state lock to another dsh (${context})`), { code: 'ELOCKLOST' })
    }
    if (armLeaseLoss && context === 'script-schedules') {
      armLeaseLoss = false
      leaseLost = true
    }
    return origAssert(lease, context)
  }
  try {
    await rt.deleteBot('w1')
  } finally {
    rt.save = origSave
    rt.teamWriteLease = origLease
    rt.assertTeamWriteLease = origAssert
  }
  assert.equal(rt.botOf('w1'), undefined, 'the delete itself commits and reports success')
  const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 1, 'the queued cleanup must refuse once the lease is gone; the due driver pauses the orphan')
})

test('a concurrent save that persists the deletion before saveForDelete still runs the after-delete hooks when the delete save then fails', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  let failOnce = true
  rt.save = options => {
    if (options?.required === true && failOnce) {
      failOnce = false
      return Promise.reject(Object.assign(new Error('EIO: disk write error'), { code: 'EIO' }))
    }
    return origSave(options)
  }
  // A concurrent ordinary save lands between the in-memory delete and saveForDelete,
  // the window where a late registration used to miss the flush its emit drives.
  const origForgetReports = rt.forgetBotRoomReports
  let concurrentSave
  rt.forgetBotRoomReports = async (id, touched) => {
    concurrentSave = origSave.call(rt)
    await concurrentSave
    return origForgetReports?.(id, touched)
  }
  const hooked = Promise.withResolvers()
  const offHook = rt.onBotDelete(() => { hooked.resolve() }, { after: true })
  try {
    await assert.rejects(rt.deleteBot('w1'), /EIO: disk write error/)
    await concurrentSave
    const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    assert.equal(onDisk.bots.w1, undefined, 'the concurrent save persisted the deletion')
    const hookRan = await Promise.race([
      hooked.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    assert.equal(hookRan, true, 'the after-delete hooks must run off the concurrent save alone, with no further save')
    const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the schedule cleanup must not be lost to the registration window')
  } finally {
    offHook()
    rt.forgetBotRoomReports = origForgetReports
    rt.save = origSave
  }
})

test('an id registered while the after-delete flush runs is drained by the same flush once its own save lands', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = {
    ...TEAM,
    rooms: {},
    bots: {
      ...TEAM.bots,
      w2: { id: 'w2', sessionId: 'w2', name: 'Editor', role: 'Editor', instructions: '', createdAt: 3 },
    },
  }
  const { home, rt, call, sentMessages, agentsMap } = setupHost(t, { ptcRuntime, team })
  agentsMap.set('w2', makeFakeAgent('w2', sentMessages))
  for (const target of ['w1', 'w2']) {
    const created = await call('schedule-create', {
      mode: 'script',
      target,
      title: `Watch the ${target} depot`,
      script: 'return { wake: false, summary: "green" };',
      when: { kind: 'every', minutes: 5 },
    })
    assert.equal(created.ok, true)
  }

  const origSave = rt.save
  let failFirstDelete = true
  rt.save = options => {
    if (options?.required === true && failFirstDelete) {
      failFirstDelete = false
      return Promise.reject(Object.assign(new Error('EIO: disk write error'), { code: 'EIO' }))
    }
    return origSave(options)
  }
  const gate1 = Promise.withResolvers()
  const reached1 = Promise.withResolvers()
  const done2 = Promise.withResolvers()
  const offGate = rt.onBotDelete(async (id) => {
    if (id === 'w1') {
      reached1.resolve()
      await gate1.promise
    }
    if (id === 'w2') done2.resolve()
  }, { after: true })
  try {
    await assert.rejects(rt.deleteBot('w1'), /EIO: disk write error/)
    await rt.save()
    await reached1.promise
    const deleting2 = rt.deleteBot('w2')
    while (rt.botOf('w2') !== undefined) await new Promise(resolve => setTimeout(resolve, 5))
    gate1.resolve()
    await deleting2
    const secondDrained = await Promise.race([
      done2.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    assert.equal(secondDrained, true, 'the running flush must drain the id registered while it was working')
    const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w2').length, 0, 'the second Bot\'s cleanup must not wait for a save that never comes')
  } finally {
    offGate()
    rt.save = origSave
  }
})

test('an in-flight save that serialized a Bot before its delete cannot run the after-delete hooks early', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)

  const origSave = rt.save
  rt.save = options => (options?.required === true
    ? Promise.reject(Object.assign(new Error('ds-bot lost the state lock to another dsh'), { code: 'ELOCKLOST' }))
    : origSave.call(rt, options))
  const origWriteFile = fsp.writeFile
  let stalledOnce = false
  const stallReached = Promise.withResolvers()
  const stallGate = Promise.withResolvers()
  fsp.writeFile = async (path, ...rest) => {
    if (!stalledOnce && String(path).includes('state.json.')) {
      stalledOnce = true
      stallReached.resolve()
      await stallGate.promise
    }
    return origWriteFile(path, ...rest)
  }
  syncBuiltinESMExports()
  const deleteWindow = Promise.withResolvers()
  let oldSave
  const origForgetReports = rt.forgetBotRoomReports
  rt.forgetBotRoomReports = async (id, touched) => {
    deleteWindow.resolve()
    await oldSave
    // Give a flush triggered by that older save time to run before the delete continues.
    await new Promise(resolve => setTimeout(resolve, 50))
    return origForgetReports?.(id, touched)
  }
  let hookRuns = 0
  const hooked = Promise.withResolvers()
  const offHook = rt.onBotDelete(() => {
    hookRuns += 1
    hooked.resolve()
  }, { after: true })
  try {
    oldSave = origSave.call(rt)
    await stallReached.promise
    const deleting = rt.deleteBot('w1').then(() => null, error => error)
    await deleteWindow.promise
    assert.equal(rt.botOf('w1'), undefined, 'the deletion is staged in memory')
    stallGate.resolve()
    const deleteError = await deleting
    assert.equal(deleteError?.code, 'ELOCKLOST')
    assert.equal(hookRuns, 0, 'the older save does not carry the deletion and must not run the hooks')
    const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 1, 'the failed delete must keep the schedules until a save persists the deletion')

    rt.save = origSave
    await rt.save()
    const hookRan = await Promise.race([
      hooked.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    assert.equal(hookRan, true, 'the save that actually persists the deletion runs the hooks')
    const after = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(after.tasks.filter(task => task.target?.botId === 'w1').length, 0)
  } finally {
    offHook()
    rt.save = origSave
    rt.forgetBotRoomReports = origForgetReports
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
})

test('a transient schedules cleanup failure is retried by the next save instead of being dropped', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  const validStore = readFileSync(storePath, 'utf8')
  // Runs after the schedules cleanup hook for the same id and fails with the first
  // attempt, so the second run proves the parked id was retried and the retry's store
  // write has landed (a hook that succeeded is not run again on retry).
  const retried = Promise.withResolvers()
  let cleanupRuns = 0
  const offHook = rt.onBotDelete((id) => {
    if (id !== 'w1') return
    cleanupRuns += 1
    if (cleanupRuns < 2) throw new Error('observer waiting for the cleanup retry')
    retried.resolve()
  }, { after: true })

  // An unreadable store makes the cleanup's mutateStore fail transiently; the error
  // must reach the after-delete flush so the next save retries the cleanup.
  try {
    writeFileSync(storePath, 'not json')
    await rt.deleteBot('w1')
    assert.equal(rt.botOf('w1'), undefined, 'the delete itself commits and reports success')
    writeFileSync(storePath, validStore)

    await rt.save()
    const retriedRan = await Promise.race([
      retried.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000)),
    ])
    assert.equal(retriedRan, true, 'the failed cleanup must be retried by the next save\'s flush')
    const store = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the retry after the next save must remove the deleted Bot\'s tasks')
  } finally {
    offHook()
  }
})

test('a failed after-delete hook is retried on a short backoff without waiting for another save', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  const validStore = readFileSync(storePath, 'utf8')
  const retried = Promise.withResolvers()
  let cleanupRuns = 0
  const offHook = rt.onBotDelete((id) => {
    if (id !== 'w1') return
    cleanupRuns += 1
    if (cleanupRuns < 2) throw new Error('observer waiting for the cleanup retry')
    retried.resolve()
  }, { after: true })
  try {
    writeFileSync(storePath, 'not json')
    await rt.deleteBot('w1')
    assert.equal(rt.botOf('w1'), undefined, 'the delete itself commits and reports success')
    assert.equal(cleanupRuns, 1, 'the first cleanup failed and is parked for a retry')
    writeFileSync(storePath, validStore)

    const retriedRan = await Promise.race([
      retried.promise.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 3000)),
    ])
    assert.equal(retriedRan, true, 'the parked cleanup must be retried without another save')
    const store = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the backoff retry must remove the deleted Bot\'s tasks')
  } finally {
    offHook()
  }
})

test('after-delete hook retries are bounded and the exhausted state is warned once', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  setAfterDeleteRetryDelaysForTest([20, 20])
  let cleanupRuns = 0
  const offHook = rt.onBotDelete((id) => {
    if (id === 'w1') {
      cleanupRuns += 1
      throw new Error('probe cleanup failed')
    }
  }, { after: true })
  const warnings = []
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
    origWarn?.(...args)
  }
  try {
    writeFileSync(storePath, 'not json')
    await rt.deleteBot('w1')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(cleanupRuns, 3, 'one initial run plus two bounded retries')
    assert.equal(warnings.filter(line => line.includes('after-delete hooks')).length, 1, 'exhaustion is warned once')
  } finally {
    offHook()
    rt.warn = origWarn
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('a pending after-delete retry timer is cleared on host disposal', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call, ctx } = setupHost(t, { ptcRuntime, team })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'w1',
    title: 'Watch the depot',
    script: 'return { wake: false, summary: "green" };',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const storePath = join(home, SCRIPT_SCHEDULES_FILE)
  const validStore = readFileSync(storePath, 'utf8')
  setAfterDeleteRetryDelaysForTest([30])
  let cleanupRuns = 0
  const offHook = rt.onBotDelete((id) => {
    if (id === 'w1') cleanupRuns += 1
  }, { after: true })
  try {
    writeFileSync(storePath, 'not json')
    await rt.deleteBot('w1')
    assert.equal(cleanupRuns, 1)
    await ctx.dispose()
    writeFileSync(storePath, validStore)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(cleanupRuns, 1, 'the queued retry must not run after disposal')
  } finally {
    offHook()
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('a second delete keeps its own after-delete retry budget after an earlier one is exhausted', async (t) => {
  const team = {
    ...TEAM,
    rooms: {},
    bots: {
      ...TEAM.bots,
      w2: { id: 'w2', sessionId: 'w2', name: 'Editor', role: 'Editor', instructions: '', createdAt: 3 },
    },
  }
  const { rt } = setupHost(t, { team })
  setAfterDeleteRetryDelaysForTest([15, 15])
  let firstRuns = 0
  let secondRuns = 0
  const offHook = rt.onBotDelete((id) => {
    if (id === 'w1') {
      firstRuns += 1
      throw new Error('w1 cleanup failed')
    }
    if (id === 'w2') {
      secondRuns += 1
      if (secondRuns < 3) throw new Error('w2 cleanup failed')
    }
  }, { after: true })
  try {
    await rt.deleteBot('w1')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(firstRuns, 3, 'the first Bot exhausts one initial run plus two bounded retries')

    await rt.deleteBot('w2')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(secondRuns, 3, 'the second Bot gets its own full retry budget instead of inheriting the exhausted one')
  } finally {
    offHook()
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('overlapping after-delete retry timers both drain and keep each Bot\'s full retry budget', async (t) => {
  const team = {
    ...TEAM,
    rooms: {},
    bots: {
      ...TEAM.bots,
      w2: { id: 'w2', sessionId: 'w2', name: 'Editor', role: 'Editor', instructions: '', createdAt: 3 },
    },
  }
  const { rt } = setupHost(t, { team })
  // Mock timers let both retry timers fire in one tick, so the overlap does not
  // depend on how long the second delete's save and archive take on a slow host.
  const realSetTimeout = globalThis.setTimeout
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const delay = 50
  setAfterDeleteRetryDelaysForTest([delay, delay])
  const runs = { w1: 0, w2: 0 }
  const cleaned = new Set()
  const w1RetryStarted = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const done = Promise.withResolvers()
  const within = (promise, ms) => Promise.race([
    promise.then(() => true),
    new Promise(resolve => realSetTimeout(() => resolve(false), ms)),
  ])
  const offHook = rt.onBotDelete(async (id) => {
    runs[id] += 1
    // The second delete's own full flush re-runs the first parked Bot; the first
    // timer tick's scoped retry is w1's third run. Hold that flush open while w2's
    // timer fires in the same tick.
    if (id === 'w1' && runs.w1 === 3) {
      w1RetryStarted.resolve()
      await gate.promise
    }
    if (id === 'w1' ? runs.w1 < 4 : runs.w2 < 3) throw new Error(`${id} cleanup failed`)
    cleaned.add(id)
    if (cleaned.size === 2) done.resolve()
  }, { after: true })
  try {
    await rt.deleteBot('w1')
    await rt.deleteBot('w2')
    assert.equal(runs.w1, 2, 'w1 ran once on its delete and once on w2\'s save flush')
    assert.equal(runs.w2, 1, 'w2 ran once on its delete')
    t.mock.timers.tick(delay)
    const retryStarted = await within(w1RetryStarted.promise, 2000)
    assert.equal(retryStarted, true, 'w1\'s retry timer must start its own scoped flush')
    assert.equal(runs.w2, 1, 'w2\'s overlapping timer joins the busy flush instead of running concurrently')
    gate.resolve()
    // Let the flush finish its pass and arm the next retry timers.
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(delay)
    const bothCleaned = await within(done.promise, 2000)
    assert.equal(bothCleaned, true, 'both Bots must be cleaned after their retry timers overlap')
    assert.equal(runs.w2, 3, 'w2 keeps its retry budget instead of losing the retry to w1\'s flush')
    assert.equal(runs.w1, 4, 'w1 gets both bounded retries after the overlapping timer')
    assert.deepEqual([...cleaned].sort(), ['w1', 'w2'])
  } finally {
    gate.resolve()
    offHook()
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('deleteBot waits for its after-delete hook when it joins a flush scoped to another Bot', async (t) => {
  const team = {
    ...TEAM,
    rooms: {},
    bots: {
      ...TEAM.bots,
      w2: { id: 'w2', sessionId: 'w2', name: 'Editor', role: 'Editor', instructions: '', createdAt: 3 },
    },
  }
  const { rt } = setupHost(t, { team })
  setAfterDeleteRetryDelaysForTest([40, 40])
  const runs = { w1: 0, w2: 0 }
  const w1RetryStarted = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const w2Saved = Promise.withResolvers()
  const origSave = rt.save
  let w2DeleteSaves = 0
  rt.save = async options => {
    const result = await origSave(options)
    if (options?.required === true && rt.botOf('w2') === undefined && w2DeleteSaves === 0) {
      w2DeleteSaves += 1
      w2Saved.resolve()
    }
    return result
  }
  const offHook = rt.onBotDelete(async (id) => {
    runs[id] += 1
    if (id === 'w1') {
      if (runs.w1 === 2) {
        w1RetryStarted.resolve()
        await gate.promise
      }
      if (runs.w1 < 3) throw new Error('w1 cleanup failed')
      return
    }
    if (id === 'w2' && runs.w2 === 1) return
    throw new Error(`${id} cleanup failed`)
  }, { after: true })
  try {
    await rt.deleteBot('w1')
    await w1RetryStarted.promise
    const deleting2 = rt.deleteBot('w2')
    await w2Saved.promise
    // Drain the microtasks after w2's save so deleteBot('w2') reaches its awaited
    // flush while w1's retry is still blocked.
    await new Promise(resolve => setImmediate(resolve))
    gate.resolve()
    await deleting2
    assert.equal(runs.w2, 1, 'deleteBot must not return before the joined flush ran w2\'s hook')
  } finally {
    gate.resolve()
    offHook()
    rt.save = origSave
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('an after-delete retry runs only the hooks that have not succeeded yet', async (t) => {
  const { rt } = setupHost(t, { team: { ...TEAM, rooms: {} } })
  setAfterDeleteRetryDelaysForTest([10, 10])
  let firstRuns = 0
  let secondRuns = 0
  const offFirst = rt.onBotDelete(() => { firstRuns += 1 }, { after: true })
  const offSecond = rt.onBotDelete(() => {
    secondRuns += 1
    if (secondRuns < 2) throw new Error('second cleanup hook failed once')
  }, { after: true })
  try {
    await rt.deleteBot('w1')
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(firstRuns, 1, 'a hook that already succeeded must not run again on retry')
    assert.equal(secondRuns, 2, 'the failed hook is retried once and succeeds')
  } finally {
    offFirst()
    offSecond()
    setAfterDeleteRetryDelaysForTest(undefined)
  }
})

test('the deleted Bot\'s schedule cleanup runs inside the write chain behind a queued createTask', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const team = { ...TEAM, rooms: {} }
  const { home, rt, call } = setupHost(t, { ptcRuntime, team })

  const origWriteFile = fsp.writeFile
  let stalledOnce = false
  let releaseStall
  const stallGate = new Promise(resolve => { releaseStall = resolve })
  const stallReached = Promise.withResolvers()
  const hookReached = Promise.withResolvers()
  const offHook = rt.onBotDelete(() => { hookReached.resolve() }, { after: true })
  fsp.writeFile = async (path, ...rest) => {
    if (!stalledOnce && String(path).includes(`.${SCRIPT_SCHEDULES_FILE}.`)) {
      stalledOnce = true
      stallReached.resolve()
      await stallGate
    }
    return origWriteFile(path, ...rest)
  }
  syncBuiltinESMExports()
  try {
    const createdPromise = call('schedule-create', {
      mode: 'script',
      target: 'w1',
      title: 'Watch the depot',
      script: 'return { wake: false, summary: "green" };',
      when: { kind: 'every', minutes: 5 },
    })
    await stallReached.promise
    const deleting = rt.deleteBot('w1')
    // A fast precheck outside the write chain would run ahead of the queued
    // createTask and skip the cleanup; wait it out before unstalling the create.
    await Promise.race([
      hookReached.promise,
      new Promise(resolve => setTimeout(resolve, 500)),
    ])
    releaseStall()
    const created = await createdPromise
    assert.equal(created.ok, true)
    await deleting
    const store = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
    assert.equal(store.tasks.filter(task => task.target?.botId === 'w1').length, 0, 'the cleanup must remove the task the queued createTask wrote for the deleted Bot')
  } finally {
    offHook()
    fsp.writeFile = origWriteFile
    syncBuiltinESMExports()
  }
})
