import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

async function settled(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  assert.ok(predicate(), 'condition did not settle within timeout')
}

function team({ group = false } = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: group
      ? { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' } } }
      : {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start(seed) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-4620-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  const origGet = ctx.get
  ctx.get = (name) => {
    if (name === 'agents') {
      return {
        get: id => agents.get(id),
        list: () => [...agents.values()],
      }
    }
    return origGet?.(name)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { rt, ctx, agents, agentOf, emit, tool, stop }
}

test('#4620: Bot-chat delegate_work refuses omitted or invalid deliver_to without opening tracked work or polluting request_id', async (t) => {
  const { rt, agents, tool, stop } = await start(team())
  t.after(stop)

  await assert.rejects(
    tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', request_id: 'req-handoff' }, 'a'),
    /Specify deliver_to: "me".*or "user"/,
  )
  await assert.rejects(
    tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', deliver_to: 'team', request_id: 'req-handoff' }, 'a'),
    /must be one of \["me","user"\]|Specify deliver_to/,
  )
  assert.equal(agents.get('b')?.calls.length ?? 0, 0, 'refused delegation must not wake target Bot')
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 0, 'no tracked work may be created')

  // Retrying with the same request_id and explicit deliver_to: 'user' succeeds cleanly without conflict.
  const toUser = await tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', deliver_to: 'user', request_id: 'req-handoff' }, 'a')
  assert.match(toUser, /^Delegated to Writer\. It will answer the user in its own chat/)
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 0, 'deliver_to="user" creates no #W tracked work')
  assert.equal(agents.get('b').calls.length, 1)
  assert.equal(agents.get('b').calls[0][1].source.audience, 'user')

  // Legacy reply_to alias remains supported for both modes.
  const viaAlias = await tool('delegate_work', { to: 'Writer', goal: 'Check metrics', reply_to: 'me' }, 'a')
  assert.match(viaAlias, /^Delegated work #W\d+ to Writer\b/)
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 1)
})

test('#4620: group-chat delegate_work still omits deliver_to cleanly', async (t) => {
  const { agents, tool, stop } = await start(team({ group: true }))
  t.after(stop)

  const out = await tool('delegate_work', { to: 'Writer', goal: 'Check the group checklist' }, 'ga')
  assert.match(out, /Writer/)
  const dispatched = (agents.get('gb')?.calls.length ?? 0) + (agents.get('r1')?.calls.length ?? 0)
  assert.ok(dispatched >= 1, 'group delegate_work should dispatch without requiring deliver_to')
})

test('#4620: create_session holds tracked work in waiting until receipt arrives, then settles with the final answer', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  const receipt = await tool('delegate_work', { to: 'Writer', goal: 'Fix bug and run independent review', deliver_to: 'me' }, 'a')
  assert.match(receipt, /^Delegated work #W1 to Writer\./)
  const w1Msg = agents.get('b').calls[0][1]
  const workId = w1Msg.source.coordWorkId
  assert.ok(workId, 'tracked work must have a coordWorkId')

  // Turn 1: Writer calls create_session to dispatch an independent review session, then ends turn with an interim update.
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: JSON.stringify({ title: 'independent review', prompt: 'review patch' }) })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'c1',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: JSON.stringify({ session_id: 'rev-1', status: 'running' }) }],
    },
  })
  emit('b', 'assistant/message', assistantText('改动草案已送独立审查，等审查回执后我落盘、跑测试并提交。'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // #W1 must stay waiting; interim text must NOT be returned to Chief.
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0, 'interim reply must not be sent back to caller Bot')

  // Periodic scheduler reconciliation must keep #W1 waiting while rev-1 is active.
  rt.reconcileScheduler()
  await delay(30)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('b').calls.length, 1, 'no premature (continue work) while rev-1 is active')

  // An unrelated human user message on Writer must NOT clear rev-1 or settle #W1.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Hey Writer, quick question' }], source: { kind: 'user', rpcId: 'human-1' } })
  emit('b', 'assistant/message', assistantText('Sure, quick answer to the user.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)

  // Turn 3: rev-1 delivers its receipt via agent-message -> adopts #W1 -> Writer finishes and delivers final result to Chief.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Session rev-1 sent a message: Review approved with no issues.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-1' },
  })
  assert.equal(rt.hasDispatchedSessions('b', workId), false)
  assert.equal(rt.coordDb.getWork(workId).status, 'running')
  emit('b', 'assistant/message', assistantText('审查通过，已落盘并通过全部测试，修复完成。'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(workId).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  const callerReply = textOf(agents.get('a').calls[0][1].content)
  assert.match(callerReply, /审查通过，已落盘并通过全部测试，修复完成/)
  assert.doesNotMatch(callerReply, /改动草案已送独立审查/)
})

test('#4620: multi-session fan-out and chained create_session rounds stay waiting until all receipts finish', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Run dual review', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const workId = w1Msg.source.coordWorkId

  // Turn 1 dispatches two parallel sessions (one direct, one via MCP namespace).
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: '{"title":"rev-1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"session_id":"rev-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c2', name: 'mcp__orch__create_session', arguments: '{"title":"rev-2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"sessionId":"rev-2"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched rev-1 and rev-2.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')

  // First receipt arrives; rev-2 is still open so #W1 stays waiting.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-1 done' }], source: { kind: 'agent-message', senderSessionId: 'rev-1' } })
  emit('b', 'assistant/message', assistantText('Got rev-1, still waiting on rev-2.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')

  // Second receipt arrives, adopts #W1, and Writer dispatches a follow-up session rev-3 via PTC.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-2 needs fixes' }], source: { kind: 'agent-message', senderSessionId: 'rev-2' } })
  emit('b', 'tool/ptc-dispatch-start', { subCallId: 'ptc-1', name: 'create_session', arguments: { title: 'rev-3' } })
  emit('b', 'tool/ptc-dispatch', { subCallId: 'ptc-1', name: 'create_session', ok: true, content: [{ type: 'text', text: '{"session_id":"rev-3"}' }] })
  emit('b', 'assistant/message', assistantText('Applied fixes and dispatched rev-3.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)

  // rev-3 receipt arrives and settles #W1.
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-3 approved' }], source: { kind: 'agent-message', senderSessionId: 'rev-3' } })
  emit('b', 'assistant/message', assistantText('All reviews passed; final answer ready.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(workId).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  assert.match(textOf(agents.get('a').calls[0][1].content), /All reviews passed; final answer ready/)
})

test('#4620: failed, terminal, opt-out, or explicitly cancelled create_session does not trap tracked work; unrelated work is isolated', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Task 1', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  // 1) Failed call
  emit('b', 'tool/call', { callId: 'e1', name: 'create_session', arguments: '{"title":"bad"}' })
  emit('b', 'tool/result', { isError: true, message: { toolCallId: 'e1', isError: true, content: [{ type: 'text', text: 'boom' }] } })
  // 2) Already completed synchronously
  emit('b', 'tool/call', { callId: 'e2', name: 'create_session', arguments: '{"title":"sync"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e2', content: [{ type: 'text', text: '{"session_id":"s-sync","status":"completed"}' }] } })
  // 3) Fire-and-forget opt-out
  emit('b', 'tool/call', { callId: 'e3', name: 'create_session', arguments: '{"title":"bg","report_back":false}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e3', content: [{ type: 'text', text: '{"session_id":"s-ff"}' }] } })
  // 4) Dispatched and then explicitly cancelled via cancel_session in the same turn
  emit('b', 'tool/call', { callId: 'e4', name: 'create_session', arguments: '{"title":"temp"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e4', content: [{ type: 'text', text: '{"session_id":"s-cancel"}' }] } })
  emit('b', 'tool/call', { callId: 'e5', name: 'cancel_session', arguments: '{"session_id":"s-cancel"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e5', content: [{ type: 'text', text: '{"ok":true}' }] } })
  emit('b', 'assistant/message', assistantText('Done immediately.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // Work isolation: W2 opens a dispatched session, while unrelated W3 settles done without being blocked by W2.
  await tool('delegate_work', { to: 'Writer', goal: 'Task 2', deliver_to: 'me' }, 'a')
  const w2Msg = agents.get('b').calls[1][1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-w2', name: 'create_session', arguments: '{"title":"w2-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-w2', content: [{ type: 'text', text: '{"session_id":"rev-w2"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on rev-w2.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  await tool('delegate_work', { to: 'Writer', goal: 'Task 3 independent', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 3)
  const w3Msg = agents.get('b').calls[2][1]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'assistant/message', assistantText('Task 3 finished cleanly.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w3Id).status === 'done')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting', 'W2 must remain waiting on rev-w2')

  // Foreground (non-tracked) create_session must never trap an unrelated tracked work.
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'start a user helper' }], source: { kind: 'user', rpcId: 'u-fg' } })
  emit('b', 'tool/call', { callId: 'c-fg', name: 'create_session', arguments: '{"title":"user-bg"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-fg', content: [{ type: 'text', text: '{"session_id":"fg-helper"}' }] } })
  emit('b', 'assistant/message', assistantText('Started user helper.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b'), true)
  assert.equal(rt.hasDispatchedSessions('b', w3Id), false)

  await tool('delegate_work', { to: 'Writer', goal: 'Task 4 while foreground helper runs', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 4)
  const w4Msg = agents.get('b').calls[3][1]
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'assistant/message', assistantText('Task 4 done despite foreground helper.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w4Id).status === 'done')
})

test('#4620: anti-hang recovery on child error, silent completion, timeout, and cancel_work', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  rt.configureDispatchedSessions({ timeoutMs: 80, settleGraceMs: 25 })

  // 1) Local child session ends with error -> wakes waiting work with explanatory notice.
  await tool('delegate_work', { to: 'Writer', goal: 'Child error case', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: '{"title":"err-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"session_id":"child-err"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-err.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  emit('child-err', 'turn/start', { turn: 1 })
  emit('child-err', 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'child crashed' } } })
  await settled(() => agents.get('b').calls.length >= 2)
  const wake1 = agents.get('b').calls[1][1]
  assert.match(textOf(wake1.content), /child-err.*error/i)
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: wake1.content, source: wake1.source })
  emit('b', 'assistant/message', assistantText('Handled child error and finished.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) Local child session completes without sending receipt -> grace expires -> wakes work.
  await tool('delegate_work', { to: 'Writer', goal: 'Silent child case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 3)
  const w2Msg = agents.get('b').calls[2][1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c2', name: 'create_session', arguments: '{"title":"silent-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"session_id":"child-silent"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-silent.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  emit('child-silent', 'turn/start', { turn: 1 })
  emit('child-silent', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => agents.get('b').calls.length >= 4)
  const wake2 = agents.get('b').calls[3][1]
  assert.match(textOf(wake2.content), /child-silent.*finished without sending a receipt/i)
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: wake2.content, source: wake2.source })
  emit('b', 'assistant/message', assistantText('Wrapped up after silent child.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')

  // 3) External dispatched session never responds -> bounded timeout wakes work.
  await tool('delegate_work', { to: 'Writer', goal: 'Timeout case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 5)
  const w3Msg = agents.get('b').calls[4][1]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c3', name: 'create_session', arguments: '{"title":"lost-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c3', content: [{ type: 'text', text: '{"session_id":"child-lost"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-lost.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => agents.get('b').calls.length >= 6)
  const wake3 = agents.get('b').calls[5][1]
  assert.match(textOf(wake3.content), /child-lost.*timed out/i)
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: wake3.content, source: wake3.source })
  emit('b', 'assistant/message', assistantText('Reported timeout cleanly.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w3Id).status === 'done')

  // 4) cancel_work stops waiting work and cancels running local child session.
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 1_500 })
  await tool('delegate_work', { to: 'Writer', goal: 'Cancel case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 7)
  const w4Msg = agents.get('b').calls[6][1]
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'tool/call', { callId: 'c4', name: 'create_session', arguments: '{"title":"cancel-me"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c4', content: [{ type: 'text', text: '{"session_id":"child-cancel"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-cancel.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  agentOf('child-cancel').status = 'running'
  assert.equal(rt.hasDispatchedSessions('b', w4Id), true)

  await tool('cancel_work', { target: 'W4', reason: 'No longer needed' }, 'a')
  assert.equal(rt.hasDispatchedSessions('b', w4Id), false)
  assert.equal(rt.coordDb.getWork(w4Id).status, 'stopped')
  assert.ok(agentOf('child-cancel').calls.some(([kind]) => kind === 'cancel'), 'running local child session should be cancelled')
})
