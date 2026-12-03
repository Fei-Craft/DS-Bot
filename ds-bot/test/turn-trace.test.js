import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install } from '../src/host/turn-trace.js'

test('execution trace correlates inputs, requests, tool results and work without logging payloads or changing dispatch', async t => {
  const home = await mkdtemp(join(tmpdir(), 'turn-trace-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const hooks = new Map()
  let cleanup, settle
  const rt = { home, config: {}, ctx: { on: (name, fn) => hooks.set(name, fn), effect: fn => { cleanup = fn() } }, isBotSession: () => true, onWorkSettled: fn => { settle = fn } }
  install(rt)
  const secret = 'PRIVATE-CANARY'
  const emit = (type, data) => hooks.get('session/event')({ id: secret }, { type, data })
  const message = { id: secret + '-message', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: secret }] }
  emit('turn/start', { turn: 12 })
  emit('user/message', message)
  emit('step/start', { step: 1 })
  const options = { sessionId: secret, messages: [message], tools: [{ name: 'delegate_work' }, { name: secret }], toolChoice: 'auto' }
  const original = structuredClone(options)
  let forwards = 0
  assert.equal(hooks.get('llm/stream')(options, () => ++forwards), 1)
  assert.deepEqual(options, original)
  emit('assistant/message', { message: { content: [{ type: 'tool-call', id: secret, arguments: secret }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] })
  emit('tool/call', { name: 'delegate_work', callId: secret, arguments: secret })
  emit('tool/result', { message: { toolCallId: secret, content: secret, isError: true } })
  emit('step/start', { step: 2 })
  emit('assistant/message', { step: 2 })
  emit('step/start', { step: 3 })
  hooks.get('llm/stream')(options, () => ++forwards)
  emit('assistant/message', { step: 2 })
  emit('assistant/message', { step: 3 })
  emit('llm/retry-started', { step: 3 })
  emit('assistant/message', { step: 3 })
  emit('turn/end', { reason: { kind: 'completed' } })
  settle({ work: { sessionId: secret, workId: secret, workRef: 'W102' }, outcome: 'done' })
  await cleanup()
  const raw = await readFile(join(home, 'logs/turn-trace.jsonl'), 'utf8')
  assert.ok(!raw.includes(secret))
  const [input, request, response, call, result, missing, next, late, matched, retry, end, work] = raw.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(input.message, request.userMessage)
  assert.equal(request.userIndex, 0)
  assert.equal(request.delegateAvailable, true)
  assert.equal(response.finish, 'tool-calls')
  assert.equal(response.request, request.request)
  assert.equal(response.requestObserved, true)
  for (const row of [missing, late, retry]) {
    assert.equal(row.requestObserved, false)
    assert.equal(row.request, undefined)
  }
  assert.equal(late.step, 2)
  assert.equal(next.request, request.request + 1)
  assert.equal(matched.request, next.request)
  assert.equal(call.call, result.call)
  assert.equal(result.failed, true)
  assert.equal(end.reason, 'completed')
  assert.equal(work.ref, 'W102')
  assert.equal(work.session, request.session)
})
