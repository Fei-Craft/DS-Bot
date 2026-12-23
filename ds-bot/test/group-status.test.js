import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound, loopTurn, waitForRound } from './relay-rows.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { ROOM_REPLY_TIMEOUT_MS, ROOM_WORK_GRACE_MS } from '../src/host/constants.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'

let rt

// Chief in its own chat 'a'; Writer, the admin of group 'r1', speaks there from 'gb'.
const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'b', named: true, sessions: { b: 'gb' }, log: [], seq: 0, seen: {} } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-status-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      // What the Session has not taken up yet; a test empties it when the turn starts.
      const held = []
      const inbox = {
        nextStep: [],
        nextTurn: held,
        remove(id) {
          const at = held.findIndex(message => message.id === id)
          if (at === -1) return false
          held.splice(at, 1)
          return true
        },
      }
      const keep = (message) => { calls.push(message); held.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, cancelled, inbox, followup: keep, steer: keep, cancel(reason) { cancelled.push(reason) } })
    }
    return agents.get(sessionId)
  }
  const archived = []
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async (id, options) => { archived.push([id, options]) } },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data, extra = {}) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const askApproval = (sessionId, extra = {}, next = () => 'from-dsh') => ctx.listeners.get('approval/request')[0]({ agent: { session: { id: sessionId } }, toolName: 'pwsh', reason: 'escalate sandbox', ...extra }, next)
  const stop = async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  await tool('list_bots', {}, 'a')
  return { agentOf, emit, tool, call, askApproval, stop, archived, rt }
}

// Yields a real event-loop turn via loopTurn() (setInterval) while tests mock setTimeout.
const settle = async (check) => {
  const until = Date.now() + 3000
  while (!check() && Date.now() < until) await loopTurn()
  assert.ok(check(), 'condition not reached')
}
const text = message => message.content.map(block => block.text ?? '').join('\n')

// Starts a round in 'r1' and opens Writer's turn in 'gb'; the round stops with the test.
async function openTurn(t, { agentOf, emit, tool }) {
  let result
  const stop = new AbortController()
  t.after(() => stop.abort())
  const done = tool('group_relay', {}, 'r1', { callId: 'c1', signal: stop.signal })
    .then(async (value) => (result = await afterRound(rt, 'r1', value)))
  done.catch(() => {})
  await settle(() => agentOf('gb').calls.length === 1)
  const message = agentOf('gb').calls[0]
  agentOf('gb').inbox.nextTurn.length = 0
  emit('gb', 'turn/start', { turn: 1 })
  emit('gb', 'user/message', { content: message.content, source: message.source })
  const read = () => result
  read.done = done
  read.wait = ms => waitForRound(done, ms)
  read.stop = () => rt.stopRoomRound('r1')
  return read
}

test('group work status hides vault tool arguments', async (t) => {
  const host = await start()
  t.after(host.stop)
  assert.equal((await host.call('secret-set', { name: 'PRIVATE_KEY', value: 'synthetic vault value', purpose: 'private vault purpose' })).ok, true)
  host.emit('gb', 'subagent/catalog', { childId: 'helper', label: 'PRIVATE_KEY: private vault purpose' })
  const helper = JSON.stringify((await host.call('state', {})).value.work)
  assert.match(helper, /subagent/)
  assert.doesNotMatch(helper, /private vault purpose|PRIVATE_KEY/)
  await openTurn(t, host)
  for (const name of ['request_secret', 'vault_shell', 'bash']) {
    host.emit('gb', 'tool/call', { callId: name, name, arguments: JSON.stringify({ description: 'private vault purpose', query: 'PRIVATE_KEY' }) })
    const { value } = await host.call('state', {})
    const projected = JSON.stringify(value.work)
    assert.match(projected, new RegExp(name))
    assert.doesNotMatch(projected, /private vault purpose|PRIVATE_KEY/)
  }
})

test('group native shell approval hides vault inputs before the resolver runs', async (t) => {
  const host = await start()
  t.after(host.stop)
  const name = 'PRIVATE_KEY'
  const purpose = 'private vault purpose'
  assert.equal((await host.call('secret-set', { name, value: 'synthetic vault value', purpose })).ok, true)
  await openTurn(t, host)
  const command = 'echo $DSH_SECRET_' + name
  host.emit('gb', 'tool/call', { callId: 'vault-approval', name: 'bash', arguments: JSON.stringify({ command, description: purpose }) })
  const outcome = host.askApproval('gb', { callId: 'vault-approval', toolName: 'bash', reason: purpose, displayReason: { en: command } })
  const entry = host.rt.approvalsView()[0]
  try {
    assert.equal(entry?.tool, 'bash')
    assert.match(JSON.stringify(entry), /\[secret\]/)
    assert.doesNotMatch(JSON.stringify(entry), /PRIVATE_KEY|private vault purpose/)
  } finally {
    if (entry) host.rt.answerApproval(entry.id, 'reject')
    await outcome
  }
})

test('a group Session\'s approval waits in the team view, frees the round, and the late reply reaches the group', async (t) => {
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: JSON.stringify({ command: 'Copy-Item a.md E:/docs', description: 'Copy the doc' }) })
  const outcome = host.askApproval('gb', { callId: 'k1' })

  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['approval', 'Writer']])

  const { value } = await host.call('state', {})
  // Group approvals live on the group row/island (#1623), not on the member's own DM mascot.
  assert.equal(value.activity.b, 'working')
  const [approval] = value.work.approvals
  assert.deepEqual([approval.botId, approval.roomId, approval.tool, approval.answerable], ['b', 'r1', 'pwsh', true])
  assert.deepEqual(approval.detail, { text: 'Copy the doc', code: 'Copy-Item a.md E:/docs' })
  assert.equal(value.work.bots.b.roomId, 'r1')
  assert.equal(value.work.bots.b.tool, 'pwsh')

  // A foreground DM turn keeps its own activity even while a group approval waits.
  host.emit('b', 'turn/start', { turn: 1 })
  host.emit('b', 'tool/call', { callId: 'dm-1', name: 'web_search', arguments: '{}' })
  assert.equal((await host.call('state', {})).value.activity.b, 'searching')
  host.emit('b', 'tool/result', { callId: 'dm-1' })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.equal((await host.call('approval-answer', { id: approval.id, choice: 'allow' })).ok, true)
  assert.equal(await outcome, 'allowed-once')
  assert.equal((await host.call('approval-answer', { id: approval.id, choice: 'allow' })).error.code, 'bot/stale')
  assert.deepEqual((await host.call('state', {})).value.work.approvals, [])

  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Writer: Copied the doc to E:/docs.' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.agentOf('r1').calls[0]
  assert.deepEqual([post.source.role, post.source.late, post.source.senderSessionId], ['post', true, 'b'])
  assert.equal(text(post), '[Group post from Writer]\nCopied the doc to E:/docs.')
})

test('an own chat\'s approval races DSH\'s card and is listed while it waits', async (t) => {
  const host = await start()
  t.after(host.stop)
  let release
  const outcome = host.askApproval('a', {}, () => new Promise((resolve) => { release = resolve }))
  const state = (await host.call('state', {})).value
  assert.equal(state.activity.a, 'alert')
  const [approval] = state.work.approvals
  assert.deepEqual([approval.botId, approval.roomId, approval.answerable], ['a', undefined, true])
  assert.equal((await host.call('approval-answer', { id: approval.id, choice: 'allow' })).ok, true)
  assert.equal(await outcome, 'allowed-once')
  // DSH's card answering late is ignored once DS Bot settled the race.
  release('rejected')
  assert.equal((await host.call('approval-answer', { id: approval.id, choice: 'allow' })).error.code, 'bot/stale')
  assert.deepEqual((await host.call('state', {})).value.work.approvals, [])
  // Sessions off the team are not DS Bot's to answer.
  assert.equal(await host.askApproval('elsewhere'), 'from-dsh')
})

test('an own chat\'s approval propagates a DSH answerer failure and settles', async (t) => {
  const host = await start()
  t.after(host.stop)
  const settled = []
  host.rt.onApproval((kind, payload) => { if (kind === 'settled') settled.push(payload) })
  const outcome = host.askApproval('a', {}, () => Promise.reject(new Error('dsh card broke')))
  const [approval] = host.rt.approvalsView()
  assert.equal(approval.answerable, true)
  await assert.rejects(outcome, /dsh card broke/)
  assert.deepEqual((await host.call('state', {})).value.work.approvals, [])
  assert.deepEqual(settled.map(entry => [entry.id, entry.outcome]), [[approval.id, 'cancelled']])
})

test('a member still going keeps its turn; one quiet for the whole wait is missed, and a later [PASS] stays out of the group', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)
  t.mock.timers.tick(ROOM_REPLY_TIMEOUT_MS - 1000)
  // A team tool is quick: it does not let the round go on without the member.
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'list_bots', arguments: '{}' })
  t.mock.timers.tick(ROOM_REPLY_TIMEOUT_MS - 1000)
  await settle(() => true)
  assert.equal(result(), undefined)

  t.mock.timers.tick(1000)
  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['missed', 'Writer']])

  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '[PASS]' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => true)
  assert.equal(host.agentOf('r1').calls.length, 0)
})

// Real I/O that does not end in a condition the test can see.
const idle = () => new Promise(resolve => setTimeout(resolve, 50))

test('stopping a round stops the member turn it started, and that turn posts nothing', async (t) => {
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)
  result.stop()
  await result.wait()
  await settle(() => host.agentOf('gb').cancelled.length === 1)
  assert.equal(host.agentOf('gb').cancelled[0].reason, 'ds-bot/stopped')
  // The turn may end with text before the stop lands.
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Done anyway.' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await idle()
  assert.equal(host.agentOf('r1').calls.length, 0)
})

test('stopping a round withdraws a member turn that has not started', async (t) => {
  const host = await start()
  t.after(host.stop)
  let result
  const stop = new AbortController()
  t.after(() => stop.abort())
  const done = host.tool('group_relay', {}, 'r1', { callId: 'c1', signal: stop.signal })
    .then(async (value) => (result = await afterRound(rt, 'r1', value)))
  done.catch(() => {})
  await settle(() => host.agentOf('gb').calls.length === 1)
  rt.stopRoomRound('r1')
  await waitForRound(done)
  assert.notEqual(result, undefined)
  await settle(() => host.agentOf('gb').inbox.nextTurn.length === 0)
  assert.deepEqual(host.agentOf('gb').cancelled, [])
})

test('deleting a group cancels its members\' waiting approvals and stops their Sessions', async (t) => {
  const host = await start()
  t.after(host.stop)
  await openTurn(t, host)
  const outcome = host.askApproval('gb')
  assert.equal((await host.call('delete-room', { id: 'r1' })).ok, true)
  assert.equal(await outcome, 'cancelled')
  assert.deepEqual((await host.call('state', {})).value.work.approvals, [])
  assert.deepEqual(host.archived.find(([id]) => id === 'gb'), ['gb', { stopActivity: true }])
})

test('a report back waits through a member approval and delivers the final reply once allowed', async (t) => {
  const host = await start()
  t.after(host.stop)
  const posted = await host.tool('post_to_group', { group: 'Ops', intent: 'request', message: 'Copy the doc' }, 'a')
  assert.match(posted, /^Posted in "Ops"/)
  const post = host.agentOf('r1').calls.shift()
  host.emit('r1', 'user/message', { content: post.content, source: post.source })
  const result = await openTurn(t, host)
  const outcome = host.askApproval('gb')
  await result.wait()
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
  // Still waiting for approval: no premature report yet.
  assert.equal(host.agentOf('a').calls.length, 0)
  const [approval] = (await host.call('state', {})).value.work.approvals
  await host.call('approval-answer', { id: approval.id, choice: 'allow' })
  await outcome
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Copied the doc.' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const late = host.agentOf('r1').calls.shift()
  host.emit('r1', 'user/message', { content: late.content, source: late.source })
  await afterRound(rt, 'r1', await host.tool('group_relay', {}, 'r1', { callId: 'c2', signal: new AbortController().signal }))
  await settle(() => host.agentOf('a').calls.length === 1)
  const report = text(host.agentOf('a').calls[0])
  assert.match(report, /Replies to your post \(oldest first\):/)
  assert.match(report, /Writer: Copied the doc\./)
  assert.deepEqual(rt.state.roomReports ?? {}, {})
})

test('a member that fails after the round moved on shows the failure in the group, and nobody answers it', async (t) => {
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)
  const outcome = host.askApproval('gb')
  await result.wait()
  const [approval] = (await host.call('state', {})).value.work.approvals
  await host.call('approval-answer', { id: approval.id, choice: 'allow' })
  await outcome
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' } } })
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.agentOf('r1').calls[0]
  assert.deepEqual([post.source.late, post.source.quiet, post.source.failed], [true, true, { code: 'RATE_LIMIT', status: 429, message: 'Too many requests' }])

  host.emit('r1', 'user/message', { content: post.content, source: post.source })
  const round = await afterRound(rt, 'r1', await host.tool('group_relay', {}, 'r1', { callId: 'c2', signal: new AbortController().signal }))
  // The failure shows where it happened, before the post that tells the group.
  assert.deepEqual(rt.groupRows('r1', 1).filter(reply => reply.kind === 'failed').map(reply => [reply.kind, reply.name, reply.code, reply.status]), [['failed', 'Writer', 'RATE_LIMIT', 429]])
  assert.deepEqual(round.replies, [])
  assert.deepEqual(round.failed, ['Writer'])
  assert.equal(host.agentOf('gb').calls.length, 1)
})

// Under PTC the model calls run_code, and the program dispatches the real tools.
const program = (emit, sessionId, callId, code = 'await main()') => emit(sessionId, 'tool/call', { callId, name: 'run_code', arguments: JSON.stringify({ code }) })
const dispatch = (emit, sessionId, parentCallId, n, name, args = {}) => {
  const subCallId = `${parentCallId}:ptc:${n}`
  emit(sessionId, 'tool/ptc-dispatch-start', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: args })
  return () => emit(sessionId, 'tool/ptc-dispatch', { rootCallId: parentCallId, parentCallId, subCallId, name, arguments: args, isError: false, content: [] })
}

test('a Bot running a PTC program shows the tool the program is in', async (t) => {
  const host = await start()
  t.after(host.stop)
  const now = async () => {
    const { value } = await host.call('state', {})
    return [value.activity.b, value.work.bots.b?.tool]
  }
  host.emit('b', 'turn/start', { turn: 1 })
  program(host.emit, 'b', 'k1')
  assert.deepEqual(await now(), ['working', 'run_code'])
  const messaged = dispatch(host.emit, 'b', 'k1', 1, 'message_bot', { to: 'Chief', message: 'Done?' })
  assert.deepEqual(await now(), ['sending', 'message_bot'])
  const read = dispatch(host.emit, 'b', 'k1', 2, 'read_group_chat', { group: 'Ops' })
  assert.deepEqual(await now(), ['searching', 'read_group_chat'])
  read()
  assert.deepEqual(await now(), ['sending', 'message_bot'])
  messaged()
  assert.deepEqual(await now(), ['working', 'run_code'])
  dispatch(host.emit, 'b', 'k1', 3, 'ask_user', { question: 'Ship it?', options: [{ label: 'Yes' }] })()
  assert.deepEqual(await now(), ['working', 'run_code'])
  host.emit('b', 'tool/result', { callId: 'k1' })
  assert.deepEqual(await now(), ['thinking', undefined])
})

test('an approval asked inside a PTC program shows what that call does', async (t) => {
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)
  program(host.emit, 'gb', 'k1')
  dispatch(host.emit, 'gb', 'k1', 1, 'pwsh', { command: 'Copy-Item a.md E:/docs', description: 'Copy the doc' })
  void host.askApproval('gb', { callId: 'k1:ptc:1' })
  await result.wait()
  const { value } = await host.call('state', {})
  const [approval] = value.work.approvals
  assert.deepEqual(approval.detail, { text: 'Copy the doc', code: 'Copy-Item a.md E:/docs' })
  assert.equal(value.work.bots.b.tool, 'pwsh')
})

test('activityView ignores unanswerable approvals so foreground DM activity stays intact', async (t) => {
  const host = await start()
  t.after(host.stop)
  const original = host.rt.approvalsView
  host.rt.approvalsView = () => [
    ...original(),
    { id: 'u1', botId: 'a', answerable: false },
    { id: 'u2', botId: 'b', roomId: 'r1', answerable: true },
  ]
  host.emit('a', 'turn/start', { turn: 1 })
  host.emit('a', 'tool/call', { callId: 'c1', name: 'bash', arguments: '{}' })
  assert.equal(host.rt.activityView().a, 'working')
  assert.equal(host.rt.activityView().b, undefined)
})

test('Bots cannot change permission modes and an invalid approval model leaves preferences unchanged', async t => {
  const host = await start()
  t.after(host.stop)
  await assert.rejects(host.rt.updateBot('a', { permission: 'review' }, 'a'), /Only the user/)
  await assert.rejects(host.rt.updateRoom('r1', { permission: 'review' }, 'a'), /Only the user/)
  const result = await host.call('set-prefs', { approvalModel: 'local-codex-cli/default' })
  assert.equal(result.ok, false)
  assert.equal(host.rt.state.prefs.approvalModel, undefined)
})

test('a local CLI member streams live work, keeps the round alive, frees it after the grace and counts its tools', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)

  // A thought without a tool still refreshes the round's reply timeout.
  t.mock.timers.tick(ROOM_REPLY_TIMEOUT_MS - 1000)
  host.rt.noteLocalAgentEvent('gb', { type: 'thought', text: 'Inspecting the schema first.' })
  t.mock.timers.tick(ROOM_REPLY_TIMEOUT_MS - 1000)
  await settle(() => true)
  assert.equal(result(), undefined)

  // A bridged team call is dispatched by DSH and must not start the CLI work grace.
  host.rt.noteLocalAgentEvent('gb', { type: 'activity', text: '▸ mcp__dsbot__list_bots', team: true })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await settle(() => true)
  assert.equal(result(), undefined)

  // A read shows up as searching; a later shell action shows as working.
  host.rt.noteLocalAgentEvent('gb', { type: 'activity', text: '▸ Read src/schema.js' })
  let state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'searching')
  assert.deepEqual([state.work.bots.b.roomId, state.work.bots.b.tool, state.work.bots.b.note], ['r1', 'read', 'Read src/schema.js'])
  assert.deepEqual(state.work.rooms.r1.map(item => [item.botId, item.tool, item.note]), [['b', 'read', 'Read src/schema.js']])

  t.mock.timers.tick(ROOM_WORK_GRACE_MS - 1)
  await settle(() => true)
  assert.equal(result(), undefined)

  host.rt.noteLocalAgentEvent('gb', { type: 'activity', text: '▸ Run `npm test`' })
  state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'working')
  assert.deepEqual([state.work.bots.b.tool, state.work.bots.b.note], ['cli', 'Run npm test'])
  assert.equal(host.rt.liveOf('gb').toolCount, 2)

  // Thought prose means the CLI is reasoning again: the last tool stops being
  // the live action even though the turn itself is still open.
  host.rt.noteLocalAgentEvent('gb', { type: 'thought', text: 'The test failure needs a closer look.' })
  state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'thinking')
  assert.equal(state.work.bots.b.tool, undefined)

  t.mock.timers.tick(1)
  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['working', 'Writer']])

  // Suspending or finishing the CLI stream clears its action, while toolCount keeps
  // the work it ran.
  host.rt.noteLocalAgentEvent('gb', { type: 'idle' })
  state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'thinking')
  assert.equal(state.work.bots.b.tool, undefined)

  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'I checked src/schema.js.' }] } })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => host.agentOf('r1').calls.length === 1)
  // A turn that actually ran tools is not retried as a promise with no work.
  assert.equal(host.agentOf('gb').calls.length, 1)
  assert.equal(text(host.agentOf('r1').calls[0]), '[Group post from Writer]\nI checked src/schema.js.')
})

test('a local CLI thought clears its DM tool activity before the turn ends', async (t) => {
  const host = await start()
  t.after(host.stop)
  host.emit('b', 'turn/start', { turn: 1 })
  host.rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Read src/schema.js' })
  let state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'searching')
  assert.equal(state.work.bots.b.tool, 'read')

  host.rt.noteLocalAgentEvent('b', { type: 'thought', text: 'Now I understand the schema.' })
  state = (await host.call('state', {})).value
  assert.equal(state.activity.b, 'thinking')
  assert.equal(state.work.bots.b.tool, undefined)

  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
})

test('an unmarked DS Bot MCP call from a local CLI is team work and starts no grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)

  // No team marker: the leading tool name still shows this is DS Bot's own MCP server,
  // which DSH dispatches and counts, so it must not start the CLI work grace.
  host.rt.noteLocalAgentEvent('gb', { type: 'activity', text: '▸ mcp__dsbot__list_bots' })
  assert.equal(host.rt.liveOf('gb').toolCount ?? 0, 0)
  assert.equal(host.rt.liveOf('gb').localDoing, undefined)
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await settle(() => true)
  assert.equal(result(), undefined)
})

test('a dsbot/ path inside a local CLI command is the CLI\'s own work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)

  // A command that only mentions a local `dsbot/` path is the CLI's own work: it
  // counts, shows what the member does, and starts the grace.
  host.rt.noteLocalAgentEvent('gb', { type: 'activity', text: '▸ ls /home/user/dsbot/work' })
  const state = (await host.call('state', {})).value
  assert.equal(host.rt.liveOf('gb').toolCount, 1)
  assert.deepEqual([state.activity.b, state.work.bots.b.tool, state.work.bots.b.note], ['searching', 'read', 'ls /home/user/dsbot/work'])
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['working', 'Writer']])
})

test('recorded Devin ACP team MCP sequence stays team work and starts no grace; non-team MCP counts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)

  const engine = new AcpEngine('local-devin-cli', { name: 'Devin' }, { findExecutable: () => undefined })
  const session = engine.sessionFor('gb')
  session.acpSessionId = 'acp-1'
  session.push = event => host.rt.noteLocalAgentEvent('gb', event)

  // Recorded Devin ACP shape: server identity arrives in _meta['cognition.ai/toolName']
  // before session/request_permission carries cognition.ai/permissionRule.
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp_call_tool:0#1',
      title: 'Calling message_bot from dsbot',
      rawInput: { to: 'River', message: 'ping' },
      _meta: { 'cognition.ai/toolName': 'mcp__dsbot__message_bot', 'cognition.ai/eventType': 'mcp_tool_call' },
    },
  })
  assert.equal(host.rt.liveOf('gb').toolCount ?? 0, 0)
  assert.equal(host.rt.liveOf('gb').localDoing, undefined)
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await settle(() => true)
  assert.equal(result(), undefined)

  // A non-team MCP server in the same Devin shape still counts as CLI work and starts grace.
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp_call_tool:0#2',
      title: 'Calling message_bot from github',
      rawInput: { to: 'River', message: 'ping' },
      _meta: { 'cognition.ai/toolName': 'mcp__github__message_bot', 'cognition.ai/eventType': 'mcp_tool_call' },
    },
  })
  assert.equal(host.rt.liveOf('gb').toolCount, 1)
  assert.equal(host.rt.liveOf('gb').localDoing?.note, 'Calling message_bot from github')
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['working', 'Writer']])
})

test('recorded Cursor ACP anonymous MCP placeholder defers counting until provider arrives', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start()
  t.after(host.stop)
  const result = await openTurn(t, host)

  const engine = new AcpEngine('local-cursor-cli', { name: 'Cursor' }, { findExecutable: () => undefined })
  const session = engine.sessionFor('gb')
  session.acpSessionId = 'acp-1'
  session.push = event => host.rt.noteLocalAgentEvent('gb', event)

  // Recorded Cursor ACP team MCP sequence: placeholder opens empty, then names dsbot.
  const teamCallId = 'call-1\nfc_1_0'
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call', toolCallId: teamCallId, title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} },
  })
  assert.equal(host.rt.liveOf('gb').toolCount ?? 0, 0)
  assert.equal(host.rt.liveOf('gb').localDoing, undefined)
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: teamCallId, title: 'dsbot: message_bot', rawInput: { providerIdentifier: 'dsbot', toolName: 'message_bot', args: { to: 'River', message: 'ping' } } },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: teamCallId, status: 'in_progress' },
  })
  assert.equal(host.rt.liveOf('gb').toolCount ?? 0, 0)
  assert.equal(host.rt.liveOf('gb').localDoing, undefined)
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await settle(() => true)
  assert.equal(result(), undefined)

  // Recorded Cursor ACP non-team MCP sequence: placeholder stays uncounted until github arrives.
  const otherCallId = 'call-2\nfc_2_0'
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call', toolCallId: otherCallId, title: 'MCP: tool', kind: 'other', status: 'pending', rawInput: {} },
  })
  assert.equal(host.rt.liveOf('gb').toolCount ?? 0, 0)
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: otherCallId, title: 'github: message_bot', rawInput: { providerIdentifier: 'github', toolName: 'message_bot', args: { to: 'River', message: 'ping' } } },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: otherCallId, status: 'in_progress' },
  })
  assert.equal(host.rt.liveOf('gb').toolCount, 1)
  assert.equal(host.rt.liveOf('gb').localDoing?.note, 'github: message_bot')
  t.mock.timers.tick(ROOM_WORK_GRACE_MS + 10)
  await result.wait()
  assert.deepEqual(result().replies.map(reply => [reply.kind, reply.name]), [['working', 'Writer']])
})

test('work.sessions isolates DM work from concurrent group turns, DM subagents, and archived parts with host toolSince (#1274)', async (t) => {
  const host = await start()
  t.after(host.stop)

  // 1. Group turn starts first, then DM turn starts concurrently on the same Bot.
  host.emit('gb', 'turn/start', { turn: 1 }, { time: 1_000 })
  host.emit('gb', 'tool/call', { callId: 'g1', name: 'write_file', arguments: JSON.stringify({ description: 'Write the group minutes' }) }, { time: 1_100 })
  host.emit('b', 'turn/start', { turn: 1 }, { time: 1_200 })
  host.emit('b', 'tool/call', { callId: 'd1', name: 'bash', arguments: JSON.stringify({ description: 'Run unit tests' }) }, { time: 1_300 })

  let state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.botId, 'b')
  assert.equal(state.work.sessions?.b?.roomId, undefined)
  assert.equal(state.work.sessions?.b?.since, 1_200)
  assert.equal(state.work.sessions?.b?.tool, 'bash')
  assert.equal(state.work.sessions?.b?.note, 'Run unit tests')
  assert.equal(state.work.sessions?.b?.toolSince, 1_300)
  assert.equal(state.work.sessions?.gb, undefined, 'group sessions stay in work.rooms, never work.sessions')
  assert.equal(state.work.bots.b.roomId, undefined, 'DM takes priority over group in Bot-wide summary')
  assert.equal(state.work.bots.b.tool, 'bash')
  assert.equal(state.work.rooms.r1.find(item => item.botId === 'b')?.tool, 'write_file')
  assert.equal(state.work.rooms.r1.find(item => item.botId === 'b')?.note, 'Write the group minutes')
  assert.equal(state.work.rooms.r1.find(item => item.botId === 'b')?.toolSince, 1_100)

  // 2. DM turn ends while group turn keeps running: work.sessions clears DM cleanly without leaking group work.
  host.emit('b', 'tool/result', { callId: 'd1' }, { time: 1_400 })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: 1_500 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b, undefined)
  assert.equal(state.work.bots.b.roomId, 'r1')
  assert.equal(state.work.rooms.r1.find(item => item.botId === 'b')?.tool, 'write_file')

  // 3. DM subagent running while group turn is STILL active: DM subagent must NOT be overwritten/dropped by group turn.
  host.emit('b', 'subagent/catalog', { childId: 'sub-dm-1', label: 'Audit private logs' }, { time: 1_600 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.tool, 'subagent')
  assert.equal(state.work.sessions?.b?.note, 'Audit private logs')
  assert.equal(state.work.sessions?.b?.since, 1_600)
  assert.equal(state.work.bots.b.roomId, undefined, 'DM subagent takes priority over group in Bot-wide summary')
  assert.equal(state.work.bots.b.tool, 'subagent')
  assert.equal(state.work.rooms.r1.find(item => item.botId === 'b')?.tool, 'write_file')
  host.emit('b', 'user/message', { source: { kind: 'subagent-settled', senderSessionId: 'sub-dm-1' }, content: [{ type: 'text', text: 'done' }] }, { time: 1_650 })
  host.emit('gb', 'tool/result', { callId: 'g1' }, { time: 1_700 })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: 1_750 })

  // 4. Real rollover: a turn starts on DM part `b-old` while it is current, then rollover moves
  // `b-old` into `bot.segments` -> `pastOwners` (out of `chatOwners`) while its turn is still live,
  // and `b` becomes the new current DM part. Each keeps its own `work.sessions` entry, Bot-wide
  // `work.bots` prefers the current DM part regardless of `live` map iteration order, and settled
  // background tasks / archived group segments in `pastOwners` never leak into `work.sessions`.
  host.rt.live.delete('b')
  host.rt.state.bots.b.sessionId = 'b-old'
  await host.rt.save()
  host.emit('b-old', 'turn/start', { turn: 1 }, { time: 2_000 })
  host.emit('b-old', 'tool/call', { callId: 'old-1', name: 'read_file', arguments: JSON.stringify({ description: 'Old part read' }) }, { time: 2_050 })

  // Rollover b-old -> b through real state + save() (indexSessions), plus settled task & archived group in pastOwners.
  host.rt.state.bots.b.sessionId = 'b'
  host.rt.state.bots.b.segments = [{ sessionId: 'b-old', startedAt: 900, endedAt: 1_900 }]
  host.rt.state.bots.b.tasks = [{
    id: 't-done',
    sessionId: 'b-task-old',
    status: 'done',
    segments: [{ sessionId: 'b-task-seg', startedAt: 800, endedAt: 850 }],
  }]
  host.rt.state.rooms.r1.segments = { b: [{ sessionId: 'gb-old', startedAt: 800, endedAt: 900 }] }
  await host.rt.save()
  assert.equal(host.rt.chatOwners.has('b-old'), false, 'real indexSessions keeps archived DM parts out of chatOwners')
  assert.equal(host.rt.pastOwners.get('b-old')?.botId, 'b', 'real indexSessions indexes archived DM parts in pastOwners')
  assert.equal(host.rt.pastOwners.get('b-task-old')?.botId, 'b')
  assert.equal(host.rt.pastOwners.get('b-task-seg')?.botId, 'b')
  assert.equal(host.rt.pastOwners.get('gb-old')?.roomId, 'r1')

  // Simulate still-winding live entries on settled task / archived group sessions too.
  host.rt.live.set('b-task-old', { turn: 1, since: 2_010, calls: new Map([['task-1', { name: 'bash', args: JSON.stringify({ description: 'Settled task noise' }), since: 2_020 }]]) })
  host.rt.live.set('b-task-seg', { turn: 1, since: 2_015, calls: new Map() })
  host.rt.live.set('gb-old', { turn: 1, since: 2_018, calls: new Map() })

  // Mid-turn DM rollover window (b-old moved to pastOwners with switched: true while switch job is active and b has not started yet):
  // activityView must report `activity.b === 'thinking'` (matching work.bots.b.switching) and never leak `activity['b-old']`.
  const origSwitchJobs = host.rt.switchJobs
  host.rt.live.get('b-old').switched = true
  host.rt.switchJobs = () => [{ botId: 'b', sessionId: 'b-old', since: 2_005, folder: true }]
  try {
    state = (await host.call('state', {})).value
    assert.equal(state.activity.b, 'thinking', 'mid-turn DM rollover keeps activity[botId] as thinking')
    assert.equal(state.activity['b-old'], undefined, 'archived DM part id must never leak as a top-level activity key')
    assert.equal(state.work.bots.b?.switching, true)
  } finally {
    host.rt.live.get('b-old').switched = false
    host.rt.switchJobs = origSwitchJobs
  }

  // Order A: archived part `b-old` precedes current part `b` in `live` map.
  host.emit('b', 'turn/start', { turn: 2 }, { time: 2_000 })
  host.emit('b', 'tool/call', { callId: 'cur-1', name: 'edit_file', arguments: JSON.stringify({ file_path: 'src/turns.js' }) }, { time: 2_100 })
  const liveOrderA = [...host.rt.live.keys()]
  assert.ok(liveOrderA.indexOf('b-old') < liveOrderA.indexOf('b'), 'archived part must precede current part in live map for order-independence check')

  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.tool, 'edit_file')
  assert.equal(state.work.sessions?.b?.target, 'turns.js')
  assert.equal(state.work.sessions?.b?.toolSince, 2_100)
  assert.equal(state.work.sessions?.['b-old']?.botId, 'b')
  assert.equal(state.work.sessions?.['b-old']?.tool, 'read_file')
  assert.equal(state.work.sessions?.['b-old']?.note, 'Old part read')
  assert.equal(state.work.sessions?.['b-old']?.toolSince, 2_050)
  assert.equal(state.work.sessions?.['b-task-old'], undefined, 'settled background tasks in pastOwners must not project into work.sessions')
  assert.equal(state.work.sessions?.['b-task-seg'], undefined, 'settled background task segments in pastOwners must not project into work.sessions')
  assert.equal(state.work.sessions?.['gb-old'], undefined, 'archived group segments in pastOwners must not project into work.sessions')
  assert.equal(state.work.bots.b.tool, 'edit_file', 'current DM part wins over archived DM part even when archived part appears earlier in live map')

  // Order B: current part `b` precedes archived part `b-old` in `live` map.
  const oldLive = host.rt.live.get('b-old')
  host.rt.live.delete('b-old')
  host.rt.live.set('b-old', oldLive)
  const liveOrderB = [...host.rt.live.keys()]
  assert.ok(liveOrderB.indexOf('b') < liveOrderB.indexOf('b-old'), 'current part precedes archived part in reverse-order check')
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.['b-old']?.tool, 'read_file')
  assert.equal(state.work.bots.b.tool, 'edit_file', 'current DM part still wins when archived part appears later in live map')

  // Clean up synthetic settled-task / archived-group live entries before section 5.
  host.rt.live.delete('b-task-old')
  host.rt.live.delete('b-task-seg')
  host.rt.live.delete('gb-old')

  // 5. Real DSH tool/result ({ message: { toolCallId } } without top-level callId) clears active tool & toolSince
  // while the turn is still running; replacement tool/result records leave active calls untouched.
  host.emit('b', 'tool/result', { message: { toolCallId: 'cur-1', role: 'tool', content: [{ type: 'text', text: 'patched' }] } }, { time: 2_250, surfaceOp: { op: 'replace' } })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.tool, 'edit_file', 'surfaceOp replace must not clear an active tool call')
  assert.equal(host.rt.liveOf('b').calls?.size, 1)

  host.emit('b', 'tool/result', { message: { toolCallId: 'cur-1', role: 'tool', content: [{ type: 'text', text: 'patched' }] } }, { time: 2_300 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.tool, undefined, 'real DSH tool/result clears tool while turn is still open')
  assert.equal(state.work.sessions?.b?.toolSince, undefined, 'real DSH tool/result clears toolSince while turn is still open')
  assert.equal(host.rt.liveOf('b').calls?.size, 0, 'real DSH tool/result removes call from entry.calls')
  assert.equal(state.activity.b, 'thinking')

  // Also verify message.source.callId fallback and overlapping tool calls falling back to the remaining active call & toolSince.
  host.emit('b', 'tool/call', { callId: 'cur-2', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/a.js' }) }, { time: 2_320 })
  host.emit('b', 'tool/call', { callId: 'cur-3', name: 'bash', arguments: JSON.stringify({ description: 'Check lint' }) }, { time: 2_330 })
  assert.equal(host.rt.liveOf('b').calls?.size, 2)
  state = (await host.call('state', {})).value
  assert.deepEqual(state.work.sessions?.b, {
    botId: 'b',
    since: 2_000,
    tool: 'bash',
    toolSince: 2_330,
    note: 'Check lint',
  }, 'sessionWorkView exposes exact live DM turn fields without dead keys')

  host.emit('b', 'tool/result', { message: { toolCallId: 'cur-3', role: 'tool', content: [{ type: 'text', text: 'clean' }] } }, { time: 2_335 })
  state = (await host.call('state', {})).value
  assert.deepEqual(state.work.sessions?.b, {
    botId: 'b',
    since: 2_000,
    tool: 'read_file',
    toolSince: 2_320,
    target: 'a.js',
  }, 'finishing newer overlapping tool call restores earlier active call and its toolSince')

  host.emit('b', 'tool/result', { message: { source: { callId: 'cur-2' }, role: 'tool', content: [{ type: 'text', text: 'done' }] } }, { time: 2_340 })
  state = (await host.call('state', {})).value
  assert.deepEqual(state.work.sessions?.b, { botId: 'b', since: 2_000 })
  assert.equal(host.rt.liveOf('b').calls?.size, 0)

  // 6. Local CLI `status` description refreshes keep their original toolSince (#3958, even across a mid-turn steer),
  // while a fresh `activity` execution (even with identical text) or a waiting-phase switch advances toolSince > steeredAt.
  host.emit('b', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] }, { time: 2_350 })
  host.rt.noteLocalAgentEvent('b', { type: 'status', text: '▸ Run npm test', time: 2_400 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.toolSince, 2_400)
  host.rt.noteLocalAgentEvent('b', { type: 'status', text: '▸ Run npm test', time: 2_450 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.toolSince, 2_400, 'identical local status heartbeat preserves its first host timestamp')

  // Mid-turn steer commits at t = 2_500.
  host.emit('b', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'steer' }] }, { time: 2_500 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.steered?.b, 2_500)

  // A follow-up status description refresh after steer must stay pinned to pre-steer toolSince (<= steeredAt).
  host.rt.noteLocalAgentEvent('b', { type: 'status', text: '▸ Run npm test --reporter=spec', time: 2_550 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.note, 'Run npm test --reporter=spec')
  assert.equal(state.work.sessions?.b?.toolSince, 2_400, 'post-steer status refresh keeps running call toolSince and cannot defeat steeredAt')

  // A fresh `activity` tool execution with the SAME text after steer advances toolSince > steeredAt.
  host.rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Run npm test', time: 2_600 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.toolSince, 2_600, 'fresh post-steer activity with identical text advances toolSince past steeredAt')

  // Switching into the waiting phase restarts toolSince; subsequent waiting refreshes keep that start time.
  host.rt.noteLocalAgentEvent('b', { type: 'status', text: 'Waiting on subagent · Probe', waiting: true, time: 2_650 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.waiting, true)
  assert.equal(state.work.sessions?.b?.toolSince, 2_650, 'waiting-phase transition advances toolSince')
  host.rt.noteLocalAgentEvent('b', { type: 'status', text: 'Waiting on 2 subagents', waiting: true, time: 2_680 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.note, 'Waiting on 2 subagents')
  assert.equal(state.work.sessions?.b?.toolSince, 2_650, 'subsequent waiting status refresh preserves waiting phase toolSince')

  host.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } }, { time: 2_700 })
  host.emit('b-old', 'turn/end', { turn: 2, reason: { kind: 'completed' } }, { time: 2_700 })
})

test('switchJobs filters background task switches and preserves active fresh-part live turns (#1274)', async (t) => {
  const host = await start()
  t.after(host.stop)
  const origSwitchJobs = host.rt.switchJobs
  t.after(() => { host.rt.switchJobs = origSwitchJobs })

  // 1. Background task switch while foreground DM is idle must NOT pollute work.sessions, work.bots, or activity.
  host.rt.chatOwners.set('b-task-1', 'b')
  host.rt.taskOwners.set('b-task-1', { botId: 'b', taskId: 't1' })
  host.rt.switchJobs = () => [
    { botId: 'b', sessionId: 'b-task-1', task: true, folder: true, since: 3_000 },
  ]
  let state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b, undefined, 'idle DM session must not show task switch')
  assert.equal(state.work.sessions?.['b-task-1'], undefined, 'task session must not enter work.sessions')
  assert.equal(state.work.bots?.b, undefined, 'idle Bot summary must not show task switch')
  assert.equal(state.activity?.b, undefined, 'idle Bot activity must not show task switch')

  // Also test when job.task is absent (legacy/mock) and taskOwners has sessionId or job.next.
  host.rt.taskOwners.delete('b-task-1')
  host.rt.taskOwners.set('b-task-2', { botId: 'b', taskId: 't1' })
  host.rt.switchJobs = () => [
    { botId: 'b', sessionId: 'b-task-1', next: 'b-task-2', folder: true, since: 3_050 },
  ]
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b, undefined)
  assert.equal(state.work.sessions?.['b-task-2'], undefined)
  assert.equal(state.work.bots?.b, undefined)

  // 2. Background task switch while foreground DM is actively running a tool must NOT clobber foreground DM.
  host.emit('b', 'turn/start', { turn: 1 }, { time: 3_100 })
  host.emit('b', 'tool/call', { callId: 'fg-1', name: 'bash', arguments: JSON.stringify({ description: 'Run build' }) }, { time: 3_150 })
  host.rt.switchJobs = () => [
    { botId: 'b', sessionId: 'b-task-1', next: 'b-task-2', task: true, folder: true, since: 3_200 },
  ]
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.b?.tool, 'bash')
  assert.equal(state.work.sessions?.b?.toolSince, 3_150)
  assert.equal(state.work.sessions?.b?.switching, undefined)
  assert.equal(state.work.bots?.b?.tool, 'bash')
  assert.equal(state.work.bots?.b?.switching, undefined)
  assert.equal(state.activity?.b, 'working')

  // 3. Mid-turn foreground folder switch (`entry.switched = true` before turn/end) surfaces switching on job.sessionId.
  host.rt.liveOf('b').switched = true
  host.rt.switchJobs = () => [
    { botId: 'b', sessionId: 'b', task: false, folder: true, since: 3_250 },
  ]
  state = (await host.call('state', {})).value
  assert.equal(state.work.turns?.b, 3_100)
  assert.equal(state.work.sessions?.b?.switching, true)
  assert.equal(state.work.sessions?.b?.folder, true)
  assert.equal(state.work.sessions?.b?.since, 3_250)
  assert.equal(state.work.bots?.b?.switching, true)
  assert.equal(state.work.bots?.b?.folder, true)

  // End old part's turn as publishMove moves Bot to fresh part `b-part-2`.
  host.emit('b', 'tool/result', { message: { toolCallId: 'fg-1', role: 'tool', content: [] } }, { time: 3_280 })
  host.emit('b', 'turn/end', { turn: 1, reason: { kind: 'cancelled' } }, { time: 3_290 })

  // 4. Foreground DM switch job still finishing cleanup after fresh part starts a live turn with a tool:
  // work.sessions[freshId] and work.bots[botId] must keep the fresh part's live tool/toolSince!
  host.rt.botOf('b').sessionId = 'b-part-2'
  host.rt.chatOwners.set('b-part-2', 'b')
  host.emit('b-part-2', 'turn/start', { turn: 1 }, { time: 3_300 })
  host.emit('b-part-2', 'tool/call', { callId: 'fresh-1', name: 'edit_file', arguments: JSON.stringify({ file_path: 'src/app.js' }) }, { time: 3_350 })
  state = (await host.call('state', {})).value
  assert.equal(state.work.sessions?.['b-part-2']?.tool, 'edit_file', 'finishing switch must not overwrite fresh part live turn')
  assert.equal(state.work.sessions?.['b-part-2']?.toolSince, 3_350)
  assert.equal(state.work.sessions?.['b-part-2']?.switching, undefined)
  assert.equal(state.work.bots?.b?.tool, 'edit_file', 'finishing switch must not overwrite fresh part in work.bots')
  assert.equal(state.work.bots?.b?.switching, undefined)
  assert.equal(state.activity?.b, 'working', 'finishing switch must not downgrade fresh part activity to thinking')

  host.emit('b-part-2', 'tool/result', { message: { toolCallId: 'fresh-1', role: 'tool', content: [] } }, { time: 3_400 })
  host.emit('b-part-2', 'turn/end', { turn: 1, reason: { kind: 'completed' } }, { time: 3_410 })
})

test('readOnlyLiveOverlay populates work.sessions only for foreground DM works and excludes task/room_work (#1274)', async (t) => {
  const host = await start()
  t.after(host.stop)
  const origReadOnly = host.rt.readOnly
  const origExistingCoordDb = host.rt.existingCoordDb
  t.after(() => {
    host.rt.readOnly = origReadOnly
    host.rt.existingCoordDb = origExistingCoordDb
  })

  host.rt.readOnly = () => 'The team is open in another window'
  host.rt.existingCoordDb = () => ({
    listWorks: ({ activeOnly, kind } = {}) => {
      if (kind === 'task') return []
      if (!activeOnly) return []
      return [
        { workId: 'fg:a', kind: 'foreground', status: 'running', botId: 'a', sessionId: 'a', roomId: null, apiRunId: null, originKind: 'user', claimedAt: 5_000, startedAt: 4_900, updatedAt: 5_050 },
        { workId: 'task:t1', kind: 'task', status: 'running', botId: 'b', sessionId: 'b-task-1', roomId: null, apiRunId: null, originKind: 'bot', claimedAt: 5_100, startedAt: 5_100, updatedAt: 5_100, meta: { taskId: 't1' } },
        { workId: 'rw:1', kind: 'room_work', status: 'running', botId: 'b', sessionId: 'gb', roomId: 'r1', apiRunId: null, originKind: 'group', claimedAt: 5_200, startedAt: 5_200, updatedAt: 5_200 },
        { workId: 'rw:2', kind: 'room_work', status: 'running', botId: 'b', sessionId: 'b', roomId: null, apiRunId: null, originKind: 'group', claimedAt: 5_300, startedAt: 5_300, updatedAt: 5_300 },
      ]
    },
    listWaits: () => [],
  })

  const state = (await host.call('state', {})).value
  assert.deepEqual(state.work.sessions?.a, { botId: 'a', since: 5_000 }, 'foreground DM work populates work.sessions')
  assert.equal(state.work.sessions?.['b-task-1'], undefined, 'task work must be excluded from work.sessions')
  assert.equal(state.work.sessions?.gb, undefined, 'room_work with roomId must be excluded from work.sessions')
  assert.equal(state.work.sessions?.b, undefined, 'room_work even with null roomId must be excluded from work.sessions')
})
