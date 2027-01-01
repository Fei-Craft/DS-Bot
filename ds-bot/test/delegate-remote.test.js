// Remote delegate providers: a native host plugin registers a provider backed by an
// in-process HTTP/SSE stub remote API. Tests cover list_bots visibility, async W# receipts,
// terminal-only result delivery, waiting_human pause/resume, cancellation (cancel_work,
// waiting cancel, stop_bot, parent cascade), restart recovery (resume vs never-started) and
// error mapping - all without creating local Bots or running local model turns.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime, defineBotPlugin } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), label)
}

const TARGET = { serverId: 'stub-server', remoteBotId: 'remote-bot-1', name: 'Remote · HP-G840 昇腾专家' }

function startRemoteStub() {
  const calls = { messages: [], events: [], cancels: [] }
  const runs = new Map()
  let nextRun = 0
  const emit = (run, event, data) => {
    const seq = run.events.length + 1
    const frame = `id: ${run.runId}:${seq}\nevent: ${event}\ndata: ${JSON.stringify({ runId: run.runId, ...data })}\n\n`
    const terminal = event === 'run.completed' || event === 'run.failed' || event === 'run.stopped'
    run.events.push({ seq, event, frame, terminal })
    for (const response of [...run.subscribers]) {
      try { response.write(frame) } catch { /* subscriber went away */ }
    }
    if (terminal) {
      run.finished = true
      for (const response of [...run.subscribers]) {
        try { response.end() } catch { /* ignore */ }
      }
      run.subscribers.clear()
    }
  }
  const subscribe = (run, response) => {
    run.subscribers.add(response)
    response.on('close', () => { run.subscribers.delete(response) })
  }
  const complete = run => {
    const reply = `PONG remote: ${run.text}`
    emit(run, 'delta', { text: reply.slice(0, 8) })
    emit(run, 'run.completed', {
      status: 'completed',
      output: { text: reply },
      usage: { inputTokens: 4, outputTokens: 3 },
    })
  }
  const scheduleMode = run => {
    if (run.text.includes('[human]')) {
      setTimeout(() => {
        if (!run.finished) {
          emit(run, 'human.required', {
            pendingAction: { kind: 'approval', actionId: 'act_1', summary: 'Approve simulated action?', tool: 'pwsh', reason: 'simulated' },
          })
        }
      }, 5)
    } else if (run.text.includes('[fail]')) {
      setTimeout(() => { if (!run.finished) emit(run, 'run.failed', { status: 'failed', error: { code: 'run/failed', message: 'simulated remote failure' } }) }, 20)
    } else if (run.text.includes('[stop]')) {
      setTimeout(() => { if (!run.finished) emit(run, 'run.stopped', { status: 'stopped', output: { text: '' } }) }, 20)
    } else if (run.text.includes('[drop]')) {
      setTimeout(() => {
        for (const response of [...run.subscribers]) { try { response.end() } catch { /* ignore */ } }
        run.subscribers.clear()
      }, 15)
    } else if (run.text.includes('[hold]') || run.text.includes('[human]')) {
      // Released by the test through stub.release()/stub.resumeRun().
    } else if (run.text.includes('[slow]')) {
      run.timer = setTimeout(() => { if (!run.finished) complete(run) }, 3000)
    } else {
      setTimeout(() => { if (!run.finished) emit(run, 'delta', { text: 'PONG ' }) }, 10)
      setTimeout(() => { if (!run.finished) emit(run, 'run.completed', { status: 'completed', output: { text: `PONG remote: ${run.text}` }, usage: { inputTokens: 4, outputTokens: 3 } }) }, 25)
    }
  }
  const server = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      let body = {}
      try { body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch { body = {} }
      const path = (req.url ?? '').split('?')[0]
      const parts = path.split('/').filter(Boolean)

      if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'bots' && parts[3] === 'messages') {
        const botId = parts[2]
        calls.messages.push({
          botId,
          text: body.text,
          stream: body.stream === true,
          auth: req.headers.authorization,
          idempotencyKey: req.headers['idempotency-key'],
        })
        if (String(body.text ?? '').includes('[500]')) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'api/internal-error', message: 'simulated remote 500' } }))
          return
        }
        const runId = `run_${String(++nextRun).padStart(3, '0')}`
        const run = {
          runId,
          botId,
          text: String(body.text ?? ''),
          finished: false,
          events: [],
          subscribers: new Set(),
          timer: undefined,
        }
        runs.set(runId, run)
        if (body.stream === true) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
          subscribe(run, res)
          const start = () => {
            if (run.finished) return
            emit(run, 'run.started', { runId, sessionId: `remote-session-${botId}` })
            scheduleMode(run)
          }
          if (run.text.includes('[delaystart]')) run.startTimer = setTimeout(start, 300)
          else start()
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ runId }))
          scheduleMode(run)
        }
        return
      }

      if (req.method === 'GET' && parts[0] === 'v1' && parts[1] === 'runs' && parts[3] === 'events') {
        const runId = parts[2]
        const lastEventId = req.headers['last-event-id'] ?? null
        calls.events.push({ runId, lastEventId })
        const run = runs.get(runId)
        if (run === undefined) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'run not found' }))
          return
        }
        const at = typeof lastEventId === 'string' ? lastEventId.lastIndexOf(':') : -1
        const lastSeq = at === -1 ? 0 : Number(lastEventId.slice(at + 1)) || 0
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
        for (const event of run.events) {
          if (event.seq > lastSeq) res.write(event.frame)
        }
        if (run.finished) {
          res.end()
          return
        }
        subscribe(run, res)
        return
      }

      if (req.method === 'POST' && parts[0] === 'v1' && parts[1] === 'runs' && parts[3] === 'cancel') {
        const runId = parts[2]
        calls.cancels.push({ runId, auth: req.headers.authorization })
        const run = runs.get(runId)
        if (run !== undefined && !run.finished) {
          if (run.timer !== undefined) clearTimeout(run.timer)
          emit(run, 'run.stopped', { status: 'stopped', output: { text: '' } })
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: `no stub route for ${req.method} ${path}` }))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      const runOf = runId => runs.get(runId)
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        calls,
        runs,
        eventsOf: runId => runOf(runId)?.events ?? [],
        release: runId => {
          const run = runOf(runId)
          if (run === undefined || run.finished) return false
          complete(run)
          return true
        },
        resumeRun: runId => {
          const run = runOf(runId)
          if (run === undefined || run.finished) return false
          emit(run, 'run.resumed', { status: 'running' })
          complete(run)
          return true
        },
        close: () => new Promise(done => {
          try { server.closeAllConnections?.() } catch { /* ignore */ }
          server.close(() => done())
        }),
      })
    })
  })
}

function createProvider(baseUrl, providerCalls) {
  const streams = new Map()
  const progressByWork = new Map()
  let disposed = false
  const decoder = new TextDecoder()
  const parseFrame = raw => {
    let event = 'message'
    let id
    let data = ''
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('id:')) id = line.slice(3).trim()
      else if (line.startsWith('data:')) data += line.slice(5).trim()
    }
    return { event, id, data: data === '' ? undefined : JSON.parse(data) }
  }
  const nextFrame = async state => {
    for (;;) {
      const at = state.buffer.indexOf('\n\n')
      if (at !== -1) {
        const raw = state.buffer.slice(0, at)
        state.buffer = state.buffer.slice(at + 2)
        if (raw.trim() !== '') return parseFrame(raw)
        continue
      }
      const { value, done } = await state.reader.read()
      if (done) return undefined
      state.buffer += decoder.decode(value, { stream: true })
    }
  }
  const handleFrame = (frame, onEvent) => {
    if (frame.event === 'delta') {
      onEvent?.({ state: 'running', delta: frame.data?.text ?? '' })
      return undefined
    }
    if (frame.event === 'run.resumed') {
      onEvent?.({ state: 'running', lastEventId: frame.id })
      return undefined
    }
    if (frame.event === 'human.required' || frame.event === 'run.needs_verification') {
      onEvent?.({ state: 'waiting', pendingAction: frame.data?.pendingAction, lastEventId: frame.id })
      return undefined
    }
    if (frame.event === 'run.completed') {
      return { status: 'done', replyText: frame.data?.output?.text ?? '', usage: frame.data?.usage, lastEventId: frame.id }
    }
    if (frame.event === 'run.failed') {
      return { status: 'failed', replyText: frame.data?.output?.text ?? '', error: frame.data?.error, lastEventId: frame.id }
    }
    if (frame.event === 'run.stopped') {
      return { status: 'stopped', replyText: frame.data?.output?.text ?? '', lastEventId: frame.id }
    }
    return undefined
  }
  const openRead = response => {
    if (!response.body) throw new Error('SSE response has no body')
    return { reader: response.body.getReader(), buffer: '' }
  }
  return {
    listTargets() { return [{ ...TARGET }] },
    resolve(name) {
      return (name === TARGET.name || name === TARGET.remoteBotId || name === TARGET.serverId) ? { ...TARGET } : undefined
    },
    async submit({ workId, target, text }) {
      if (disposed) throw new Error('provider disposed')
      providerCalls.submits.push({ workId, target, text })
      const response = await fetch(`${baseUrl}/v1/bots/${target.remoteBotId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: 'Bearer stub-test-token',
          'Idempotency-Key': `remote-work:${workId}`,
        },
        body: JSON.stringify({ text, stream: true }),
      })
      if (!response.ok) {
        let message = `remote POST returned ${response.status}`
        try {
          const payload = await response.json()
          if (typeof payload?.error?.message === 'string') message = payload.error.message
        } catch { /* non-JSON error body */ }
        throw Object.assign(new Error(message), { code: `remote/http_${response.status}` })
      }
      const state = openRead(response)
      for (;;) {
        const frame = await nextFrame(state)
        if (frame === undefined) throw new Error('SSE ended before run.started')
        if (frame.event === 'run.started') {
          state.startedId = frame.id
          const runId = frame.data?.runId
          if (typeof runId !== 'string' || runId === '') throw new Error('run.started lacked runId')
          streams.set(workId, state)
          return { runId }
        }
      }
    },
    async watch({ workId, runId, resume, lastEventId, onEvent }) {
      providerCalls.watches.push({ workId, runId, resume: resume === true, lastEventId })
      if (disposed) throw new Error('provider disposed')
      if (typeof onEvent === 'function') progressByWork.set(workId, onEvent)
      let state
      if (resume === true) {
        if (typeof runId !== 'string' || runId === '') throw new Error('cannot resume without runId')
        const headers = { Accept: 'text/event-stream', Authorization: 'Bearer stub-test-token' }
        if (typeof lastEventId === 'string' && lastEventId !== '') headers['Last-Event-ID'] = lastEventId
        const response = await fetch(`${baseUrl}/v1/runs/${runId}/events`, { method: 'GET', headers })
        if (!response.ok) throw new Error(`remote GET events returned ${response.status}`)
        state = openRead(response)
        streams.set(workId, state)
      } else {
        state = streams.get(workId)
        if (state === undefined) throw new Error('no live SSE stream for work')
        if (typeof state.startedId === 'string') {
          onEvent?.({ state: 'running', lastEventId: state.startedId, checkpoint: true })
        }
      }
      for (;;) {
        const frame = await nextFrame(state)
        if (frame === undefined) throw new Error('SSE ended before a terminal event')
        const terminal = handleFrame(frame, onEvent)
        if (terminal !== undefined) return terminal
      }
    },
    async cancel({ workId, runId, reason }) {
      providerCalls.cancels.push({ workId, runId, reason })
      if (typeof runId !== 'string' || runId === '') return
      const response = await fetch(`${baseUrl}/v1/runs/${runId}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer stub-test-token' },
        body: JSON.stringify({ reason }),
      })
      if (!response.ok) throw new Error(`remote cancel returned ${response.status}`)
    },
    emitProgress(workId, event) {
      progressByWork.get(workId)?.(event)
    },
    dispose() {
      disposed = true
      for (const state of streams.values()) {
        try { state.reader?.cancel?.().catch?.(() => {}) } catch { /* ignore */ }
      }
    },
  }
}

async function createRig(t, providerCalls, baseUrl, { home: givenHome } = {}) {
  const ownsHome = givenHome === undefined
  const home = givenHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-remote-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  if (!existsSync(join(home, 'state.json'))) {
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'dm-a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      works: {},
      questions: {},
      prefs: {},
      revision: 0,
    }))
  }
  const ctx = fakeContext()
  const agents = new Map()
  let seqId = 0
  const makeAgent = (id, title = '') => {
    const events = []
    const calls = []
    const session = {
      id,
      title,
      get seq() { return events.length },
      events,
      header: { cwd: workDir },
      requestHeader: () => ({ cwd: workDir, config: { provider: 'mock', model: 'mock-1' } }),
      snapshotEvents: () => [...events],
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      locate(msgId) {
        for (const [target, list] of [['next-turn', this.nextTurn], ['next-step', this.nextStep]]) {
          const index = list.findIndex(item => item?.id === msgId)
          if (index !== -1) return { target, index }
        }
        return undefined
      },
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      calls,
      inbox,
      send(msg, target = 'next-turn') {
        calls.push(['followup', msg])
        inbox.append(target, msg)
      },
      followup(msg) {
        calls.push(['followup', msg])
        inbox.append('next-turn', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer(msg) {
        calls.push(['steer', msg])
        inbox.append('next-step', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject(msg) {
        calls.push(['inject', msg])
        inbox.append('next-step', msg)
      },
      cancel(cause) { calls.push(['cancel', cause]) },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }
  for (const sid of ['dm-a', 'dm-b']) makeAgent(sid)
  Object.assign(ctx, {
    get: name => (name === 'agents' ? agents : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ title }) => {
        const sessionId = `ses-${++seqId}`
        makeAgent(sessionId, title)
        return { sessionId }
      },
      fork: async () => {
        const sessionId = `fork-ses-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  ctx.connection.fetch.register = () => () => {}

  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline in test') } })
  await rt.load()
  const listBotsBare = await rt.teamTools.find(item => item.name === 'list_bots').execute({}, {
    agent: agents.get('dm-b'), callId: 'call-list-bare', name: 'list_bots', signal: AbortSignal.timeout(10_000),
  })
  assert.equal(listBotsBare.includes('远程 ·'), false, 'no remote targets before a provider registers')

  let provider = createProvider(baseUrl, providerCalls)
  let mounted = false
  let unregister = null
  const mountPlugin = async () => {
    const current = createProvider(baseUrl, providerCalls)
    provider = current
    mounted = true
    unregister = rt.plugins.registerNative(defineBotPlugin({
      id: 'ext:remote-delegate',
      name: 'Remote Delegate',
      category: 'tools',
      mount(host) {
        host.registerDelegateProvider(current)
        host.onDispose(() => { try { current.dispose?.() } catch { /* ignore */ } })
      },
    }))
    await rt.reconcilePlugins()
  }
  const unmountPlugin = async () => {
    try { unregister?.() } catch { /* ignore */ }
    unregister = null
    mounted = false
    await rt.reconcilePlugins()
  }
  await mountPlugin()

  const delegate = (args, fromSessionId = 'dm-a', callId = 'call-1') => {
    const fn = rt.teamTools.find(item => item.name === 'delegate_work')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId, name: 'delegate_work', signal: AbortSignal.timeout(10_000) })
  }
  const cancelWorkTool = (args, fromSessionId = 'dm-a', callId = 'call-cancel') => {
    const fn = rt.teamTools.find(item => item.name === 'cancel_work')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId, name: 'cancel_work', signal: AbortSignal.timeout(10_000) })
  }
  const listBots = (args = {}, fromSessionId = 'dm-a', callId = 'call-list') => {
    const fn = rt.teamTools.find(item => item.name === 'list_bots')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId, name: 'list_bots', signal: AbortSignal.timeout(10_000) })
  }
  const stopBotTool = (args, fromSessionId = 'dm-a', callId = 'call-stop') => {
    const fn = rt.teamTools.find(item => item.name === 'stop_bot')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId, name: 'stop_bot', signal: AbortSignal.timeout(10_000) })
  }
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    try { unregister() } catch { /* ignore */ }
    await ctx.dispose()
    try { rt.coordDb?.close?.() } catch { /* ignore */ }
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
  t.after(stop)

  return {
    home, rt, agents, delegate, cancelWorkTool, listBots, listBotsBare, stopBotTool, stop,
    mountPlugin, unmountPlugin,
    get mounted() { return mounted },
    get provider() { return provider },
  }
}

const remoteWorkOf = (rig, workId) => rig.rt.coordDb.listWorks({ limit: 100 }).find(work => work.executionKind === 'remote' && (workId === undefined || work.workId === workId))
const hasResultInbox = (rig, workId, needle) => rig.rt.coordDb.listInbox(workId, { includeNotes: false })
  .some(msg => msg.kind === 'result' && (needle === undefined || String(msg.bodyPreview ?? '').includes(needle)))

test('remote delegate provider: list_bots shows the remote target and is unchanged without a provider', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  assert.equal(rig.mounted, true, 'native host plugin mounted')

  const targets = await rig.rt.listDelegateTargets()
  assert.equal(targets.length, 1)
  assert.deepEqual(
    { id: targets[0].id, name: targets[0].name, providerId: targets[0].providerId },
    { id: 'remote:stub-server:remote-bot-1', name: TARGET.name, providerId: 'ext:remote-delegate' },
  )

  const listed = await rig.listBots({}, 'dm-b')
  assert.match(listed, /^Bots:\n/m)
  assert.match(listed, /- Chief \(/)
  assert.match(listed, /- Writer \(/)
  assert.ok(listed.includes(`- 远程 · ${TARGET.name} @ stub-server`), `list_bots lists the remote target: ${listed}`)
  assert.ok(listed.includes('provider ext:remote-delegate'))
  assert.equal(
    listed.split('\n').filter(line => !line.includes('远程 ·')).join('\n'),
    rig.listBotsBare,
    'with no remote provider list_bots is byte-for-byte unchanged; local Bot lines keep their order',
  )
  const remoteOnly = await rig.listBots({ bot: TARGET.name }, 'dm-b')
  assert.match(remoteOnly.split('\n')[1], new RegExp(`^- 远程 · ${TARGET.name} @ stub-server \\(remote delegate target; provider ext:remote-delegate\\)$`))
  assert.match(remoteOnly, /remote Bot and is in no local group chat/)
  const writerOnly = await rig.listBots({ bot: 'Writer' }, 'dm-b')
  assert.match(writerOnly, /- Writer \(/)
  assert.equal(writerOnly.includes('远程 ·'), false, 'filtering to a local Bot omits remote targets as before')
  assert.equal(JSON.stringify(rig.rt.state.bots).includes('remote:stub-server'), false, 'remote targets never enter the local roster')
})

test('delegate_work returns a W# receipt immediately and settles it done from the remote terminal event', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  const botsBefore = Object.keys(rig.rt.state.bots).sort()
  const writerCallsBefore = rig.agents.get('dm-b').calls.length
  const startedAt = Date.now()
  const receipt = await rig.delegate({ to: TARGET.name, goal: '[hold] PONG', deliver_to: 'me' })
  const elapsed = Date.now() - startedAt
  assert.match(receipt, /^Delegated work #W\d+ to Remote · HP-G840 昇腾专家\. Its result returns automatically/)
  assert.ok(elapsed < 1500, `delegate_work returns the W# receipt without waiting for the remote terminal event (took ${elapsed}ms)`)
  assert.equal(hasResultInbox(rig, 'fg:a'), false, 'no result has returned while the remote run is still held open')

  const work = remoteWorkOf(rig)
  assert.ok(work, 'remote work created')
  assert.equal(work.kind, 'task')
  assert.equal(work.botId, 'remote:stub-server:remote-bot-1')
  assert.equal(work.sessionId, null)
  assert.equal(work.meta.remote.providerId, 'ext:remote-delegate')
  assert.equal(work.meta.remote.remoteBotId, 'remote-bot-1')
  assert.equal(work.meta.remote.serverId, 'stub-server')
  assert.equal(work.status, 'running')
  assert.deepEqual(Object.keys(rig.rt.state.bots).sort(), botsBefore, 'no local Bot was created')
  assert.equal(rig.agents.get('dm-b').calls.length, writerCallsBefore, 'no local proxy Bot / model turn ran')

  await settle(() => typeof rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'string', 2000, 'remote run started')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running', 'work stays running while the remote run is held open')
  await rig.rt.kickScheduler?.()
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running', 'the local scheduler never claims a remote work')
  assert.equal(rig.agents.get('dm-b').calls.length, writerCallsBefore, 'no local Bot turn is triggered for remote work')
  stub.release(rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId)

  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done', 3000, 'remote work settles done')
  const done = rig.rt.coordDb.getWork(work.workId)
  assert.match(String(done.resultSummary ?? ''), /PONG remote: \[hold\] PONG/)
  assert.equal(done.meta.remote.remoteRunId, 'run_001')
  assert.equal(done.meta.remote.state, 'done')
  assert.equal(done.meta.remote.lastEventId, 'run_001:3')

  const parentInbox = rig.rt.coordDb.listInbox('fg:a', { includeNotes: false })
  const resultRow = parentInbox.find(msg => msg.kind === 'result' && String(msg.bodyPreview ?? '').includes('PONG remote: [hold] PONG'))
  assert.ok(resultRow, 'parent work receives the remote result in its inbox')
  assert.match(String(resultRow.payload?.renderedText ?? ''), /PONG remote: \[hold\] PONG/)
  await settle(() => rig.agents.get('dm-a').calls.some(([, msg]) => textOf(msg.content).includes('PONG remote: [hold] PONG')), 2000, 'caller is woken with the result')

  assert.equal(stub.calls.messages.length, 1)
  assert.equal(stub.calls.messages[0].botId, 'remote-bot-1')
  assert.equal(stub.calls.messages[0].stream, true)
  assert.equal(stub.calls.messages[0].auth, 'Bearer stub-test-token')
  assert.equal(stub.calls.messages[0].idempotencyKey, `remote-work:${work.workId}`)
  assert.equal(providerCalls.submits.length, 1)
  assert.equal(providerCalls.watches.length, 1)
  assert.equal(providerCalls.cancels.length, 0)
})

test('a non-Main member Bot can delegate to a remote target and gets the W# result back', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  assert.equal(rig.rt.isMain('b'), false, 'Writer is a regular member Bot, not a Main Bot')

  const startedAt = Date.now()
  const receipt = await rig.delegate({ to: TARGET.name, goal: '[hold] member PONG', deliver_to: 'me' }, 'dm-b', 'call-b-1')
  const elapsed = Date.now() - startedAt
  assert.match(receipt, /^Delegated work #W\d+ to Remote · HP-G840 昇腾专家\. Its result returns automatically/)
  assert.ok(elapsed < 1500, `member Bot gets the W# receipt without waiting for the remote terminal event (took ${elapsed}ms)`)
  const work = remoteWorkOf(rig)
  assert.ok(work, 'remote work created for the member Bot delegation')
  assert.equal(work.parentWorkId, 'fg:b')
  assert.equal(work.meta.callerBotId, 'b')
  const call = rig.rt.coordDb.listCalls({ childWorkId: work.workId, limit: 5 })[0]
  assert.equal(call?.callerBotId, 'b')
  assert.equal(call?.parentWorkId, 'fg:b')
  assert.equal(hasResultInbox(rig, 'fg:b'), false, 'no result yet while the remote run is held open')

  await settle(() => typeof rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'string', 2000, 'remote run started')
  stub.release(rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done', 3000, 'remote work done')
  assert.match(String(rig.rt.coordDb.getWork(work.workId).resultSummary ?? ''), /PONG remote: \[hold\] member PONG/)

  assert.ok(hasResultInbox(rig, 'fg:b', 'PONG remote: [hold] member PONG'), 'Writer parent work receives the remote result in its inbox')
  await settle(() => rig.agents.get('dm-b').calls.some(([, msg]) => textOf(msg.content).includes('PONG remote: [hold] member PONG')), 2000, 'Writer is woken with the result')
  assert.equal(hasResultInbox(rig, 'fg:a'), false, 'the Main Bot is not woken for the member delegation')
})

test('waiting_human persists pendingAction, pauses without waking the caller, and resumes to done', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] waiting PONG', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work pauses in waiting')
  const waiting = rig.rt.coordDb.getWork(work.workId)
  assert.equal(waiting.meta.remote.state, 'waiting')
  assert.equal(waiting.meta.remote.pendingAction?.actionId, 'act_1')
  assert.equal(waiting.meta.remote.pendingActionSummary, 'Approve simulated action?')
  assert.equal(waiting.meta.remote.lastEventId, 'run_001:2')
  assert.equal(hasResultInbox(rig, 'fg:a'), false, 'waiting never returns a result')
  assert.equal(rig.agents.get('dm-a').calls.length, 0, 'waiting never wakes the caller Bot')
  assert.equal(providerCalls.cancels.length, 0)

  stub.resumeRun('run_001')
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done', 3000, 'resumed remote work settles done')
  const done = rig.rt.coordDb.getWork(work.workId)
  assert.equal(done.meta.remote.state, 'done')
  assert.equal(done.meta.remote.pendingAction, undefined, 'resuming clears the pending action')
  assert.match(String(done.resultSummary ?? ''), /PONG remote: \[human\] waiting PONG/)
  assert.ok(hasResultInbox(rig, 'fg:a', 'PONG remote: [human] waiting PONG'), 'terminal result returns to the parent inbox')
  await settle(() => rig.agents.get('dm-a').calls.some(([, msg]) => textOf(msg.content).includes('PONG remote: [human] waiting PONG')), 2000, 'caller is woken only on the terminal result')
  assert.equal(stub.calls.messages.length, 1, 'resuming does not re-submit the task')
  assert.equal(providerCalls.cancels.length, 0)
})

test('cancelling a waiting remote W# notifies the provider once and settles stopped', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] waiting cancel', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work pauses in waiting')

  const cancelReceipt = await rig.cancelWorkTool({ target: work.workRef, reason: 'cancel while waiting' })
  assert.match(cancelReceipt, /^Cancelled #W\d+ silently/)
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'provider and stub cancelled once')
  assert.equal(providerCalls.cancels[0].workId, work.workId)
  assert.equal(providerCalls.cancels[0].runId, 'run_001')
  assert.equal(providerCalls.cancels[0].reason, 'cancel while waiting')
  assert.equal(stub.calls.cancels[0].runId, 'run_001')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  assert.ok(hasResultInbox(rig, 'fg:a') && rig.rt.coordDb.listInbox('fg:a', { includeNotes: false }).some(msg => msg.kind === 'result' && msg.payload?.outcome === 'stopped'), 'parent is told the remote work stopped')

  const secondCancel = await rig.cancelWorkTool({ target: work.workRef, reason: 'again' })
  assert.match(secondCancel, /already stopped|nothing left to cancel/)
  await delay(120)
  assert.equal(providerCalls.cancels.length, 1, 'a second cancel never repeats the provider cancel')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped', 'a late remote stopped event cannot resurrect the work')
})

test('cancelling a running remote W# cancels the remote run and settles stopped', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  const receipt = await rig.delegate({ to: TARGET.name, goal: '[slow] long remote task', deliver_to: 'me' })
  assert.match(receipt, /^Delegated work #W\d+/)
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => typeof rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'string', 2000, 'remote run id recorded')
  assert.equal(rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId, 'run_001')

  const cancelReceipt = await rig.cancelWorkTool({ target: work.workRef, reason: 'user cancelled the remote task' })
  assert.match(cancelReceipt, /^Cancelled #W\d+ silently/)
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'provider/stub cancel called')
  assert.equal(providerCalls.cancels[0].runId, 'run_001')
  assert.equal(providerCalls.cancels[0].reason, 'user cancelled the remote task')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  await delay(150)
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  assert.ok(rig.rt.coordDb.listInbox('fg:a', { includeNotes: false }).some(msg => msg.kind === 'result' && msg.payload?.outcome === 'stopped'))
  assert.equal(providerCalls.cancels.length, 1)
})

test('the user-cancel path cancels the remote run and notifies the provider once', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[slow] user cancel path', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => typeof rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'string', 2000, 'remote run started')
  const cancelled = await rig.rt.cancelWorkByUser(work.workId, 'cancelled from the user card')
  assert.equal(cancelled, true)
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'user cancel notifies the provider once')
  assert.equal(providerCalls.cancels[0].runId, 'run_001')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  await delay(100)
  assert.equal(providerCalls.cancels.length, 1)
})

test('stop_bot cancels the remote work a local Bot started', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[hold] stopbot PONG', deliver_to: 'me' }, 'dm-b', 'call-stop-b')
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => typeof rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'string', 2000, 'remote run started')

  const stopReceipt = await rig.stopBotTool({ bot: 'Writer', reason: 'stop writer' }, 'dm-a')
  assert.match(stopReceipt, /^Stopped Writer in/)
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'stop_bot cancels the remote run once')
  assert.equal(providerCalls.cancels[0].workId, work.workId)
  assert.equal(providerCalls.cancels[0].runId, 'run_001')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  await delay(100)
  assert.equal(providerCalls.cancels.length, 1, 'stop_bot does not repeat the provider cancel')
})

test('cancelling a local parent work cascades to its remote child and notifies the provider once', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  const db = rig.rt.coordDb
  db.createWork({
    workId: 'w_parent', botId: 'b', kind: 'task', logicalAddress: 'task:w_parent',
    status: 'waiting', priority: 'interactive', meta: { callerBotId: 'a' },
  })
  db.createWork({
    workId: 'w_remote_child', botId: 'remote:stub-server:remote-bot-1', kind: 'task',
    logicalAddress: 'task:w_remote_child', status: 'waiting', priority: 'interactive',
    executionKind: 'remote',
    meta: {
      callerBotId: 'b',
      remote: {
        providerId: 'ext:remote-delegate', serverId: 'stub-server', remoteBotId: 'remote-bot-1',
        name: TARGET.name, state: 'waiting', remoteRunId: 'run_cascade',
      },
    },
  })
  db.createCall({
    callId: 'c_parent_child', parentWorkId: 'w_parent', childWorkId: 'w_remote_child',
    callerBotId: 'b', calleeBotId: 'remote:stub-server:remote-bot-1',
  })

  const snapshot = rig.rt.cancelWork('w_parent', { cascadeChildren: true, reason: 'parent cancelled', by: 'a' })
  assert.ok(snapshot)
  await settle(() => providerCalls.cancels.length === 1, 2000, 'cascade notifies the remote child provider')
  assert.equal(providerCalls.cancels[0].workId, 'w_remote_child')
  assert.equal(providerCalls.cancels[0].runId, 'run_cascade')
  assert.equal(providerCalls.cancels[0].reason, 'parent cancelled')
  assert.equal(db.getWork('w_parent').status, 'stopped')
  assert.equal(db.getWork('w_remote_child').status, 'stopped')

  const again = rig.rt.cancelWork('w_parent', { cascadeChildren: true, reason: 'again', by: 'a' })
  assert.equal(again, undefined)
  await delay(80)
  assert.equal(providerCalls.cancels.length, 1, 'already-stopped remotes are not cancelled again')
})

test('restart recovery resumes a waiting remote W# via resume watch and settles it done', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-remote-restart-'))
  const rig1 = await createRig(t, providerCalls, stub.baseUrl, { home })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }))

  await rig1.delegate({ to: TARGET.name, goal: '[human] restart PONG', deliver_to: 'me' })
  const work = remoteWorkOf(rig1)
  assert.ok(work)
  await settle(() => rig1.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work pauses in waiting before restart')
  const waiting = rig1.rt.coordDb.getWork(work.workId)
  assert.equal(waiting.meta.remote.remoteRunId, 'run_001')
  assert.equal(waiting.meta.remote.lastEventId, 'run_001:2')
  await rig1.stop()

  const rig2 = await createRig(t, providerCalls, stub.baseUrl, { home })
  await settle(() => stub.calls.events.length >= 1, 3000, 'restart recovery resumes the run from the persisted cursor')
  assert.equal(stub.calls.events[0].runId, 'run_001')
  assert.equal(stub.calls.events[0].lastEventId, 'run_001:2')
  assert.equal(providerCalls.submits.length, 1, 'restart recovery never re-submits')
  assert.ok(providerCalls.watches.some(watch => watch.resume === true && watch.runId === 'run_001' && watch.lastEventId === 'run_001:2'), 'provider.watch received resume:true and the persisted lastEventId')
  assert.equal(rig2.rt.coordDb.getWork(work.workId).status, 'waiting', 'work remains waiting until the remote terminal event')

  stub.resumeRun('run_001')
  await settle(() => rig2.rt.coordDb.getWork(work.workId).status === 'done', 3000, 'resumed work settles done after restart')
  const done = rig2.rt.coordDb.getWork(work.workId)
  assert.match(String(done.resultSummary ?? ''), /PONG remote: \[human\] restart PONG/)
  assert.ok(hasResultInbox(rig2, 'fg:a', 'PONG remote: [human] restart PONG'), 'parent result returns after restart')
  await settle(() => rig2.agents.get('dm-a').calls.some(([, msg]) => textOf(msg.content).includes('PONG remote: [human] restart PONG')), 2000, 'caller is woken after restart')
  assert.equal(stub.calls.messages.length, 1, 'only the original POST reached the remote API')
  await rig2.stop()
})

test('restart recovery closes a remote W# without a remoteRunId as failed without resubmitting', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-remote-orphan-'))
  const rig1 = await createRig(t, providerCalls, stub.baseUrl, { home })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }))
  const db = rig1.rt.coordDb
  db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'dm-a' })
  db.createWork({
    workId: 'w_orphan', workRef: 'W900', botId: 'remote:stub-server:remote-bot-1', kind: 'task',
    logicalAddress: 'task:w_orphan', status: 'running', priority: 'interactive', executionKind: 'remote',
    parentWorkId: 'fg:a',
    meta: {
      callerBotId: 'a',
      remote: {
        providerId: 'ext:remote-delegate', serverId: 'stub-server', remoteBotId: 'remote-bot-1',
        name: TARGET.name, state: 'submitting',
      },
    },
  })
  db.createCall({
    callId: 'c_orphan', parentWorkId: 'fg:a', childWorkId: 'w_orphan',
    callerBotId: 'a', calleeBotId: 'remote:stub-server:remote-bot-1',
  })
  await rig1.stop()

  const rig2 = await createRig(t, providerCalls, stub.baseUrl, { home })
  await settle(() => rig2.rt.coordDb.getWork('w_orphan').status === 'failed', 3000, 'orphan remote work is closed failed on recovery')
  const failed = rig2.rt.coordDb.getWork('w_orphan')
  assert.equal(failed.error?.code, 'remote/not_started')
  assert.equal(failed.meta.remote.state, 'failed', 'recovery persists the failed remote state on a never-started work')
  assert.match(String(failed.error?.message ?? ''), /not sent again/)
  assert.ok(hasResultInbox(rig2, 'fg:a', 'not sent again'), 'parent receives the failed outcome on restart recovery')
  assert.equal(providerCalls.submits.length, 0, 'restart recovery never calls submit for a work without remoteRunId')
  assert.equal(stub.calls.messages.length, 0, 'the remote API receives no message for a never-started work')
  await rig2.stop()
})

test('remote submit failure maps to a failed W# and parent error result', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  const receipt = await rig.delegate({ to: TARGET.name, goal: '[500] submit failure', deliver_to: 'me' })
  assert.match(receipt, /^Delegated work #W\d+/)
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'failed', 3000, 'submit failure settles the work failed')
  const failed = rig.rt.coordDb.getWork(work.workId)
  assert.equal(failed.error?.code, 'remote/http_500')
  assert.match(String(failed.error?.message ?? ''), /simulated remote 500/)
  assert.match(String(failed.resultSummary ?? ''), /Remote submit failed: simulated remote 500/)
  assert.ok(hasResultInbox(rig, 'fg:a', 'simulated remote 500'), 'parent inbox receives the failed outcome')
  assert.equal(stub.calls.messages.length, 1, 'submit failure is not retried')
  assert.equal(providerCalls.cancels.length, 0)
})

test('a watch that ends without a terminal result settles failed without resubmitting', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[drop] drop stream', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'failed', 3000, 'missing terminal settles the work failed')
  const failed = rig.rt.coordDb.getWork(work.workId)
  assert.equal(failed.error?.code, 'remote/watch_failed')
  assert.match(String(failed.error?.message ?? ''), /SSE ended before a terminal event/)
  assert.ok(hasResultInbox(rig, 'fg:a', 'SSE ended before a terminal event'), 'parent inbox receives the failed outcome')
  assert.equal(stub.calls.messages.length, 1, 'a dropped stream is not retried with a new submit')
  assert.equal(providerCalls.submits.length, 1)
})

test('remote run.failed maps to failed W# with the remote error', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[fail] break', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'failed', 3000, 'remote failure settles the work failed')
  const failed = rig.rt.coordDb.getWork(work.workId)
  assert.equal(failed.error?.code, 'run/failed')
  assert.match(String(failed.error?.message ?? ''), /simulated remote failure/)
  assert.ok(hasResultInbox(rig, 'fg:a') && rig.rt.coordDb.listInbox('fg:a', { includeNotes: false }).some(msg => msg.kind === 'result' && msg.payload?.outcome === 'failed'), 'parent receives the failed outcome')
})

test('a remote-reported stopped terminal settles stopped without calling cancel', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[stop] remote stop', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'stopped', 3000, 'remote stopped terminal settles the work stopped')
  const stopped = rig.rt.coordDb.getWork(work.workId)
  assert.equal(stopped.meta.remote.state, 'stopped')
  assert.match(String(stopped.resultSummary ?? ''), /Remote run stopped\./)
  assert.ok(rig.rt.coordDb.listInbox('fg:a', { includeNotes: false }).some(msg => msg.kind === 'result' && msg.payload?.outcome === 'stopped'), 'parent receives the stopped outcome')
  assert.equal(providerCalls.cancels.length, 0, 'a provider-reported stop is not echoed back to cancel')
  assert.equal(stub.calls.cancels.length, 0)
})

test('host.resolveSecret enforces plugin lifecycle and authorized secret names', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  const secretMap = { PLUGIN_A_SECRET: 'secret-a', DYN_SECRET: 'secret-dyn', UNLISTED_SECRET: 'secret-u' }
  rig.rt.secretValue = name => secretMap[name]

  let hostA
  const unregisterA = rig.rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:secret-a',
    name: 'Secret A',
    category: 'tools',
    secretRefs: ['PLUGIN_A_SECRET'],
    mount(host) { hostA = host },
  }))
  await rig.rt.reconcilePlugins()
  assert.ok(hostA, 'plugin A mounted')
  assert.equal(await hostA.resolveSecret('PLUGIN_A_SECRET'), 'secret-a')
  await assert.rejects(
    () => hostA.resolveSecret('UNLISTED_SECRET'),
    error => error?.code === 'bot/forbidden' && /not authorized/.test(error.message),
  )
  await assert.rejects(
    () => hostA.resolveSecret('not-a-secret-name'),
    error => error?.code === 'bot/invalid',
  )

  // remote-bot-connector style: the secret reference is dynamic and lives in its own config.json
  const configDir = join(rig.home, 'plugin-data', 'remote-bot-connector')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    servers: [{ serverId: 'stub-server', secretRef: 'DYN_SECRET', targets: [] }],
  }))
  let hostC
  const unregisterC = rig.rt.plugins.registerNative(defineBotPlugin({
    id: 'remote-bot-connector',
    name: 'Remote Bot Connector',
    category: 'tools',
    mount(host) { hostC = host },
  }))
  await rig.rt.reconcilePlugins()
  assert.ok(hostC, 'remote-bot-connector style plugin mounted')
  assert.equal(await hostC.resolveSecret('DYN_SECRET'), 'secret-dyn', 'a dynamic secretRef in the plugin own config.json is authorized')
  await assert.rejects(
    () => hostC.resolveSecret('UNLISTED_SECRET'),
    error => error?.code === 'bot/forbidden',
  )

  unregisterA()
  await rig.rt.reconcilePlugins()
  await assert.rejects(
    () => hostA.resolveSecret('PLUGIN_A_SECRET'),
    error => error?.code === 'bot/unavailable' && /no longer mounted/.test(error.message),
  )
  await assert.rejects(
    () => hostC.resolveSecret('UNLISTED_SECRET'),
    error => error?.code === 'bot/forbidden',
  )
  unregisterC()
})

test('host.resolveSecret rejects reads after the plugin is disposed', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  rig.rt.secretValue = name => ({ PLUGIN_A_SECRET: 'secret-a' })[name]
  let hostA
  const unregisterA = rig.rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:secret-dispose',
    name: 'Secret Dispose',
    category: 'tools',
    secretRefs: ['PLUGIN_A_SECRET'],
    mount(host) { hostA = host },
  }))
  await rig.rt.reconcilePlugins()
  assert.equal(await hostA.resolveSecret('PLUGIN_A_SECRET'), 'secret-a')
  unregisterA()
  await rig.rt.reconcilePlugins()
  await assert.rejects(
    () => hostA.resolveSecret('PLUGIN_A_SECRET'),
    error => error?.code === 'bot/unavailable' && /no longer mounted/.test(error.message),
  )
})

test('cancelling while submit is in flight preserves stopped state and records late runId', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[delaystart] submit cancel', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => providerCalls.submits.length === 1, 1500, 'submit started')
  assert.equal(rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId, undefined, 'run not assigned yet')

  const cancelReceipt = await rig.cancelWorkTool({ target: work.workRef, reason: 'cancel during submit' })
  assert.match(cancelReceipt, /^Cancelled #W\d+ silently/)
  await settle(() => rig.rt.coordDb.getWork(work.workId).meta.remote.remoteRunId === 'run_001', 3000, 'late submit runId recorded')
  await settle(() => stub.calls.cancels.some(entry => entry.runId === 'run_001'), 2000, 'late run cancelled at the stub')
  const after = rig.rt.coordDb.getWork(work.workId)
  assert.equal(after.status, 'stopped')
  assert.equal(after.meta.remote.state, 'stopped', 'late submit must not restore state running')
  assert.ok(providerCalls.cancels.some(entry => entry.workId === work.workId && entry.runId === 'run_001'))
  assert.equal(stub.calls.messages.length, 1)
})

test('a stopping work is never moved by late remote progress', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)
  const db = rig.rt.coordDb
  db.createWork({
    workId: 'w_stopping',
    botId: 'remote:stub-server:remote-bot-1',
    kind: 'task',
    logicalAddress: 'task:w_stopping',
    status: 'stopping',
    priority: 'interactive',
    executionKind: 'remote',
    meta: {
      remote: {
        providerId: 'ext:remote-delegate', serverId: 'stub-server', remoteBotId: 'remote-bot-1',
        name: TARGET.name, state: 'waiting', lastEventId: 'run_000:1',
      },
    },
  })
  const res = db.updateRemoteWorkState('w_stopping', { state: 'running', lastEventId: 'run_000:2' })
  assert.equal(res.updated, false)
  const after = db.getWork('w_stopping')
  assert.equal(after.status, 'stopping')
  assert.equal(after.meta.remote.state, 'waiting')
  assert.equal(after.meta.remote.lastEventId, 'run_000:1')
})

test('a paused remote chain is not reverted by late progress events and still resumes', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] pause chain PONG', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work waits')

  const paused = rig.rt.pauseWork(work.workId, { reason: 'chain pause', detail: { marker: 'keep-me' }, pauseChain: true })
  assert.equal(paused.paused, true)
  const afterPause = rig.rt.coordDb.getWork(work.workId)
  assert.equal(afterPause.status, 'paused')
  assert.equal(afterPause.pauseReason, 'chain pause')
  assert.deepEqual(afterPause.pauseDetail, { marker: 'keep-me' })
  assert.equal(afterPause.meta.pauseCount, 1)
  const remoteStateBefore = afterPause.meta.remote.state
  const lastEventBefore = afterPause.meta.remote.lastEventId
  const pendingBefore = afterPause.meta.remote.pendingAction

  rig.provider.emitProgress(work.workId, { state: 'running', lastEventId: 'run_001:9' })
  rig.provider.emitProgress(work.workId, { state: 'waiting', pendingAction: { summary: 'late wait' }, lastEventId: 'run_001:10' })
  rig.provider.emitProgress(work.workId, { state: 'running', delta: 'late delta' })
  await delay(40)

  const still = rig.rt.coordDb.getWork(work.workId)
  assert.equal(still.status, 'paused')
  assert.equal(still.pauseReason, 'chain pause')
  assert.deepEqual(still.pauseDetail, { marker: 'keep-me' })
  assert.equal(still.meta.pauseCount, 1)
  assert.equal(still.meta.remote.state, remoteStateBefore)
  assert.equal(still.meta.remote.lastEventId, lastEventBefore)
  assert.deepEqual(still.meta.remote.pendingAction, pendingBefore, 'late waiting event must not replace the paused pending action')

  const resumed = rig.rt.resumeWork(work.workId, { resumeChain: true, resetProgress: true, reason: 'resume chain' })
  assert.equal(resumed.resumed, true)
  assert.ok(resumed.resumedWorkIds.includes(work.workId))
  const afterResume = rig.rt.coordDb.getWork(work.workId)
  assert.equal(afterResume.status, 'waiting', 'resumed remote work stays out of the local ready queue')
  assert.equal(afterResume.pauseReason, null)
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).some(row => row.workId === work.workId), false)
})

test('unmounting a provider during watch leaves the remote W# active and remount resumes it', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] reload PONG', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work waits before unload')
  assert.equal(rig.rt.coordDb.getWork(work.workId).meta.remote.lastEventId, 'run_001:2')

  await rig.unmountPlugin()
  await delay(80)
  const afterUnmount = rig.rt.coordDb.getWork(work.workId)
  assert.equal(afterUnmount.status, 'waiting', 'provider unload must not settle the remote W# failed')
  assert.equal(afterUnmount.meta.remote.state, 'waiting')

  await rig.mountPlugin()
  await settle(() => stub.calls.events.length >= 1, 3000, 'remounted provider resumes the run')
  assert.equal(stub.calls.events[0].runId, 'run_001')
  assert.equal(stub.calls.events[0].lastEventId, 'run_001:2')
  assert.equal(providerCalls.submits.length, 1, 'remount never resubmits')
  assert.ok(providerCalls.watches.some(watch => watch.resume === true && watch.runId === 'run_001'), 'resume watch used after remount')

  stub.resumeRun('run_001')
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'done', 3000, 'work settles done after remount')
  assert.match(String(rig.rt.coordDb.getWork(work.workId).resultSummary ?? ''), /PONG remote: \[human\] reload PONG/)
  assert.ok(hasResultInbox(rig, 'fg:a', 'PONG remote: [human] reload PONG'))
})

function seedRemoteChild(rig, { parentId, childId, runId }) {
  const db = rig.rt.coordDb
  db.createWork({
    workId: parentId, botId: 'b', kind: 'task', logicalAddress: `task:${parentId}`,
    status: 'waiting', priority: 'interactive', meta: { callerBotId: 'a' },
  })
  db.createWork({
    workId: childId, botId: 'remote:stub-server:remote-bot-1', kind: 'task',
    logicalAddress: `task:${childId}`, status: 'waiting', priority: 'interactive', executionKind: 'remote',
    meta: {
      callerBotId: 'b',
      remote: {
        providerId: 'ext:remote-delegate', serverId: 'stub-server', remoteBotId: 'remote-bot-1',
        name: TARGET.name, state: 'waiting', remoteRunId: runId,
      },
    },
  })
  db.createCall({
    callId: `c_${childId}`, parentWorkId: parentId, childWorkId: childId,
    callerBotId: 'b', calleeBotId: 'remote:stub-server:remote-bot-1',
  })
}

test('stopWork and abortWorkExecution cascades notify provider.cancel once for remote children', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  seedRemoteChild(rig, { parentId: 'w_parent_stop', childId: 'w_remote_stop', runId: 'run_stop' })
  rig.rt.coordDb.stopWork('w_parent_stop', { cascadeChildren: true, reason: 'user stop', by: 'user' })
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'stopWork cascade notifies provider.cancel once')
  assert.equal(providerCalls.cancels[0].workId, 'w_remote_stop')
  assert.equal(providerCalls.cancels[0].runId, 'run_stop')
  assert.equal(rig.rt.coordDb.getWork('w_remote_stop').status, 'stopped')
  assert.equal(rig.rt.coordDb.getWork('w_remote_stop').meta.remote.state, 'stopped')
  rig.rt.coordDb.stopWork('w_remote_stop', { cascadeChildren: true, reason: 'again' })
  await delay(60)
  assert.equal(providerCalls.cancels.length, 1, 'already-stopped remote child is not cancelled again')

  seedRemoteChild(rig, { parentId: 'w_parent_abort', childId: 'w_remote_abort', runId: 'run_abort' })
  await rig.rt.abortWorkExecution('w_parent_abort', { reason: 'abort cascade', cascadeChildren: true })
  await settle(() => providerCalls.cancels.length === 2 && stub.calls.cancels.length === 2, 2000, 'abortWorkExecution cascade notifies provider.cancel once')
  assert.equal(providerCalls.cancels[1].workId, 'w_remote_abort')
  assert.equal(providerCalls.cancels[1].runId, 'run_abort')
  assert.equal(rig.rt.coordDb.getWork('w_remote_abort').status, 'stopped')
})

test('deleting a Bot cascade cancels remote work it started and notifies provider once', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] roster delete PONG', deliver_to: 'me' }, 'dm-b', 'call-del-b')
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work waits')

  rig.rt.forgetBotWork('b')
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'Bot delete cascade notifies provider.cancel once')
  assert.equal(providerCalls.cancels[0].workId, work.workId)
  assert.equal(providerCalls.cancels[0].runId, 'run_001')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'stopped')
  await delay(80)
  assert.equal(providerCalls.cancels.length, 1)
})

test('repeated cancel after terminal cleanup never calls the provider twice', async t => {
  const stub = await startRemoteStub()
  t.after(() => stub.close())
  const providerCalls = { submits: [], watches: [], cancels: [] }
  const rig = await createRig(t, providerCalls, stub.baseUrl)

  await rig.delegate({ to: TARGET.name, goal: '[human] dedupe cancel PONG', deliver_to: 'me' })
  const work = remoteWorkOf(rig)
  assert.ok(work)
  await settle(() => rig.rt.coordDb.getWork(work.workId).status === 'waiting', 3000, 'remote work waits')
  await rig.cancelWorkTool({ target: work.workRef, reason: 'first cancel' })
  await settle(() => providerCalls.cancels.length === 1 && stub.calls.cancels.length === 1, 2000, 'first cancel notified')
  await delay(100)
  const terminal = rig.rt.coordDb.getWork(work.workId)
  assert.equal(terminal.status, 'stopped')
  assert.equal(terminal.meta.remote.state, 'stopped')
  rig.rt.notifyRemoteCancelled([terminal], { reason: 'second cancel attempt' })
  await delay(60)
  assert.equal(providerCalls.cancels.length, 1, 'persisted terminal remote state prevents a duplicate cancel after cleanup')
})

test('opening an old v4 coordination database keeps its indexes and allows remote execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-remote-migrate-'))
  try {
    const dbPath = join(dir, 'coordination.sqlite')
    const first = openCoordinationDb({ path: dbPath })
    first.createWork({
      workId: 'w_legacy', botId: 'bot-a', kind: 'task', logicalAddress: 'task:w_legacy',
      status: 'idle', executionKind: 'dsh', meta: { keep: 'yes' },
    })
    first.close()

    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = OFF')
    const sqlRow = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'").get()
    assert.match(sqlRow.sql, /'dsh', 'local_cli', 'remote'/)
    const indexSql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'works' AND sql IS NOT NULL").all().map(row => row.sql)
    assert.ok(indexSql.some(sql => /idx_works_active_status/.test(sql)))
    assert.ok(indexSql.some(sql => /idx_works_api_run/.test(sql)))
    const columns = raw.prepare('PRAGMA table_info(works)').all().map(col => `"${col.name}"`).join(', ')
    const oldSql = sqlRow.sql
      .replace(/CREATE TABLE (?:IF NOT EXISTS )?works/i, 'CREATE TABLE works__old')
      .replace("'dsh', 'local_cli', 'remote'", "'dsh', 'local_cli'")
    raw.exec('BEGIN')
    raw.exec(oldSql)
    raw.exec(`INSERT INTO works__old (${columns}) SELECT ${columns} FROM works`)
    raw.exec('DROP TABLE works')
    raw.exec('ALTER TABLE works__old RENAME TO works')
    for (const sql of indexSql) raw.exec(sql)
    raw.exec('COMMIT')
    raw.close()

    const reopened = openCoordinationDb({ path: dbPath })
    assert.equal(reopened.schemaVersion(), 4)
    assert.equal(reopened.getWork('w_legacy')?.meta?.keep, 'yes')
    const remote = reopened.createWork({
      workId: 'w_remote_migrated', botId: 'remote:stub:bot', kind: 'task',
      logicalAddress: 'task:w_remote_migrated', status: 'idle', executionKind: 'remote', meta: { remote: true },
    })
    assert.equal(remote.work.executionKind, 'remote')
    reopened.close()

    const verify = new DatabaseSync(dbPath)
    const worksSql = verify.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'works'").get().sql
    assert.match(worksSql, /'remote'/)
    const indexes = new Set(verify.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(row => row.name))
    for (const name of [
      'idx_works_bot_foreground', 'idx_works_bot_status', 'idx_works_room_status', 'idx_works_session',
      'idx_works_logical_address', 'idx_works_root', 'idx_works_active_status', 'idx_works_api_run',
      'idx_calls_open_status', 'idx_inbox_idempotency',
    ]) assert.equal(indexes.has(name), true, `missing index ${name}`)
    verify.close()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  }
})
