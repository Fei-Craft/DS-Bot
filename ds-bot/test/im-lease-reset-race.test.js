import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (fn, { tries = 100, step = 15, label = 'condition' } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await delay(step)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const makeFakeAdapter = ({
  id = 'telegram',
  onConnect,
  onSend,
  onStop,
} = {}) => {
  const sent = []
  const fails = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const adapter = {
    id,
    buttons: true,
    sent,
    fails,
    handlers: null,
    allHandlers: [],
    env: null,
    allEnvs: [],
    connects: 0,
    stopped: 0,
    async check() {
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    async loginStart() {
      return { loginId: 'login-probe', qr: 'qr://probe', expiresAt: Date.now() + 60_000 }
    },
    connect(fields, env, handlers) {
      const connIndex = adapter.connects + 1
      adapter.handlers = handlers
      adapter.allHandlers.push(handlers)
      adapter.env = env
      adapter.allEnvs.push(env)
      adapter.connects = connIndex
      onConnect?.(connIndex, fields, env, handlers)
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      const handle = {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          const record = { chat, messageId, ...body }
          sent.push(record)
          sends.emit('send', record)
          if (onSend) return onSend(record, connIndex)
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId }
        },
        stop: async () => {
          adapter.stopped += 1
          if (onStop) await onStop(connIndex)
        },
      }
      adapter.handle = handle
      return handle
    },
  }
  return adapter
}

async function startHarness({ platform = 'telegram', adapter, home, workDir: existingWorkDir } = {}) {
  const root = home === undefined ? mkdtempSync(join(tmpdir(), 'dsb-im-lease-race-')) : undefined
  const dataHome = home ?? join(root, 'home')
  const workDir = existingWorkDir ?? (root !== undefined ? join(root, 'workspace') : mkdtempSync(join(tmpdir(), 'dsb-im-work-')))
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  if (!existsSync(join(dataHome, 'state.json'))) {
    writeFileSync(join(dataHome, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir, createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      questions: {},
      views: {},
      secretRequests: {},
      delegations: [],
      schedules: [],
      nextExchange: 1,
      revision: 0,
    }))
  }

  const prompts = []
  const agentMap = new Map()
  const agentOf = (sessionId) => {
    let agent = agentMap.get(sessionId)
    if (agent !== undefined) return agent
    const session = {
      id: sessionId,
      workspace: { path: workDir },
      requestHeader: () => undefined,
      events: [],
      promptEvents: [],
      snapshotEvents: () => [...session.promptEvents],
    }
    agent = {
      id: sessionId,
      session,
      abort: () => {},
      cancel: () => {},
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    }
    agentMap.set(sessionId, agent)
    return agent
  }

  const agents = new Map([['a', agentOf('a')]])
  const ctx = fakeContext()
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduceRight((fn, listener) => () => listener(request, fn), next)()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessions: { flush: async () => true },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        const session = agentOf(request.sessionId).session
        session.promptEvents.push({
          type: 'user/message',
          data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
  })
  const realGet = ctx.get
  ctx.get = (name) => {
    if (name === 'agents') return agents
    if (name === 'approval') return { request: request => fireApprovals(request, async () => 'unavailable') }
    return realGet(name)
  }

  const fake = adapter ?? makeFakeAdapter({ id: platform })
  const originalAdapter = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home: dataHome })
  await rt.load()
  await rt.imWhenIdle()

  const emitEvent = (sessionId, type, data = {}) => {
    const session = agentOf(sessionId).session
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(session, { type, data })
  }
  const addConn = async () => rt.imEndpoint('im-add', { platform, botId: 'a', fields: { token: 'tok-1234' } })
  const dm = async (senderId, text, extra = {}) => {
    const chat = extra.chat ?? { key: `dm-${senderId}`, kind: 'direct', title: senderId }
    return fake.handlers.onMessage({ chat, sender: { id: senderId, name: senderId }, text, mentioned: true, ...extra })
  }
  const imTurn = (sessionId) => {
    const last = prompts.at(-1)
    emitEvent(sessionId, 'turn/start', { turn: 1 })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: last?.requestId }, content: last?.content ?? [] })
  }
  const stop = async () => {
    try { await ctx.dispose() } finally {
      adapters[platform] = originalAdapter
      if (root !== undefined) rmSync(root, { recursive: true, force: true })
    }
  }
  return { root, home: dataHome, workDir, ctx, rt, fake, prompts, agentOf, emitEvent, addConn, dm, imTurn, stop }
}

const stealLock = (home, tag = 'host-b') => {
  writeFileSync(join(home, 'state.lock'), JSON.stringify({
    pid: process.pid + 100000,
    host: tag,
    token: `${tag}-token`,
    at: Date.now(),
  }))
}

test('P1-1a: silent disk lock loss before rt.refresh() stops runner on sync() without split-brain reconnect, then standalone rt.refresh() restarts after reclaim', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  s.fake.env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'initial offset 10 persisted' })
  assert.equal(s.fake.connects, 1)
  assert.equal(s.fake.stopped, 0)

  // Host B takes state.lock on disk before Host A runs rt.refresh():
  // Host A's cached rt.readOnly() is still undefined, while teamWriteAccess() is undefined.
  stealLock(s.home)
  assert.equal(s.rt.readOnly(), undefined, 'cached readOnly() is still undefined before refresh()')
  assert.equal(s.rt.teamWriteAccess(), undefined, 'live disk lock ownership is already lost')

  // Trigger sync() via dispatchEndpoint without saving state (im-login-start runs void sync()).
  await s.rt.imEndpoint('im-login-start', { platform: 'telegram', botId: 'a' })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.stopped, 1, 'sync() must stop the active runner upon detecting lost write lease')
  assert.equal(s.fake.connects, 1, 'sync() must NOT reconnect a split-brain runner while lock is lost')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  // Explicitly calling im-retry while lock is still lost must also refuse to start a runner.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 1, 'im-retry must NOT start a runner without a write lease')

  // Host B advances im/<id>.json to offset 88 (without editing state.json) and releases state.lock.
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 88 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Standalone rt.refresh() reclaims the lock (wasWritable=true, writable=true, tookOver=false)
  // and must bring the stopped connection back online with the fresh disk cursor.
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 2, 'standalone rt.refresh() restarts connection after reclaiming lock')
  assert.equal(s.fake.env.runtime.get().offset, 88, 'restarted runner loads Host B offset from disk')
})

test('P1-1b: runtime loaded without a write lease is rejected as stale after lock reclaim and never overwrites Host B im/<id>.json', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-lease-p11b-'))
  const dataHome = join(root, 'home')
  const workDir = join(root, 'workspace')
  let active
  t.after(async () => {
    if (active !== undefined) await active.stop()
    rmSync(root, { recursive: true, force: true })
  })
  const first = await startHarness({ home: dataHome, workDir })
  active = first
  const conn = await first.addConn()
  const runtimeFile = join(dataHome, 'im', `${conn.id}.json`)

  first.fake.env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'initial offset 10 persisted' })

  // Disable connection and restart Host A on the same home so runtimes starts empty while holder === undefined.
  await first.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await first.stop()
  active = undefined

  const s = await startHarness({ home: dataHome, workDir })
  active = s
  assert.equal(s.fake.connects, 0, 'disabled connection does not load runtime on boot')

  // Open a strictly manual pending approval while Host A owns the lock so we can trigger onApproval('settled') later.
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'lease test', privacy: true },
    { kind: 'privacy' },
  )
  await waitFor(() => s.rt.approvalsView().length === 1, { label: 'approval opened' })
  const approvalId = s.rt.approvalsView()[0].id

  // Host B steals state.lock on disk while Host A's runtimes is empty and rt.readOnly() is still undefined.
  stealLock(s.home)
  assert.equal(s.rt.readOnly(), undefined)
  assert.equal(s.rt.teamWriteAccess(), undefined)

  // Settling the approval while lockless triggers settleCard -> dataOf(conn.id) -> loadRuntime(conn.id),
  // caching offset 10 in runtimes with no write lease (held.lease === undefined, leaseEnforced === true).
  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
  await s.rt.imWhenIdle()

  // Host B advances im/<id>.json to offset 99 (without touching state.json) and releases state.lock.
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 99 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A reclaims lock via standalone rt.refresh() (wasWritable=true, writable=true, tookOver=false, no adopt())
  // and re-enables the connection. The unleased cached runtime MUST be invalidated and reloaded from disk.
  await s.rt.refresh()
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.connects, 1, 're-enabled connection starts after reclaiming lock')
  assert.equal(s.fake.env.runtime.get().offset, 99, 'reclaim must reload offset 99 instead of reusing unleased offset 10 cache')

  // Writing a follow-up update must preserve offset 99 (not clobber it with stale offset 10).
  s.fake.env.runtime.set({ cursor: 'after-reclaim' })
  await waitFor(() => JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.cursor === 'after-reclaim', { label: 'follow-up cursor written' })
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset, 99, 'disk offset 99 must not be clobbered by unleased cache')
})

test('P1-2: offAdopted async resetForLockChange serializes ahead of offRefresh and sync(), preventing runner overlap and orphaned cursor writes', async (t) => {
  let stop1Entered
  const stop1Started = new Promise(resolve => { stop1Entered = resolve })
  let releaseStop1
  const stop1Gate = new Promise(resolve => { releaseStop1 = resolve })
  let stop1Finished = false
  let connect2BeforeStop1Finished = false

  const adapter = makeFakeAdapter({
    onConnect: (connIndex) => {
      if (connIndex === 2 && !stop1Finished) connect2BeforeStop1Finished = true
    },
    onStop: async (connIndex) => {
      if (connIndex === 1) {
        stop1Entered()
        await stop1Gate
        stop1Finished = true
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const stateFile = join(s.home, 'state.json')
  const runner1Env = s.fake.allEnvs[0]

  runner1Env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'runner1 offset 10 persisted' })

  // Simulate brief lock loss during which Host B updates BOTH state.json and im/<id>.json, then exits.
  stealLock(s.home)
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 25 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Trigger the exact reconcile chain: rt.refresh() followed by sync() (via im-login-start).
  let refreshDone = false
  const refreshPromise = s.rt.refresh().then(() => { refreshDone = true })
  await stop1Started

  // While runner1.handle.stop() is still pending, offRefresh must wait for the in-flight reset,
  // and any concurrent sync() must queue behind it rather than starting runner2 prematurely.
  await delay(30)
  assert.equal(refreshDone, false, 'rt.refresh() must await in-flight offAdopted resetForLockChange()')
  assert.equal(s.fake.connects, 1, 'runner2 must not start before runner1.handle.stop() finishes')

  // Fire a concurrent sync() (same shape as reconcile timer / onSaved) while stop1 is still parked.
  const concurrentEndpoint = s.rt.imEndpoint('im-login-start', { platform: 'telegram', botId: 'a' })
  await delay(30)
  assert.equal(s.fake.connects, 1, 'concurrent sync() must queue behind resetForLockChange()')

  // Late cursor write from superseded runner1 during adopt/stop must be ignored.
  runner1Env.runtime.set({ offset: 999 })

  // Release runner1.handle.stop(); runner2 must start cleanly afterward with intact runtime cache.
  releaseStop1()
  await Promise.all([refreshPromise, concurrentEndpoint])
  await s.rt.imWhenIdle()

  assert.equal(connect2BeforeStop1Finished, false, 'runner2 must never connect before runner1 finishes stopping')
  assert.equal(s.fake.connects, 2, 'runner2 starts cleanly after lock-change reset completes')
  assert.equal(s.fake.env.runtime.get().offset, 25, 'runner2 reloads Host B offset 25 from disk')

  // runner2 cursor writes must persist to disk (not be orphaned by a late clearRuntimeCacheSync()).
  s.fake.env.runtime.set({ offset: 42 })
  await waitFor(() => JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 42, { label: 'runner2 offset 42 persisted to disk' })

  // Late write from old runner1 after runner2 is live must still be ignored.
  runner1Env.runtime.set({ offset: 888 })
  await delay(460)
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset, 42, 'stale runner1 env.runtime.set must never clobber runner2 cursor')
})

test('P2: lock loss drops in-flight aborted sends and clears stale failedSends/sendStatuses so takeover and im-retry never resend pre-lock-loss messages', async (t) => {
  let inFlightStarted
  const sendEntered = new Promise(resolve => { inFlightStarted = resolve })
  let rejectInFlightSend

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'stale failed reply') {
        throw Object.assign(new Error('403 forbidden'), { status: 403, permanent: true })
      }
      if (record.text === 'in-flight reply during lock loss') {
        inFlightStarted()
        await new Promise((_resolve, reject) => { rejectInFlightSend = reject })
      }
      return { messageId: record.messageId }
    },
    onStop: () => {
      // Simulate transport aborting the in-flight HTTP send with a retryable network error.
      if (rejectInFlightSend !== undefined) {
        const reject = rejectInFlightSend
        rejectInFlightSend = undefined
        reject(new Error('socket hang up'))
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hello')
  s.imTurn('a')

  // 1. Populate failedSends + sendStatuses with an already-failed message before lock loss.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'stale failed reply' }] } })
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'pre-lock-loss send error recorded' })

  // 2. Start a second send that stays in-flight when lock loss hits.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'in-flight reply during lock loss' }] } })
  await sendEntered

  // 3. Host B takes state.lock; Host A refreshes -> lock loss stops runner and aborts in-flight send.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.stopped, 1)
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  // 4. Host B releases state.lock; Host A takes over and restarts connection.
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 2, 'takeover restarted runner')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready', 'stale pre-lock-loss send error must not resurface after takeover')

  // 5. Clicking im-retry must NOT resend either pre-lock-loss message.
  const sentBeforeRetry = s.fake.sent.length
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, sentBeforeRetry, 'im-retry after lock takeover must not resend dropped pre-lock-loss messages')
})

test('R1-P1: lock-change drop of an in-flight card never calls unmarkCard against post-reclaim im/<id>.json or duplicates Host B delivered cards', async (t) => {
  let cardSendEntered
  const cardInFlight = new Promise(resolve => { cardSendEntered = resolve })
  let rejectInFlightCard
  let cardAttempts = 0

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (/run deploy/.test(String(record.text ?? ''))) {
        cardAttempts += 1
        if (cardAttempts === 1) {
          cardSendEntered()
          await new Promise((_resolve, reject) => { rejectInFlightCard = reject })
        }
      }
      return { messageId: record.messageId }
    },
    onStop: () => {
      if (rejectInFlightCard !== undefined) {
        const reject = rejectInFlightCard
        rejectInFlightCard = undefined
        // Reject asynchronously right after stop() so drainQueue catch runs while Host A holds the reclaimed lease.
        setTimeout(() => reject(new Error('socket hang up')), 20)
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'deploy now')
  s.imTurn('a')

  // Open an ordinary (non-privacy) approval card and park runner1's send in-flight.
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'run deploy' },
    { kind: 'tool', arguments: { command: 'echo deploy' } },
  )
  await cardInFlight
  const approvalId = s.rt.approvalsView()[0].id
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Host B steals lock, delivers the approval card to dm-u1, persists delivered: true to im/<id>.json, and releases lock.
  stealLock(s.home)
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: {},
    cards: {
      [`a:${approvalId}`]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: true,
        messageId: 'host-b-card-1',
        text: 'Chief asks approval: bash — run deploy',
        delivered: true,
      }],
    },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A reclaims lock via refresh() -> resetForLockChange() -> stops runner1 -> rejects in-flight card send
  // while Host A already holds the new write lease. Stale onDrop/unmarkCard MUST NOT erase Host B's delivered card.
  await s.rt.refresh()
  await delay(60)
  await s.rt.imWhenIdle()
  await delay(460)

  const diskAfter = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  assert.equal(diskAfter.cards?.[`a:${approvalId}`]?.[0]?.messageId, 'host-b-card-1', 'Host B delivered card record must not be erased by stale-epoch unmarkCard')
  assert.equal(diskAfter.cards?.[`a:${approvalId}`]?.[0]?.delivered, true)
  assert.equal(cardAttempts, 1, 'restarted Host A runner must not duplicate the approval card already delivered by Host B')

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
})

test('R1-Devin1: failed non-form approval reservation persisted with delivered=false is recovered and dispatched after lock handoff', async (t) => {
  let failApprovalOnce = true
  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (/approve migration/.test(String(record.text ?? '')) && failApprovalOnce) {
        failApprovalOnce = false
        throw Object.assign(new Error('403 temporary refusal'), { status: 403, permanent: true })
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'migrate db')
  s.imTurn('a')

  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'approve migration' },
    { kind: 'tool', arguments: { command: 'echo migrate' } },
  )
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'approval card send failed permanently' })
  const approvalId = s.rt.approvalsView()[0].id
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Wait for the unsent reservation (delivered: false) to flush to disk before lock loss.
  await waitFor(() => {
    if (!existsSync(runtimeFile)) return false
    const saved = JSON.parse(readFileSync(runtimeFile, 'utf8'))
    return saved.cards?.[`a:${approvalId}`]?.[0]?.delivered === false
  }, { label: 'undelivered approval reservation persisted to disk' })

  // Host B takes and releases state.lock without modifying im/<id>.json; Host A loses lock then takes over.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()

  // Restarted Host A reloads the delivered=false reservation into resendCards and dispatches the still-open approval.
  const sentApprovals = s.fake.sent.filter(m => /approve migration/.test(String(m.text ?? '')))
  assert.equal(sentApprovals.length, 2, 'still-open undelivered approval must be dispatched once after lock takeover')
  // markCard must flush delivered=true immediately (without waiting for RUNTIME_SAVE_MS debounce)
  // so an immediate lock handoff cannot replay the acknowledged card.
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered, true, 'acknowledged non-form card must flush delivered=true immediately')

  // Immediately lose and reclaim lock right after acknowledgement; the card must NOT be duplicated.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.filter(m => /approve migration/.test(String(m.text ?? ''))).length, 2, 'immediate lock handoff after acknowledgement must not duplicate the approval card')

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
})

test('R1-Devin2: adopting a snapshot that disables a connection synchronously fences queued retry sends even while sync() is busy', async (t) => {
  let retryArmed = false
  let sendCount = 0
  let releaseSecondConnect
  let secondConnectStarted
  const secondConnConnecting = new Promise(resolve => { secondConnectStarted = resolve })
  const secondConnGate = new Promise(resolve => { releaseSecondConnect = resolve })
  t.after(() => releaseSecondConnect?.())

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'retryable reply') {
        sendCount += 1
        if (sendCount === 1) {
          retryArmed = true
          throw Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 0.25 })
        }
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn1 = await s.addConn()
  const one = s.rt.state.im.connections[conn1.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'trigger rate limit')
  s.imTurn('a')

  // Park syncing FIRST inside start(conn2) -> loadRuntime(conn2.id) initial migration write
  // so slow disk I/O in addConn() can never race conn1's retry timer.
  let barrierEntered = false
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id !== conn1.id && !barrierEntered) {
      barrierEntered = true
      secondConnectStarted()
      await secondConnGate
    }
  }
  const addConn2 = s.addConn()
  await secondConnConnecting

  // Now arm conn1's 250ms retry timer while syncing is already parked on conn2.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'retryable reply' }] } })
  await waitFor(() => retryArmed === true, { label: 'c1 retry timer armed' })
  assert.equal(sendCount, 1)

  // Adopt an external state.json snapshot that disables conn1 while syncing stays parked on conn2.
  let adoptedResolve
  const adoptedFired = new Promise(resolve => { adoptedResolve = resolve })
  const offAdoptedProbe = s.rt.onAdopted(() => adoptedResolve())
  t.after(offAdoptedProbe)

  stealLock(s.home)
  const stateFile = join(s.home, 'state.json')
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.im.connections[conn1.id].enabled = false
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))
  rmSync(join(s.home, 'state.lock'), { force: true })

  const refreshing = s.rt.refresh()
  await adoptedFired
  assert.equal(sendCount, 1, 'retry must not have fired before adoption')

  // Wait past conn1's 250ms retryAfter while syncing is STILL parked on conn2.
  await delay(350)
  assert.equal(sendCount, 1, 'adopted disabled connection must NOT fire retry send while syncing is busy')

  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.all([addConn2, refreshing])
  await s.rt.imWhenIdle()
  assert.equal(sendCount, 1, 'disabled connection must never resend after reset completes')
})
