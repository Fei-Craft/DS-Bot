import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { computeNextOccurrence, interpretCheckResult, normalizeWhen, SCRIPT_SCHEDULES_FILE } from '../src/host/script-schedules.js'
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

test('Router-mode Bot can create and run a scheduled check script without exposing worker_* tools inside the sandbox', async (t) => {
  let seenToolNames = []
  const fakeRuntime = {
    programFormat: 'scoped-repl',
    async run(spec) {
      const toolsBinding = spec.bindings.find(b => b.global === 'tools')
      seenToolNames = Object.keys(toolsBinding?.functions ?? {}).sort()
      return { value: 'router-check-ok', output: [] }
    },
  }
  const routerTeam = structuredClone(TEAM)
  routerTeam.bots.m1.workMode = 'router'
  const readTool = {
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'file-content',
  }
  const workerStartTool = {
    name: 'worker_start',
    description: 'Start a Worker',
    parameters: { type: 'object', properties: {} },
    execute: async () => 'should-not-be-exposed',
  }
  const env = setupHost(t, { ptcRuntime: fakeRuntime, team: routerTeam, tools: [readTool, workerStartTool] })
  await env.rt.load()
  const tool = env.rt.teamTools.find(d => d.name === 'schedule_script')
  const agent = env.agentsMap.get('m1')
  assert.equal(env.rt.isRouterPrimarySession('m1'), true)
  assert.equal(env.rt.workerToolAllowed('m1', 'schedule_script'), true)
  assert.equal(env.rt.canScriptSchedule('m1'), true)

  const created = await tool.execute({
    action: 'create',
    title: 'Router check',
    script: 'return "router-check-ok";',
    when: { kind: 'every', minutes: 10 },
  }, { agent })
  const run = await tool.execute({ action: 'run', id: created.id, dry_run: true }, { agent })
  assert.equal(run.outcome, 'triggered')
  assert.equal(run.prompt, 'router-check-ok')
  assert.ok(seenToolNames.includes('read'), 'read tool stays available to Router check scripts')
  assert.ok(!seenToolNames.includes('worker_start'), 'worker_* tools must never be exposed inside read-only check scripts')
})

test('Router-mode schedule_script preserves web, MCP, and team read tools across setHosts and maskTaskGlobalTools while keeping disabled tools and live Router turns locked down', async (t) => {
  const routerTeam = structuredClone(TEAM)
  routerTeam.bots.m1.workMode = 'router'
  const called = []
  const makeTool = (name, value) => ({
    name,
    description: `Mock ${name}`,
    parameters: { type: 'object', properties: {} },
    execute: async (args) => {
      called.push({ name, args })
      return value
    },
  })
  const globalTools = [
    makeTool('read', 'local-file'),
    makeTool('web_fetch', { status: 200, body: 'web-ok' }),
    makeTool('mcp__github__list_issues', [{ id: 42 }]),
    makeTool('mcp__blocked__query', 'must-not-run'),
    makeTool('bash', 'shell-nope'),
  ]
  const teamMailSearch = makeTool('mail_search', [{ subject: 'CI alert' }])
  const teamMailRead = makeTool('mail_read', 'connector-off-secret')
  const teamMailSend = makeTool('mail_send', 'mutating-nope')

  let seenToolNames = []
  let scriptOutputs = null
  const fakeRuntime = {
    programFormat: 'scoped-repl',
    async run(spec) {
      const toolsBinding = spec.bindings.find(b => b.global === 'tools')
      seenToolNames = Object.keys(toolsBinding?.functions ?? {}).sort()
      const web = await toolsBinding.functions.web_fetch({ url: 'https://example.com' })
      const gh = await toolsBinding.functions.mcp__github__list_issues({ repo: 'ds-bot' })
      const mail = await toolsBinding.functions.mail_search({ query: 'CI' })
      scriptOutputs = { web, gh, mail }
      return { value: { wake: true, prompt: `fetched:${web.body}:${gh[0].id}:${mail[0].subject}` }, output: [] }
    },
  }

  // Case 1: Host without setHosts where maskTaskGlobalTools restricts non-routerTools on agent.ctx.tools.
  const deniedOnAgent = new Set()
  const env = setupHost(t, { ptcRuntime: fakeRuntime, team: routerTeam, tools: globalTools })
  const agent = env.agentsMap.get('m1')
  agent.ctx = {
    effect() {},
    tools: {
      restrict({ deny = [] } = {}) {
        for (const name of deny) deniedOnAgent.add(name)
        return () => { for (const name of deny) deniedOnAgent.delete(name) }
      },
    },
  }
  // Scope-aware tools service: agent scope honors agent.ctx.tools.restrict; root scope (undefined) serves global host tools.
  const listForScope = (scope) => (scope === agent
    ? globalTools.filter(def => !deniedOnAgent.has(def.name))
    : globalTools)
  env.ctx.tools.definitions = listForScope
  env.ctx.tools.schemas = listForScope
  // Also enforce connector-off on mail_read and plugin-block on mcp__blocked__query.
  env.rt.teamTools.push(teamMailSearch, teamMailRead, teamMailSend)
  const origConnectorOff = env.rt.connectorOffFor
  env.rt.connectorOffFor = botId => (botId === 'm1' ? ['mail_read'] : (origConnectorOff?.(botId) ?? []))
  const origPluginBlocked = env.rt.isPluginToolBlockedForBot
  env.rt.isPluginToolBlockedForBot = (botId, name) => (
    (botId === 'm1' && name === 'mcp__blocked__query') || origPluginBlocked?.(botId, name) === true
  )

  await env.rt.load()
  await env.rt.hideBotUnusedTools(agent)

  // Before the check: Router agent has web_fetch & MCP masked on agent.ctx.tools AND guardWorkerTools rejects them.
  assert.ok(deniedOnAgent.has('web_fetch'), 'maskTaskGlobalTools denies web_fetch on live Router agent')
  assert.ok(deniedOnAgent.has('mcp__github__list_issues'), 'maskTaskGlobalTools denies MCP tools on live Router agent')
  assert.equal(env.ctx.tools.definitions(agent).some(d => d.name === 'web_fetch'), false)
  await assert.rejects(
    () => env.ctx.waterfall('tools/execute', { name: 'web_fetch', arguments: {}, agent }, async () => ({ isError: false, value: 'ok' })),
    /not available in this session/,
    'normal Router chat turns must still reject web_fetch',
  )

  // During the check: script discovers and executes web_fetch, MCP, and team mail_search cleanly.
  const tool = env.rt.teamTools.find(d => d.name === 'schedule_script')
  const created = await tool.execute({
    action: 'create',
    title: 'Router MCP+Web check',
    script: 'return "ok";',
    when: { kind: 'every', minutes: 10 },
  }, { agent })
  const run = await tool.execute({ action: 'run', id: created.id, dry_run: true }, { agent })
  assert.equal(run.outcome, 'triggered', run.error)
  assert.equal(run.prompt, 'fetched:web-ok:42:CI alert')
  assert.deepEqual(scriptOutputs, {
    web: { status: 200, body: 'web-ok' },
    gh: [{ id: 42 }],
    mail: [{ subject: 'CI alert' }],
  })
  assert.ok(seenToolNames.includes('read'))
  assert.ok(seenToolNames.includes('web_fetch'))
  assert.ok(seenToolNames.includes('mcp__github__list_issues'))
  assert.ok(seenToolNames.includes('mail_search'))
  assert.ok(!seenToolNames.includes('mail_read'), 'connector-off tool stays hidden in Router check scripts')
  assert.ok(!seenToolNames.includes('mcp__blocked__query'), 'plugin-blocked tool stays hidden in Router check scripts')
  assert.ok(!seenToolNames.includes('mail_send'), 'mutating team tools stay disallowed in check scripts')
  assert.ok(!seenToolNames.includes('bash'), 'shell tools stay disallowed in check scripts')
  assert.ok(!seenToolNames.includes('worker_start'), 'worker tools stay disallowed in check scripts')

  // After the check: live Router agent was never mutated and still blocks web_fetch & MCP.
  assert.ok(deniedOnAgent.has('web_fetch'), 'live Router agent mask must remain intact after check')
  assert.equal(env.ctx.tools.definitions(agent).some(d => d.name === 'web_fetch'), false)
  await assert.rejects(
    () => env.ctx.waterfall('tools/execute', { name: 'mcp__github__list_issues', arguments: {}, agent }, async () => ({ isError: false, value: 'ok' })),
    /not available in this session/,
  )

  // Case 2: Group Router check script keeps read_own_chat blocked while allowing web_fetch.
  const groupAgent = env.agentsMap.get('g1-m1')
  let groupTools = []
  fakeRuntime.run = async (spec) => {
    const toolsBinding = spec.bindings.find(b => b.global === 'tools')
    groupTools = Object.keys(toolsBinding?.functions ?? {}).sort()
    const web = await toolsBinding.functions.web_fetch({ url: 'https://example.com/group' })
    return { value: { wake: true, prompt: `group:${web.body}` }, output: [] }
  }
  const groupCreated = await tool.execute({
    action: 'create',
    title: 'Group router check',
    script: 'return "ok";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: groupAgent })
  const groupRun = await tool.execute({ action: 'run', id: groupCreated.id, dry_run: true }, { agent: groupAgent })
  assert.equal(groupRun.outcome, 'triggered', groupRun.error)
  assert.equal(groupRun.prompt, 'group:web-ok')
  assert.ok(groupTools.includes('web_fetch'))
  assert.ok(!groupTools.includes('read_own_chat'), 'group Router check script must never expose read_own_chat')

  // Case 3: Real DSH Agent + ToolsService + ToolExecutionPipeline (both with setHosts AND fallback maskTaskGlobalTools without setHosts).
  const [
    { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness },
    { LlmAdapter },
    { SessionId },
    { defineTool },
    { NativeToolRegistry },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-llm'),
    import('@deepseek-ai/dsh-session'),
    import('@deepseek-ai/dsh-tools'),
    import('@deepseek-ai/dsh-tools/pipeline'),
  ])
  for (const withSetHosts of [true, false]) {
    const dshRoot = new Context()
    await mountAgentLoopTestDependencies(dshRoot)
    dshRoot.llm.registerAdapter(['router-script-test'], new class extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    }())
    await mountAgentLoopTestHarness(dshRoot)
    if (!withSetHosts) dshRoot.tools.setHosts(new NativeToolRegistry())
    t.after(async () => { await dshRoot.fiber.dispose() })
    const dshHome = mkdtempSync(join(tmpdir(), `dsb-script-dsh-${withSetHosts ? 'hosts' : 'mask'}-`))
    writeFileSync(join(dshHome, 'state.json'), JSON.stringify(routerTeam))
    dshRoot.tools.register(defineTool({
      name: 'web_fetch',
      description: 'Fetch URL',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'real-web-ok',
    }))
    dshRoot.tools.register(defineTool({
      name: 'external_denied_tool',
      description: 'Denied by independent per-Agent tools.restrict()',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'external-denied-nope',
    }))
    dshRoot.tools.register(defineTool({
      name: 'mcp__blocked__query',
      description: 'Disabled plugin tool',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'blocked-nope',
    }))
    dshRoot.tools.register(defineTool({
      name: 'cua_run_code',
      description: 'Computer PTC container',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'cua-nope',
    }))
    dshRoot.tools.register(defineTool({
      name: 'wait_for_script',
      description: 'Wait or kill script',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'wait-nope',
    }))
    const realAgent = await createTestAgent(dshRoot, SessionId('m1'), { provider: 'router-script-test', model: 'test' })
    // Simulate an external host plugin calling agent.ctx.tools.restrict() independently of DS Bot.
    realAgent.ctx.tools.restrict({ deny: ['external_denied_tool'] })
    realAgent.ctx.tools.register(defineTool({
      name: 'mcp__github__list_issues',
      description: 'Per-agent MCP capability',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'real-mcp-ok',
    }))
    const realServices = {
      agents: { get: id => (id === 'm1' ? realAgent : undefined), list: () => [realAgent] },
      approval: { async request() { return 'allowed-once' } },
      ptcRuntime: {
        programFormat: 'scoped-repl',
        async run(spec) {
          const fns = spec.bindings.find(b => b.global === 'tools')?.functions ?? {}
          const w = await fns.web_fetch({})
          const m = await fns.mcp__github__list_issues({})
          const tRes = await fns.mail_search({})
          return { value: { wake: true, prompt: `${w}+${m}+${tRes}`, summary: Object.keys(fns).sort().join(',') }, output: [] }
        },
      },
    }
    const realCtx = fakeContext({ services: realServices })
    realCtx.tools = dshRoot.tools
    realCtx.get = name => (name === 'tools' ? realCtx.tools : realServices[name])
    realCtx.events = dshRoot.events
    realCtx.waterfall = (...args) => dshRoot.waterfall(...args)
    const origOn = realCtx.on.bind(realCtx)
    realCtx.on = (event, listener, options) => {
      origOn(event, listener, options)
      return dshRoot.on(event, listener, options)
    }
    const realRt = createRuntime(realCtx, { home: dshHome, memoryReview: false })
    realRt.resolveAgent = async id => (id === 'm1' ? realAgent : undefined)
    realRt.withSessionLease = async (_id, fn) => fn()
    realRt.teamTools.push(defineTool({
      name: 'mail_search',
      description: 'Search mail',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'real-mail-ok',
    }))
    realRt.teamTools.push(defineTool({
      name: 'mail_update',
      description: 'Mutate mailbox',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'mail-update-nope',
    }))
    realRt.teamTools.push(defineTool({
      name: 'mail_draft',
      description: 'Create draft',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'mail-draft-nope',
    }))
    realRt.teamTools.push(defineTool({
      name: 'open_browser',
      description: 'Open desktop browser tab',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'open-browser-nope',
    }))
    realRt.isPluginToolBlockedForBot = (botId, name) => botId === 'm1' && name === 'mcp__blocked__query'
    t.after(async () => {
      await realCtx.dispose()
      rmSync(dshHome, { recursive: true, force: true, maxRetries: 5 })
    })
    await realRt.load()
    await realRt.hideBotUnusedTools(realAgent)

    const readAgentToolNames = () => (typeof dshRoot.tools.definitions === 'function'
      ? dshRoot.tools.definitions(realAgent)
      : dshRoot.tools.getAll(realAgent)).map(d => d.name)
    // Outside scheduled check: Router hides global web_fetch (and setHosts also hides per-agent MCP).
    assert.equal(readAgentToolNames().includes('web_fetch'), false, `withSetHosts=${withSetHosts}: web_fetch hidden on live Router`)
    if (withSetHosts) {
      assert.equal(readAgentToolNames().includes('mcp__github__list_issues'), false, 'setHosts hides per-agent MCP on live Router')
    }

    const realSchedTool = realRt.teamTools.find(d => d.name === 'schedule_script')
    const realCreated = await realSchedTool.execute({
      action: 'create',
      title: `Real DSH check (${withSetHosts ? 'setHosts' : 'mask'})`,
      script: 'return "ok";',
      when: { kind: 'every', minutes: 10 },
    }, { agent: realAgent })
    const realRun = await realSchedTool.execute({ action: 'run', id: realCreated.id, dry_run: true }, { agent: realAgent })
    assert.equal(realRun.outcome, 'triggered', `withSetHosts=${withSetHosts}: ${realRun.error}`)
    assert.equal(realRun.prompt, 'real-web-ok+real-mcp-ok+real-mail-ok')
    for (const forbidden of ['mcp__blocked__query', 'external_denied_tool', 'cua_run_code', 'wait_for_script', 'open_browser', 'mail_update', 'mail_draft']) {
      assert.equal(String(realRun.summary).split(',').includes(forbidden), false, `withSetHosts=${withSetHosts}: ${forbidden} must stay blocked on Router check`)
    }
    // Outside scheduled check again: still hidden on live Router turns.
    assert.equal(readAgentToolNames().includes('web_fetch'), false)
    if (withSetHosts) {
      assert.equal(readAgentToolNames().includes('mcp__github__list_issues'), false)
    }
  }

  // Case 4: Direct-mode Bot under a real DSH PTC root (`tools: { mode: 'ptc' }`) with real
  // `setHosts` installed must still detect `run_code` so buildToolBindings reads scoped
  // registrations and exposes permitted read tools like web_fetch while blocking bash/run_code.
  {
    const { PtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime')
    const directTeam = structuredClone(TEAM)
    const ptcHome = mkdtempSync(join(tmpdir(), 'dsb-script-ptc-direct-'))
    writeFileSync(join(ptcHome, 'state.json'), JSON.stringify(directTeam))
    const ptcRoot = new Context()
    t.after(async () => { await ptcRoot.fiber.dispose() })
    let ptcSeenTools = []
    let ptcGuardBlocked = []
    await ptcRoot.plugin(class extends PtcRuntime {
      language = 'typescript'
      isolation = 'test'
      get programFormat() { return 'scoped-repl' }
      resolve(request) { return request }
      async run(spec) {
        const fns = spec.bindings.find(b => b.global === 'tools')?.functions ?? {}
        ptcSeenTools = Object.keys(fns).sort()
        for (const forbidden of ['cua_run_code', 'open_browser', 'mail_update', 'mail_draft', 'wait_for_script']) {
          try {
            await ptcRoot.waterfall('tools/execute', { callId: `sc-direct-${forbidden}`, name: forbidden, arguments: {}, agent: ptcAgent }, async () => ({ isError: false, value: 'UNEXPECTED' }))
          } catch (error) {
            if (/not available in this session/i.test(String(error?.message ?? error))) ptcGuardBlocked.push(forbidden)
          }
        }
        const w = await fns.web_fetch({})
        return { value: { wake: true, prompt: w }, output: [] }
      }
    })
    await mountAgentLoopTestDependencies(ptcRoot, { tools: { mode: 'ptc' } })
    ptcRoot.llm.registerAdapter(['direct-ptc-test'], new class extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    }())
    await mountAgentLoopTestHarness(ptcRoot)
    ptcRoot.tools.register(defineTool({
      name: 'web_fetch',
      description: 'Fetch URL',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'ptc-web-ok',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'bash',
      description: 'Run shell',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'bash-nope',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'cua_run_code',
      description: 'Computer PTC container',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'cua-nope',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'open_browser',
      description: 'Open desktop browser tab',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'open-browser-nope',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'mail_update',
      description: 'Mutate mailbox',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'mail-update-nope',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'mail_draft',
      description: 'Create draft',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'mail-draft-nope',
    }))
    ptcRoot.tools.register(defineTool({
      name: 'wait_for_script',
      description: 'Wait or kill script',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'wait-nope',
    }))
    const ptcAgent = await createTestAgent(ptcRoot, SessionId('m1'), { provider: 'direct-ptc-test', model: 'test' })
    const ptcServices = {
      agents: { get: id => (id === 'm1' ? ptcAgent : undefined), list: () => [ptcAgent] },
      approval: { async request() { return 'allowed-once' } },
      ptcRuntime: ptcRoot.get('ptcRuntime'),
    }
    const ptcCtx = fakeContext({ services: ptcServices })
    ptcCtx.tools = ptcRoot.tools
    ptcCtx.events = ptcRoot.events
    ptcCtx.waterfall = (...args) => ptcRoot.waterfall(...args)
    const origPtcOn = ptcCtx.on.bind(ptcCtx)
    ptcCtx.on = (event, listener, options) => {
      origPtcOn(event, listener, options)
      return ptcRoot.on(event, listener, options)
    }
    ptcCtx.get = name => (name === 'tools' ? ptcCtx.tools : ptcServices[name])
    const ptcRt = createRuntime(ptcCtx, { home: ptcHome, memoryReview: false })
    ptcRt.resolveAgent = async id => (id === 'm1' ? ptcAgent : undefined)
    ptcRt.withSessionLease = async (_id, fn) => fn()
    t.after(async () => {
      await ptcCtx.dispose()
      rmSync(ptcHome, { recursive: true, force: true, maxRetries: 5 })
    })
    await ptcRt.load()
    await ptcRt.hideBotUnusedTools(ptcAgent)
    assert.deepEqual(ptcRoot.tools.getAll(ptcAgent).map(d => d.name), ['run_code'], 'Direct Bot starts under real PTC root')
    const ptcSchedTool = ptcRt.teamTools.find(d => d.name === 'schedule_script')
    const ptcCreated = await ptcSchedTool.execute({
      action: 'create',
      title: 'Direct PTC check',
      script: 'return "ok";',
      when: { kind: 'every', minutes: 10 },
    }, { agent: ptcAgent })
    const ptcRun = await ptcSchedTool.execute({ action: 'run', id: ptcCreated.id, dry_run: true }, { agent: ptcAgent })
    assert.equal(ptcRun.outcome, 'triggered', ptcRun.error)
    assert.equal(ptcRun.prompt, 'ptc-web-ok')
    assert.equal(ptcSeenTools.includes('web_fetch'), true)
    for (const forbidden of ['run_code', 'cua_run_code', 'bash', 'open_browser', 'mail_update', 'mail_draft', 'wait_for_script']) {
      assert.equal(ptcSeenTools.includes(forbidden), false, `Direct PTC check must not bind ${forbidden}`)
    }
    assert.deepEqual(ptcGuardBlocked.sort(), ['cua_run_code', 'mail_draft', 'mail_update', 'open_browser', 'wait_for_script'], 'guardWorkerTools blocks disallowed tools inside Direct PTC check scope')
  }
})
