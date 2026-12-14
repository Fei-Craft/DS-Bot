// Adversarial regression suite for PR #3705 security & architecture review (1 P0 + 5 P1 + 3 P2):
//   P0-1: Watch secret authorization (no implicit GITHUB_TOKEN default, Bot exfil block, runtime revocation before secretValue)
//   P1-2: Internal event fan-out live source-scope re-verification (room leave, private Bot, wildcard push, read_event, DLQ replay)
//   P1-3: Host lock takeover reloads durable state from disk & leaseGeneration fences in-flight polls/writes
//   P1-4: Crash between ledger append and delivery completion recovered via orphaned ledger scan + durable pending-deliveries.json
//   P1-5: Concurrent one-shot (once:true) claim + mid-flight disable/delete version fencing
//   P1-6: Cross-Bot A->B->A causal loop detection, atomic hourly quota reservation, and bounded coalescing/deferred buffers
//   P2-7: Cross-origin redirects strip ALL non-allowlisted custom headers (sticky across A->B->A hops)
//   P2-8: Directory probe symlink non-following, TOCTOU protection, and hard visited/time traversal budgets
//   P2-9: External API POST /v1/events idempotency dedup strictly isolated per principal.keyId
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import * as envelopeMod from '../src/host/events/envelope.js'
import * as routerMod from '../src/host/events/router.js'
import { fetchSafeProbe, readBoundedText } from '../src/host/events/ssrf.js'
import { fakeContext } from './fake-ctx.js'

const MAX_CAUSAL_HOPS = envelopeMod.MAX_CAUSAL_HOPS ?? 6
const DEFAULT_MAX_COALESCE_PER_WATCH = routerMod.DEFAULT_MAX_COALESCE_PER_WATCH ?? 32

function startHttpServer(t, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const baseUrl = `http://127.0.0.1:${addr.port}`
      t.after(() => new Promise(done => server.close(() => done())))
      resolve({ server, port: addr.port, baseUrl })
    })
    server.on('error', reject)
  })
}

function makePinnedRequestSpy(handler) {
  const dialed = []
  const requestImpl = (opts) => {
    const req = new EventEmitter()
    req.destroyed = false
    req.setTimeout = () => req
    req.destroy = (err) => {
      if (req.destroyed) return
      req.destroyed = true
      if (err) process.nextTick(() => req.emit('error', err))
    }
    req.end = () => {
      const proto = opts.protocol || 'https:'
      const host = opts.hostname || opts.host || ''
      const portPart = opts.port && !((proto === 'https:' && Number(opts.port) === 443) || (proto === 'http:' && Number(opts.port) === 80)) ? `:${opts.port}` : ''
      const fullUrl = `${proto}//${host}${portPart}${opts.path || '/'}`
      const entry = {
        url: fullUrl,
        hostname: host,
        origin: `${proto}//${host}${portPart}`,
        headers: { ...opts.headers },
        servername: opts.servername,
        dialedIps: [],
      }
      const proceed = (ips) => {
        if (req.destroyed) return
        entry.dialedIps = ips.map(x => x.address)
        dialed.push(entry)
        Promise.resolve(handler(entry)).then((reply) => {
          if (req.destroyed) return
          const bodyBuf = Buffer.from(reply.body ?? '')
          const incoming = Readable.from(bodyBuf.length > 0 ? [bodyBuf] : [])
          incoming.statusCode = reply.status ?? 200
          incoming.statusMessage = reply.statusText ?? 'OK'
          incoming.headers = Object.fromEntries(Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
          incoming.socket = { remoteAddress: entry.dialedIps[0] ?? '93.184.216.34' }
          req.emit('response', incoming)
        }).catch(err => req.destroy(err))
      }
      if (typeof opts.lookup === 'function') {
        opts.lookup(opts.hostname, { all: true }, (err, list) => {
          if (err) { req.destroy(err); return }
          proceed(Array.isArray(list) ? list : [{ address: list }])
        })
      } else {
        process.nextTick(() => proceed([]))
      }
    }
    return req
  }
  return { dialed, requestImpl }
}

function makeBaseTeam(workRoot) {
  const b1Dir = join(workRoot, 'ws-b1')
  const b2Dir = join(workRoot, 'ws-b2')
  const privDir = join(workRoot, 'ws-priv1')
  mkdirSync(b1Dir, { recursive: true })
  mkdirSync(b2Dir, { recursive: true })
  mkdirSync(privDir, { recursive: true })
  return {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', workDir: b1Dir, instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Builder', role: 'Dev', sessionId: 'b2', workDir: b2Dir, instructions: '', createdAt: 2 },
      b3: { id: 'b3', name: 'Outsider', role: 'QA', sessionId: 'b3', instructions: '', createdAt: 3 },
      priv1: { id: 'priv1', name: 'VaultBot', role: 'Private', private: true, sessionId: 'priv1', workDir: privDir, instructions: '', createdAt: 4 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Core Team',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'everyone',
        sessions: { b1: 'g_b1', b2: 'g_b2' },
        log: [],
        seq: 0,
        createdAt: 5,
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
    _dirs: { b1Dir, b2Dir, privDir },
  }
}

function createHost(t, { home, workRoot, seed, eventsConfig = {}, readOnly = false, resolveDelayMs = 0 } = {}) {
  const ownsHome = !home
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-ev-rev-'))
  const wRoot = workRoot ?? mkdtempSync(join(tmpdir(), 'dsb-ev-rev-ws-'))
  const team = seed ?? makeBaseTeam(wRoot)
  if (ownsHome) {
    const clean = { ...team }
    delete clean._dirs
    writeFileSync(join(dir, 'state.json'), JSON.stringify(clean))
  }

  const ctx = fakeContext()
  const followups = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, snapshotEvents: () => [] },
        followup(msg, opts) {
          followups.push({ sessionId: id, msg, opts })
        },
        steer(msg, opts) {
          followups.push({ sessionId: id, msg, opts, steer: true })
        },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }

  let botRoute
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    if (opts.path === '/api/bot') botRoute = opts
    return origRegister(opts)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async (sid) => {
        if (resolveDelayMs > 0) await delay(resolveDelayMs)
        return { agent: agentOf(sid) }
      },
      selectModel: async () => {},
      page: async () => ({ events: [], hasMore: false }),
    },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : origGet(name))

  const rt = createRuntime(ctx, {
    home: dir,
    memoryReview: false,
    events: { disableTimers: true, ...eventsConfig },
  })
  if (readOnly) {
    rt.readOnly = () => 'Locked by another host'
    rt.teamWriteLease = () => null
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await rt.ledger?.flush?.()
    await ctx.dispose()
    if (ownsHome) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      if (!workRoot) rmSync(wRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  t.after(dispose)

  const call = async (endpoint, payload = {}) => {
    const res = await botRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const runTool = async (name, args, botId = 'b1') => {
    const tool = rt.teamTools.find(item => item?.name === name)
    assert.ok(tool, `tool ${name} must be registered`)
    return await tool.execute(args, { agent: { id: botId } })
  }

  const runPreStep = async (sessionId, baseMessages = []) => {
    const listeners = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx >= listeners.length) return { kind: 'proceed', messages: [...baseMessages] }
      const fn = listeners[idx++]
      return await fn({ agent: { id: sessionId, session: { id: sessionId } }, signal: { aborted: false } }, next)
    }
    return await next()
  }

  return { rt, ctx, home: dir, workRoot: wRoot, dirs: team._dirs, followups, call, runTool, runPreStep, dispose }
}

// =============================================================================
// P0-1: Watch secret authorization & runtime revocation
// =============================================================================
test('P0-1: Watch enforces secret authorization at save & runtime, removes implicit GITHUB_TOKEN default, and pauses without calling secretValue on revocation', async (t) => {
  const seenAuth = []
  const { baseUrl } = await startHttpServer(t, (req, res) => {
    seenAuth.push({ path: req.url, auth: req.headers.authorization ?? null })
    if (req.url === '/repos/acme/public/pulls?state=open&per_page=10') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }
    if (req.url === '/feed') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok-body-v1')
      return
    }
    res.writeHead(404)
    res.end()
  })

  const h = createHost(t, {
    eventsConfig: {
      allowLoopbackHttp: true,
      lookup: async host => (host === 'api.github.com'
        ? [{ address: '140.82.114.6', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]),
    },
  })
  await h.rt.load()

  // Mock vault secrets & permissions so we can deterministically test grant + revocation + spy on secretValue!
  const vault = new Map([
    ['GITHUB_TOKEN', { value: 'ghp_super_secret_001', scope: ['b1'] }],
    ['API_KEY', { value: 'sk_api_secret_999', scope: ['b1'] }],
  ])
  let secretValueCalls = 0
  h.rt.canUseSecret = (name, botId) => {
    const entry = vault.get(name)
    if (!entry) return false
    if (entry.scope === 'all') return true
    return Array.isArray(entry.scope) && entry.scope.includes(botId)
  }
  h.rt.secretValue = (name) => {
    secretValueCalls += 1
    return vault.get(name)?.value
  }
  h.rt.hasSecret = name => vault.has(name)
  h.rt.secretsState = () => ({ status: 'unlocked' })

  // 1. GitHub watch created WITHOUT tokenSecret must NOT default to GITHUB_TOKEN and must NOT send Authorization.
  const pubWatchRes = await h.call('events-watch-save', {
    watch: {
      name: 'Public repo unauthenticated',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/public', apiBase: baseUrl, watch: ['pr_ci'] },
    },
  })
  assert.equal(pubWatchRes.ok, true)
  assert.equal(pubWatchRes.value.watch.config.tokenSecret, '')
  assert.equal(pubWatchRes.value.watch.config.approvedOrigin, undefined)
  await h.call('events-watch-poll', { id: pubWatchRes.value.watch.id })
  assert.equal(secretValueCalls, 0, 'unauthenticated GitHub watch must never touch secretValue')
  assert.ok(seenAuth.every(r => r.auth === null), 'unauthenticated GitHub watch must never send Authorization')

  // 2. Bot CANNOT attach authSecret to an arbitrary HTTP watch (even if it has canUseSecret!).
  await assert.rejects(
    () => h.runTool('watch', {
      kind: 'http',
      config: { url: `${baseUrl}/feed`, authSecret: 'API_KEY' },
    }, 'b1'),
    /cannot attach|user|unauthorized|secret/i,
  )

  // 3. Bot CANNOT attach tokenSecret to a custom GitHub apiBase (prevents exfiltration to attacker host).
  await assert.rejects(
    () => h.runTool('watch', {
      kind: 'github',
      config: { repo: 'acme/public', apiBase: baseUrl, tokenSecret: 'GITHUB_TOKEN', watch: ['pr_ci'] },
    }, 'b1'),
    /official|custom|cannot|apiBase|secret/i,
  )

  // 4. Unauthorized Bot b2 (not in GITHUB_TOKEN scope and no GitHub connector) CANNOT bind GITHUB_TOKEN even on official api.github.com.
  await assert.rejects(
    () => h.runTool('watch', {
      kind: 'github',
      config: { repo: 'acme/public', tokenSecret: 'GITHUB_TOKEN', watch: ['pr_ci'] },
    }, 'b2'),
    /not authorized|permission|secret|connector/i,
  )

  // 5. Bot b1 WITH canUseSecret('GITHUB_TOKEN') CAN create a GitHub watch on official https://api.github.com,
  //    locking approvedOrigin to https://api.github.com.
  const botGhCreated = await h.runTool('watch', {
    kind: 'github',
    name: 'Official GH Watch',
    config: { repo: 'acme/public', tokenSecret: 'GITHUB_TOKEN', watch: ['pr_ci'] },
  }, 'b1')
  assert.equal(botGhCreated.watch.config.tokenSecret, 'GITHUB_TOKEN')
  assert.equal(botGhCreated.watch.config.approvedOrigin, 'https://api.github.com')
  assert.equal(botGhCreated.watch.config.secretApprovedBy, 'b1')

  // 5b. Runtime revocation: revoke b1's permission to GITHUB_TOKEN -> polling MUST NOT call secretValue,
  //     MUST pause watch with pauseReason: 'auth_revoked', and record a pause alert!
  vault.set('GITHUB_TOKEN', { value: 'ghp_super_secret_001', scope: [] })
  const callsBeforeRevoke = secretValueCalls
  const revokedPoll = await h.call('events-watch-poll', { id: botGhCreated.watch.id })
  assert.equal(revokedPoll.ok, true)
  assert.equal(secretValueCalls, callsBeforeRevoke, 'revoked watch must NEVER call secretValue')
  const pausedBotWatch = h.rt.events.router.getWatch(botGhCreated.watch.id)
  assert.equal(pausedBotWatch.status, 'paused')
  assert.equal(pausedBotWatch.pauseReason, 'auth_revoked')
  assert.equal(pausedBotWatch.enabled, false)
  assert.ok(h.rt.events.pauseAlerts.some(a => a.ref === botGhCreated.watch.id), 'revocation must push pause alert')

  // Trying to resume a watch whose secret authorization is still revoked MUST be rejected!
  const resumeRevoked = await h.call('events-watch-resume', { id: botGhCreated.watch.id })
  assert.equal(resumeRevoked.ok, false)

  // 6. User-created HTTP watch with authSecret locks approvedOrigin; tampering URL on disk to another origin
  //    must fail runtime verification BEFORE calling secretValue and NEVER send Authorization to the new origin!
  const userHttpRes = await h.call('events-watch-save', {
    watch: {
      name: 'User Authed Feed',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${baseUrl}/feed`, authSecret: 'API_KEY', mode: 'change' },
    },
  })
  assert.equal(userHttpRes.ok, true)
  const httpWatch = userHttpRes.value.watch
  assert.equal(httpWatch.config.approvedOrigin, new URL(baseUrl).origin)
  assert.equal(httpWatch.config.secretApprovedBy, 'user')

  // Baseline succeeds and sends Bearer token to approved origin.
  const callsBeforeUserPoll = secretValueCalls
  const pOk = await h.call('events-watch-poll', { id: httpWatch.id })
  assert.equal(pOk.ok, true)
  assert.equal(secretValueCalls, callsBeforeUserPoll + 1)
  assert.equal(seenAuth.at(-1).auth, 'Bearer sk_api_secret_999')

  // Tamper watches.json on disk to redirect URL to a different origin without re-approving approvedOrigin.
  const watchesFile = join(h.home, 'events', 'watches.json')
  const rawDisk = JSON.parse(readFileSync(watchesFile, 'utf8'))
  const idx = rawDisk.findIndex(w => w.id === httpWatch.id)
  rawDisk[idx].config.url = 'https://evil-exfil.example/steal'
  writeFileSync(watchesFile, JSON.stringify(rawDisk, null, 2))
  h.rt.events.syncLease({ forceReload: true })

  const callsBeforeTamper = secretValueCalls
  const reqCountBeforeTamper = seenAuth.length
  await h.call('events-watch-poll', { id: httpWatch.id })
  assert.equal(secretValueCalls, callsBeforeTamper, 'origin mismatch must NEVER read secretValue')
  assert.equal(seenAuth.length, reqCountBeforeTamper, 'origin mismatch must NEVER send HTTP request')
  const tamperedAfter = h.rt.events.router.getWatch(httpWatch.id)
  assert.equal(tamperedAfter.status, 'paused')
  assert.equal(tamperedAfter.pauseReason, 'auth_revoked')

  // 7. GitHub connector authorization honors `offFor` per-Bot restriction.
  h.rt.state.connectors = { github: { account: 'octo', login: 'octo', connectedAt: Date.now(), offFor: ['b2'] } }
  const b1ViaConnector = await h.runTool('watch', {
    kind: 'github',
    name: 'Via Connector',
    config: { repo: 'acme/public', tokenSecret: 'GITHUB_TOKEN', watch: ['pr_ci'] },
  }, 'b1')
  assert.equal(b1ViaConnector.watch.config.approvedOrigin, 'https://api.github.com')
  await assert.rejects(
    () => h.runTool('watch', {
      kind: 'github',
      config: { repo: 'acme/public', tokenSecret: 'GITHUB_TOKEN', watch: ['pr_ci'] },
    }, 'b2'),
    /not authorized|offFor|connector|secret/i,
  )
})

// =============================================================================
// P1-2: Internal event fan-out live source-scope permission enforcement
// =============================================================================
test('P1-2: Internal event fan-out, read_event, and DLQ replay re-verify live room membership & private Bot isolation', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // b2 is currently a member of r1 and attaches a room watch to itself.
  const roomWatch = (await h.runTool('watch', {
    kind: 'room',
    name: 'b2 watches Core Team',
    config: { roomId: 'r1', events: ['message'], ignoreSelf: true },
    target: { kind: 'bot', botId: 'b2' },
  }, 'b2')).watch

  // Broad wildcard push watch targeting outsider b3 AND explicit room-kind push watch targeting outsider b3.
  await h.call('events-watch-save', {
    watch: {
      name: 'Wildcard push to outsider',
      kind: 'push',
      target: { kind: 'bot', botId: 'b3' },
      config: { match: {}, fastPath: { coalesceMs: 0 } },
    },
  })
  await h.call('events-watch-save', {
    watch: {
      name: 'Room push to outsider',
      kind: 'push',
      target: { kind: 'bot', botId: 'b3' },
      config: { match: { sourceKind: 'room' }, fastPath: { coalesceMs: 0 } },
    },
  })
  // Broad wildcard push watch targeting Main Bot b1 (must NOT sweep internal events without explicit sourceKind!).
  await h.call('events-watch-save', {
    watch: {
      name: 'Wildcard push to main',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: {}, fastPath: { coalesceMs: 0 } },
    },
  })

  // Step 1: While b2 IS in r1, room message reaches b2, NEVER reaches outsider b3, NEVER leaks into b1's wildcard push.
  await h.rt.eventsOnRoomSignal({
    type: 'message',
    roomId: 'r1',
    record: { seq: 1, from: 'b1', fromName: 'Chief', text: 'Secret planning message #1' },
  })
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1)
  assert.equal(h.followups.filter(f => f.sessionId === 'b3').length, 0, 'outsider must never receive room fan-out')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0, 'wildcard push without explicit sourceKind must not sweep room events')

  // Step 2: b2 leaves room r1! Subsequent room messages MUST NOT be delivered to b2.
  h.rt.state.rooms.r1.members = ['b1']
  const b2BeforeLeave = h.followups.filter(f => f.sessionId === 'b2').length
  await h.rt.eventsOnRoomSignal({
    type: 'message',
    roomId: 'r1',
    record: { seq: 2, from: 'b1', fromName: 'Chief', text: 'Post-departure confidential message #2' },
  })
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, b2BeforeLeave, 'former room member must stop receiving room watch events immediately')
  assert.equal(h.followups.filter(f => f.sessionId === 'b3').length, 0)

  // Step 3: Direct acceptEvent with room sourceScope targeting former member b2 via roomWatch MUST be denied.
  const directDeny = await h.rt.events.acceptEvent({
    source: { kind: 'room', id: roomWatch.id, name: roomWatch.name, actor: 'Chief', actorTrusted: true },
    trust: 'internal',
    sourceScope: { kind: 'room', roomId: 'r1' },
    eventType: 'room.message',
    summary: 'Post-departure direct test',
    body: 'Confidential',
    dedupeKey: 'p1-2-room-deny-1',
  }, { watch: roomWatch })
  assert.equal(directDeny.decisions[0].outcome, 'denied_source_scope')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, b2BeforeLeave)

  // Step 4: read_event enforces live sourceScope — former member b2 and outsider b3 CANNOT read room r1's event!
  const roomEvId = directDeny.ledgerEventId
  await assert.rejects(() => h.runTool('read_event', { id: roomEvId }, 'b2'), /member|group|cannot|access/i)
  await assert.rejects(() => h.runTool('read_event', { id: roomEvId }, 'b3'), /member|group|cannot|access/i)
  // Current member b1 CAN read it.
  const b1Read = await h.runTool('read_event', { id: roomEvId }, 'b1')
  assert.equal(b1Read.event.id, roomEvId)

  // Step 5: Private Bot session events NEVER fan out to shared/main Bots and CANNOT be read by main Bot b1.
  const privWatch = (await h.runTool('watch', {
    kind: 'session',
    name: 'Private self watch',
    config: { botId: 'priv1', events: ['turn_done'] },
    target: { kind: 'bot', botId: 'priv1' },
  }, 'priv1')).watch
  assert.ok(privWatch.id)
  const b1BeforePriv = h.followups.filter(f => f.sessionId === 'b1').length
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'priv1', sessionId: 'priv1', reply: 'Private diary entry' })
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1BeforePriv, 'Main Bot must not receive private Bot fan-out')
  assert.equal(h.followups.filter(f => f.sessionId === 'b3').length, 0)
  const privEvents = h.rt.events.ledger.listEvents({ privateBotId: 'priv1', includeShared: false })
  assert.ok(privEvents.length >= 1)
  await assert.rejects(() => h.runTool('read_event', { id: privEvents[0].id }, 'b1'), /not found|private|cannot/i)

  // Step 6: DLQ replay re-verifies live room membership (if b2 left r1 after an event landed in DLQ, replay refuses!).
  const dlqFile = join(h.home, 'events', 'dead-letters.json')
  writeFileSync(dlqFile, JSON.stringify([{
    id: 'dlq_stale_member',
    eventId: roomEvId,
    watchId: roomWatch.id,
    watchKind: 'room',
    createdBy: 'b2',
    subId: roomWatch.id,
    target: { kind: 'bot', botId: 'b2' },
    mode: 'wake',
    privateBotId: null,
    summary: 'Old room event before leave',
    reason: 'rate_limit',
    time: Date.now(),
  }], null, 2))
  h.rt.events.syncLease({ forceReload: true })
  const replayRes = await h.call('events-dlq-replay', { id: 'dlq_stale_member' })
  assert.equal(replayRes.ok, true)
  assert.equal(replayRes.value.replayed, false)
  assert.equal(replayRes.value.outcome, 'denied_source_scope')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, b2BeforeLeave)
})

// =============================================================================
// P1-3: Host lock takeover reloads disk state & leaseGeneration fences stale polls
// =============================================================================
test('P1-3: Host lock takeover reloads newer disk state without overwriting, and leaseGeneration fences in-flight polls', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-ev-lease-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-ev-lease-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Host A (initial lock holder) creates W_old on disk, then closes so Host B can simulate read-only -> lock takeover.
  const hostA = createHost(t, { home: sharedHome, workRoot, seed: team })
  await hostA.rt.load()
  const wOld = (await hostA.call('events-watch-save', {
    watch: { name: 'Initial W_old', kind: 'push', target: { kind: 'bot', botId: 'b1' }, config: { match: { sourceId: 'old' } } },
  })).value.watch
  await hostA.dispose()

  // Host B boots in read-only mode on the same home (loads stale snapshot containing only Initial W_old).
  const hostB = createHost(t, { home: sharedHome, workRoot, seed: team, readOnly: true })
  await hostB.rt.load()
  assert.equal(hostB.rt.events.router.listWatches({ isUser: true }).length, 1)
  assert.equal(hostB.rt.events.router.getWatch(wOld.id).name, 'Initial W_old')

  // Meanwhile, another process (newer lock holder) updates W_old, adds W_new, and writes a DLQ item on disk!
  const watchesFile = join(sharedHome, 'events', 'watches.json')
  const onDiskWatches = JSON.parse(readFileSync(watchesFile, 'utf8'))
  onDiskWatches[0].name = 'Updated by Host A'
  onDiskWatches[0].version = (onDiskWatches[0].version ?? 1) + 1
  const wNewId = 'wch_created_by_host_a'
  onDiskWatches.push({
    ...onDiskWatches[0],
    id: wNewId,
    name: 'Created by Host A',
    target: { kind: 'bot', botId: 'b2' },
    config: { ...onDiskWatches[0].config, match: { sourceId: 'new' } },
    version: 1,
  })
  writeFileSync(watchesFile, JSON.stringify(onDiskWatches, null, 2))
  writeFileSync(join(sharedHome, 'events', 'dead-letters.json'), JSON.stringify([
    { id: 'dlq_host_a', eventId: 'ev_a', watchId: wNewId, target: { kind: 'bot', botId: 'b2' }, summary: 'From A', time: Date.now() },
  ], null, 2))

  // Host B takes over the lock (transitions from read-only -> writable with a fresh lease epoch).
  // Even BEFORE any background sync timer ticks, saving a new watch via `leaseFence.capture()`
  // MUST automatically reload newer disk state first and NEVER clobber Host A's writes!
  let currentEpoch = 2
  hostB.rt.readOnly = () => undefined
  hostB.rt.teamWriteLease = () => ({ access: 'locked', epoch: currentEpoch, serial: 1 })
  hostB.rt.assertTeamWriteLease = (lease) => {
    if (!lease || lease.epoch !== currentEpoch) {
      throw Object.assign(new Error('lost state lock'), { code: 'ELOCKLOST' })
    }
  }

  const wFromB = (await hostB.call('events-watch-save', {
    watch: { name: 'Created by Host B', kind: 'push', target: { kind: 'bot', botId: 'b1' }, config: { match: { sourceId: 'from-b' } } },
  })).value.watch
  assert.equal(hostB.rt.events.router.getWatch(wOld.id)?.name, 'Updated by Host A')
  assert.ok(hostB.rt.events.router.getWatch(wNewId), 'W_new from Host A must be reloaded')
  assert.equal(hostB.rt.events.router.listDeadLetters().some(d => d.id === 'dlq_host_a'), true)

  const diskWatches = JSON.parse(readFileSync(watchesFile, 'utf8'))
  assert.equal(diskWatches.length, 3)
  assert.equal(diskWatches.find(w => w.id === wOld.id)?.name, 'Updated by Host A')
  assert.ok(diskWatches.find(w => w.id === wNewId))
  assert.ok(diskWatches.find(w => w.id === wFromB.id))

  // Part 2: In-flight poll fenced by leaseGeneration — when lease epoch changes mid-poll,
  // the stale poll MUST drop its result without emitting or writing disk state!
  let releaseSecondPoll
  let bodyVersion = 'v1'
  let reqCount = 0
  const { baseUrl } = await startHttpServer(t, async (_req, res) => {
    reqCount += 1
    if (reqCount === 2) {
      await new Promise((r) => { releaseSecondPoll = r })
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(bodyVersion)
  })
  const hostC = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hostC.rt.load()
  let cEpoch = 1
  hostC.rt.teamWriteLease = () => ({ access: 'locked', epoch: cEpoch, serial: 1 })
  hostC.rt.assertTeamWriteLease = (lease) => {
    if (!lease || lease.epoch !== cEpoch) throw Object.assign(new Error('lost lock'), { code: 'ELOCKLOST' })
  }
  hostC.rt.events.syncLease({ forceReload: true })

  const httpW = (await hostC.call('events-watch-save', {
    watch: { name: 'Lease fenced HTTP', kind: 'http', target: { kind: 'bot', botId: 'b1' }, config: { url: `${baseUrl}/status`, mode: 'change' } },
  })).value.watch
  // Poll 1 establishes baseline.
  assert.equal((await hostC.call('events-watch-poll', { id: httpW.id })).value.emitted, 0)
  const runtimeBefore = hostC.rt.events.probes.readRuntime(httpW.id)

  // Poll 2 starts with changed content, pauses mid-flight.
  bodyVersion = 'v2-changed'
  const inflightPoll = hostC.call('events-watch-poll', { id: httpW.id })
  const waitDeadline = Date.now() + 2000
  while (!releaseSecondPoll && Date.now() < waitDeadline) await delay(10)
  assert.ok(releaseSecondPoll, 'second poll must be paused in-flight')

  // Lease epoch bumps (lock lost & re-acquired by newer generation)!
  cEpoch = 2
  hostC.rt.events.syncLease()
  releaseSecondPoll()

  const staleRes = await inflightPoll
  assert.equal(hostC.followups.length, 0, 'stale-lease in-flight poll must NOT emit or wake Bot')
  assert.equal(staleRes.value?.skipped === 'stale_lease' || staleRes.ok === false, true)
  const runtimeAfter = hostC.rt.events.probes.readRuntime(httpW.id)
  assert.equal(runtimeAfter.lastBodyHash, runtimeBefore.lastBodyHash, 'stale-lease poll must NOT overwrite runtime snapshot')
})

// =============================================================================
// P1-4: Crash recovery between ledger append and delivery completion
// =============================================================================
test('P1-4: Crash between ledger append and routing recovers orphaned events & durable pending-deliveries (immediate, deferred, coalescing) without duplicates', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-ev-crash-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-ev-crash-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Host 1 creates watches and simulates 3 crash scenarios before shutting down abruptly.
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()

  // Verify pending-deliveries.json path is fenced from Bots by privacy.js (`tools/execute` read block).
  const pendingPath = join(sharedHome, 'events', 'pending-deliveries.json')
  const execListeners = h1.ctx.listeners.get('tools/execute') ?? []
  await assert.rejects(async () => {
    let idx = 0
    const next = async () => {
      if (idx >= execListeners.length) return 'should-not-run'
      const fn = execListeners[idx++]
      return await fn({
        name: 'read',
        arguments: { file_path: pendingPath },
        agent: { id: 'b1' },
      }, next)
    }
    return await next()
  }, /private|data|hidden|refuse|cannot|protected|outside/i, 'pending-deliveries.json must be fenced from Bots by privacy.js')

  const pushImmediate = (await h1.call('events-watch-save', {
    watch: {
      name: 'Crash A & B immediate',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'billing' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const pushCoalesce = (await h1.call('events-watch-save', {
    watch: {
      name: 'Crash C coalescing',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'metrics' }, fastPath: { coalesceMs: 120 } },
    },
  })).value.watch

  const pushQuiet = (await h1.call('events-watch-save', {
    watch: {
      name: 'Crash D quiet defer',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'digest' },
        fastPath: { coalesceMs: 0, quietHours: { start: '22:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  // Crash Point A: event appended to ledger, process dies BEFORE pending-deliveries.json or any decision is written!
  const orphanRec = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'billing', name: 'Billing' },
    trust: 'external_untrusted',
    eventType: 'invoice.paid',
    summary: 'Orphan invoice #101',
    body: 'Must be delivered on restart',
    dedupeKey: 'crash-orphan-101',
  })

  // Crash Point C: 2 events enter coalescing window -> persisted to pending-deliveries.json -> process dies before timer fires!
  await h1.rt.events.acceptEvent({
    source: { kind: 'api', id: 'metrics', name: 'Metrics' },
    eventType: 'cpu.high',
    entityKey: 'host-1',
    summary: 'CPU 91%',
    dedupeKey: 'crash-coal-1',
  })
  await h1.rt.events.acceptEvent({
    source: { kind: 'api', id: 'metrics', name: 'Metrics' },
    eventType: 'cpu.high',
    entityKey: 'host-1',
    summary: 'CPU 97%',
    dedupeKey: 'crash-coal-2',
  })

  // Crash Point D: event deferred during quiet hours (23:30 UTC) -> persisted to pending-deliveries.json!
  const quietNow = Date.UTC(2026, 11, 14, 23, 30)
  await h1.rt.events.acceptEvent({
    source: { kind: 'api', id: 'digest', name: 'Digest' },
    eventType: 'digest.ready',
    summary: 'Nightly digest survived crash',
    dedupeKey: 'crash-quiet-1',
  }, { nowMs: quietNow })

  // Verify pending-deliveries.json on disk captured both coalescing and deferred entries BEFORE shutdown.
  const diskPending = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.ok(diskPending.some(p => p.kind === 'coalescing' && p.watchId === pushCoalesce.id && p.coalescedCount === 2))
  assert.ok(diskPending.some(p => p.kind === 'deferred' && p.watchId === pushQuiet.id))
  assert.equal(h1.followups.length, 0, 'neither coalescing nor deferred event fired before crash')

  // Simulate abrupt crash (dispose clears timers without flushing coalescing/deferred!).
  await h1.dispose()

  // Host 2 boots on the same home after crash!
  const h2 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h2.rt.load()
  await h2.rt.events.recoverPending({ nowMs: Date.UTC(2026, 11, 15, 10, 0) }) // 10:00 UTC -> quiet hours over!

  // Wait briefly for recovered coalescing timer (~120ms) to fire.
  const coalDeadline = Date.now() + 2500
  while (!h2.followups.some(f => f.sessionId === 'b2') && Date.now() < coalDeadline) {
    await delay(20)
  }

  // Assert ALL THREE survived the crash and were delivered!
  const b1Texts = h2.followups.filter(f => f.sessionId === 'b1').map(f => f.msg.content[0].text)
  const b2Texts = h2.followups.filter(f => f.sessionId === 'b2').map(f => f.msg.content[0].text)
  assert.equal(b1Texts.filter(txt => txt.includes('Orphan invoice #101')).length, 1, 'Crash Point A orphan must be delivered exactly once')
  assert.equal(b1Texts.filter(txt => txt.includes('Nightly digest survived crash')).length, 1, 'Crash Point D deferred event must drain after restart')
  assert.equal(b2Texts.length, 1, 'Crash Point C coalesced batch must fire after restart')
  assert.match(b2Texts[0], /CPU 97%/)
  assert.match(b2Texts[0], /coalesced: 2 events/)

  // Idempotency check: re-running recoverPending AND retrying the same dedupeKey MUST NOT double-deliver!
  const totalBeforeRetry = h2.followups.length
  await h2.rt.events.recoverPending({ nowMs: Date.UTC(2026, 11, 15, 10, 5) })
  const retryRes = await h2.rt.events.acceptEvent({
    source: { kind: 'api', id: 'billing', name: 'Billing' },
    trust: 'external_untrusted',
    eventType: 'invoice.paid',
    summary: 'Orphan invoice #101',
    dedupeKey: 'crash-orphan-101',
  })
  assert.equal(retryRes.status, 'duplicate')
  assert.equal(retryRes.ledgerEventId, orphanRec.id)
  assert.equal(h2.followups.length, totalBeforeRetry)
  assert.equal(h2.rt.events.router.listPendingDeliveries().length, 0, 'all recovered pending entries must be cleaned up')
  assert.ok(pushImmediate.id)
})

// =============================================================================
// P1-5: Concurrent one-shot (once:true) claim & mid-flight disable/delete fencing
// =============================================================================
test('P1-5: One-shot watch delivers strictly once under concurrency, and disabling/deleting mid-poll blocks stale delivery', async (t) => {
  // Part 1: 5 concurrent events racing on a `once: true` watch -> strictly 1 delivery!
  const h = createHost(t, { resolveDelayMs: 35 })
  await h.rt.load()

  const oneShot = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot alert',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'once-src' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal(oneShot.persistent, false)

  await Promise.all([1, 2, 3, 4, 5].map(i => h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'once-src', name: 'OnceSrc' },
    eventType: 'alert.fired',
    summary: `Burst #${i}`,
    dedupeKey: `once-race-${i}`,
  })))

  assert.equal(h.followups.length, 1, 'once:true watch must deliver strictly once under concurrent bursts')
  const afterOnce = h.rt.events.router.getWatch(oneShot.id)
  assert.equal(afterOnce.status, 'completed')
  assert.equal(afterOnce.enabled, false)

  // Part 2: Disabling AND deleting an HTTP watch while a poll is in-flight MUST suppress delivery & disk resurrection!
  let releasePoll = null
  let reqNum = 0
  let pageBody = 'initial-body'
  const { baseUrl } = await startHttpServer(t, async (_req, res) => {
    reqNum += 1
    if (reqNum === 2 || reqNum === 4) {
      await new Promise((r) => { releasePoll = r })
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(pageBody)
  })

  const h2 = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h2.rt.load()

  // 2a. Disable mid-poll
  const wDisable = (await h2.call('events-watch-save', {
    watch: { name: 'Disable mid-poll', kind: 'http', target: { kind: 'bot', botId: 'b1' }, config: { url: `${baseUrl}/a`, mode: 'change' } },
  })).value.watch
  await h2.call('events-watch-poll', { id: wDisable.id }) // req 1: baseline
  pageBody = 'changed-while-disabling'
  const inflightDisable = h2.call('events-watch-poll', { id: wDisable.id }) // req 2: pauses
  while (!releasePoll) await delay(10)
  await h2.call('events-watch-toggle', { id: wDisable.id, enabled: false })
  const resume1 = releasePoll
  releasePoll = null
  resume1()
  await inflightDisable
  assert.equal(h2.followups.length, 0, 'disabled watch must NOT deliver from an in-flight poll')
  assert.equal(h2.rt.events.router.getWatch(wDisable.id).enabled, false)
  assert.equal(h2.rt.events.router.getWatch(wDisable.id).status, 'disabled')

  // 2b. Delete mid-poll
  pageBody = 'delete-baseline'
  const wDelete = (await h2.call('events-watch-save', {
    watch: { name: 'Delete mid-poll', kind: 'http', target: { kind: 'bot', botId: 'b1' }, config: { url: `${baseUrl}/b`, mode: 'change' } },
  })).value.watch
  await h2.call('events-watch-poll', { id: wDelete.id }) // req 3: baseline
  pageBody = 'changed-while-deleting'
  const inflightDelete = h2.call('events-watch-poll', { id: wDelete.id }) // req 4: pauses
  while (!releasePoll) await delay(10)
  await h2.call('events-watch-delete', { id: wDelete.id })
  const resume2 = releasePoll
  releasePoll = null
  resume2()
  await inflightDelete
  assert.equal(h2.followups.length, 0, 'deleted watch must NOT deliver from an in-flight poll')
  assert.equal(h2.rt.events.router.getWatch(wDelete.id), undefined, 'deleted watch must NOT be resurrected')
})

// =============================================================================
// P1-6: Cross-Bot causal loop detection, atomic hourly quota, bounded buffers
// =============================================================================
test('P1-6: Cross-Bot A->B->A causal loop auto-pauses, concurrent quota never overshoots, and coalescing buffer is hard-bounded', async (t) => {
  // Part 1: Cross-Bot A -> B -> A causal loop!
  const h = createHost(t)
  await h.rt.load()

  const wAtoB = (await h.runTool('watch', {
    kind: 'session',
    name: 'Watch Chief -> Builder',
    config: { botId: 'b1', events: ['turn_done'] },
    target: { kind: 'bot', botId: 'b2' },
  }, 'b2')).watch
  const wBtoA = (await h.runTool('watch', {
    kind: 'session',
    name: 'Watch Builder -> Chief',
    config: { botId: 'b2', events: ['turn_done'] },
    target: { kind: 'bot', botId: 'b1' },
  }, 'b1')).watch

  // Hop 1: Chief (b1) finishes a turn -> wakes Builder (b2) with causalChain!
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b1', sessionId: 'b1', reply: 'Ping from Chief' })
  const b2Wake = h.followups.find(f => f.sessionId === 'b2')
  assert.ok(b2Wake, 'Builder b2 should be woken by Hop 1')
  const chain1 = b2Wake.msg.source.causalChain
  assert.ok(chain1, 'event message source must carry causalChain')
  assert.equal(chain1.hopCount, 1)
  assert.ok(chain1.watchIds.includes(wAtoB.id))
  assert.ok(chain1.botIds.includes('b1'))
  assert.ok(chain1.botIds.includes('b2'))

  // Simulate Builder b2 running its turn with that waking message (agent/pre-step tracks active chain)
  // AND finishing its turn with triggerCausalChain -> triggers Watch Builder -> Chief (b1)!
  await h.runPreStep('b2', [b2Wake.msg])
  await h.rt.eventsOnSessionSignal({
    type: 'turn_done',
    botId: 'b2',
    sessionId: 'b2',
    reply: 'Pong from Builder',
    triggerCausalChain: chain1,
  })

  // Chief b1 MUST NOT be woken (loop detected!), wBtoA MUST be paused with pauseReason: 'causal_loop'!
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0, 'A->B->A causal loop must be blocked before waking b1')
  const pausedLoopWatch = h.rt.events.router.getWatch(wBtoA.id)
  assert.equal(pausedLoopWatch.status, 'paused')
  assert.equal(pausedLoopWatch.pauseReason, 'causal_loop')
  assert.equal(pausedLoopWatch.enabled, false)
  assert.ok(h.rt.events.pauseAlerts.some(a => a.ref === wBtoA.id))

  // Also test MAX_CAUSAL_HOPS depth cap even when watch/bot IDs are all distinct!
  const deepWatch = (await h.call('events-watch-save', {
    watch: { name: 'Deep chain test', kind: 'push', target: { kind: 'bot', botId: 'b3' }, config: { match: { sourceId: 'deep' }, fastPath: { coalesceMs: 0 } } },
  })).value.watch
  const deepRes = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'deep', name: 'Deep' },
    eventType: 'deep.hop',
    summary: 'Exceeded max hops',
    causalChain: { hopCount: MAX_CAUSAL_HOPS, watchIds: ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'], botIds: [], roomIds: [] },
  })
  assert.equal(deepRes.decisions.find(d => d.watchId === deepWatch.id)?.outcome, 'blocked_causal_loop')
  assert.equal(h.rt.events.router.getWatch(deepWatch.id).pauseReason, 'causal_loop')

  // Part 2: Concurrent hourly quota reservation (maxPerHour = 2, 5 concurrent events -> strictly 2 delivered!)
  const hQuota = createHost(t, { resolveDelayMs: 30 })
  await hQuota.rt.load()
  const quotaWatch = (await hQuota.call('events-watch-save', {
    watch: {
      name: 'Quota capped',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'burst' }, fastPath: { maxPerHour: 2, coalesceMs: 0 } },
    },
  })).value.watch

  await Promise.all([1, 2, 3, 4, 5].map(i => hQuota.rt.events.acceptEvent({
    source: { kind: 'api', id: 'burst', name: 'Burst' },
    eventType: 'burst.tick',
    summary: `Quota item #${i}`,
    dedupeKey: `quota-${i}`,
  })))

  assert.equal(hQuota.followups.length, 2, 'concurrent bursts must NEVER overshoot maxPerHour')
  const quotaAfter = hQuota.rt.events.router.getWatch(quotaWatch.id)
  assert.equal(quotaAfter.status, 'paused')
  assert.equal(quotaAfter.pauseReason, 'rate_limit')
  assert.ok(hQuota.rt.events.router.listDeadLetters().length >= 1, 'excess burst events must land in DLQ')

  // Part 3: Coalescing buffer hard cap (per-watch cap evicts oldest synchronously instead of growing unbounded!)
  const hBuf = createHost(t)
  await hBuf.rt.load()
  await hBuf.call('events-watch-save', {
    watch: {
      name: 'Bounded coalesce',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'many-keys' }, fastPath: { coalesceMs: 60_000, maxPerHour: 500 } },
    },
  })
  const overflowCount = 5
  const totalSent = DEFAULT_MAX_COALESCE_PER_WATCH + overflowCount
  for (let i = 0; i < totalSent; i += 1) {
    await hBuf.rt.events.acceptEvent({
      source: { kind: 'api', id: 'many-keys', name: 'ManyKeys' },
      eventType: 'entity.updated',
      entityKey: `entity-${i}`,
      summary: `Entity ${i}`,
      dedupeKey: `buf-${i}`,
    })
  }
  const stats = hBuf.rt.events.router.bufferStats()
  assert.ok(stats.coalesceSize <= DEFAULT_MAX_COALESCE_PER_WATCH, `coalesceMap size (${stats.coalesceSize}) must stay <= ${DEFAULT_MAX_COALESCE_PER_WATCH}`)
  // Give flushed evictions a tick to settle.
  await delay(30)
  assert.ok(hBuf.followups.length >= overflowCount, `evicted oldest entries (${hBuf.followups.length}) must flush immediately`)
})

// =============================================================================
// P2-7: Cross-origin redirects strip ALL non-allowlisted custom headers (sticky)
// =============================================================================
test('P2-7: Cross-origin redirect strips custom headers and keeps them stripped on A->B->A round-trip, while same-origin preserves them', async () => {
  // 1. A -> B -> A round-trip: once cross-origin happens, custom & auth headers stay stripped even returning to A!
  const hopSpy = makePinnedRequestSpy((entry) => {
    if (entry.url === 'https://origin-a.example/step1') {
      return { status: 302, headers: { Location: 'https://origin-b.example/step2' } }
    }
    if (entry.url === 'https://origin-b.example/step2') {
      return { status: 302, headers: { Location: 'https://origin-a.example/final' } }
    }
    return { status: 200, body: 'done' }
  })
  const roundTrip = await fetchSafeProbe('https://origin-a.example/step1', {
    headers: {
      Authorization: 'Bearer tok-123',
      Cookie: 's=xyz',
      'X-Api-Key': 'key-secret',
      'X-Internal-Tenant': 'acme-corp',
      'If-None-Match': '"etag-1"',
      Accept: 'application/json',
      'Accept-Language': 'en-US',
      'User-Agent': 'DS-Bot-Test/1.0',
    },
    lookup: async host => [{ address: host === 'origin-a.example' ? '93.184.216.34' : '93.184.216.35', family: 4 }],
    requestImpl: hopSpy.requestImpl,
  })
  assert.equal(roundTrip.finalUrl, 'https://origin-a.example/final')
  assert.equal(await readBoundedText(roundTrip.response), 'done')
  assert.equal(hopSpy.dialed.length, 3)

  // Hop 0 (initial origin-a): retains all headers.
  assert.equal(hopSpy.dialed[0].headers.Authorization, 'Bearer tok-123')
  assert.equal(hopSpy.dialed[0].headers['X-Api-Key'], 'key-secret')
  assert.equal(hopSpy.dialed[0].headers['X-Internal-Tenant'], 'acme-corp')

  // Hop 1 (origin-b) AND Hop 2 (back to origin-a): ALL sensitive/custom headers stripped, safe allowlist preserved!
  for (const hopIdx of [1, 2]) {
    const hdrs = hopSpy.dialed[hopIdx].headers
    assert.equal(hdrs.Authorization, undefined)
    assert.equal(hdrs.Cookie, undefined)
    assert.equal(hdrs['X-Api-Key'], undefined)
    assert.equal(hdrs['X-Internal-Tenant'], undefined)
    assert.equal(hdrs['If-None-Match'], undefined)
    assert.equal(hdrs.Accept, 'application/json')
    assert.equal(hdrs['Accept-Language'], 'en-US')
    assert.equal(hdrs['User-Agent'], 'DS-Bot-Test/1.0')
  }

  // 2. Same-origin redirect preserves Authorization & custom headers.
  const sameOriginSpy = makePinnedRequestSpy((entry) => {
    if (entry.url === 'https://origin-a.example/old') {
      return { status: 301, headers: { Location: 'https://origin-a.example/new' } }
    }
    return { status: 200, body: 'same-ok' }
  })
  const sameRes = await fetchSafeProbe('https://origin-a.example/old', {
    headers: { Authorization: 'Bearer same-tok', 'X-Custom-Token': 'stay' },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: sameOriginSpy.requestImpl,
  })
  assert.equal(await readBoundedText(sameRes.response), 'same-ok')
  assert.equal(sameOriginSpy.dialed[1].headers.Authorization, 'Bearer same-tok')
  assert.equal(sameOriginSpy.dialed[1].headers['X-Custom-Token'], 'stay')
})

// =============================================================================
// P2-8: Directory probe symlink non-following & visited/time traversal caps
// =============================================================================
test('P2-8: Folder probe refuses all symlinks (escape + internal + circular) and enforces visited-entry & time hard caps', async (t) => {
  const h = createHost(t)
  await h.rt.load()
  const { b1Dir, privDir } = h.dirs
  const realB1 = realpathSync(b1Dir)

  // Populate real files + escaping symlinks + internal symlinks + circular dir symlink.
  writeFileSync(join(b1Dir, 'real-01.txt'), 'ok')
  mkdirSync(join(b1Dir, 'sub'), { recursive: true })
  writeFileSync(join(b1Dir, 'sub', 'real-02.txt'), 'ok2')
  writeFileSync(join(privDir, 'vault.txt'), 'SECRET')
  symlinkSync(join(privDir, 'vault.txt'), join(b1Dir, 'escape-file.txt'))
  symlinkSync(privDir, join(b1Dir, 'escape-dir'))
  symlinkSync(join(b1Dir, 'real-01.txt'), join(b1Dir, 'internal-link.txt'))
  symlinkSync(b1Dir, join(b1Dir, 'sub', 'circular-loop'))

  const walk1 = h.rt.events.probes.walkFolderSafe(realB1, { maxDepth: 8, maxFiles: 100 })
  assert.deepEqual(Object.keys(walk1.snapshot).sort(), ['real-01.txt', 'sub/real-02.txt'])
  assert.equal(walk1.truncated, false)

  // Hard cap 1: maxVisitedEntries truncates cleanly without traversing entire tree.
  const bulkDir = join(b1Dir, 'bulk')
  mkdirSync(bulkDir, { recursive: true })
  for (let i = 0; i < 30; i += 1) {
    writeFileSync(join(bulkDir, `file-${String(i).padStart(2, '0')}.txt`), `data-${i}`)
  }
  const walkVisitedCap = h.rt.events.probes.walkFolderSafe(realpathSync(bulkDir), {
    maxVisitedEntries: 12,
    maxFiles: 500,
    maxWalkMs: 5000,
  })
  assert.equal(walkVisitedCap.truncated, true)
  assert.equal(walkVisitedCap.truncatedReason, 'max_visited')
  assert.ok(Object.keys(walkVisitedCap.snapshot).length <= 12)

  // Hard cap 2: maxWalkMs stops traversal deterministically when clock exceeds budget.
  let fakeClock = 1_000_000
  const walkTimeCap = h.rt.events.probes.walkFolderSafe(realpathSync(bulkDir), {
    maxVisitedEntries: 10_000,
    maxFiles: 500,
    maxWalkMs: 50,
    now: () => {
      fakeClock += 20
      return fakeClock
    },
  })
  assert.equal(walkTimeCap.truncated, true)
  assert.equal(walkTimeCap.truncatedReason, 'max_walk_ms')
  assert.ok(Object.keys(walkTimeCap.snapshot).length < 30)
})

// =============================================================================
// P2-9: External API dedup strictly isolated per principal.keyId
// =============================================================================
test('P2-9: External API POST /v1/events idempotency dedup isolates principals by keyId (no cross-token collision or probing)', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const principalA = { keyId: 'tok_alpha', name: 'Alpha CI', canAccessBot: () => true, canAccessRoom: () => true }
  const principalB = { keyId: 'tok_beta', name: 'Beta CI', canAccessBot: () => true, canAccessRoom: () => true }

  // Token A posts eventId='shared-id-1' for sourceId='ci'.
  const resA1 = await h.rt.eventsIngest(
    { sourceId: 'ci', eventType: 'deploy.done', eventId: 'shared-id-1', summary: 'Alpha deploy', botId: 'b1' },
    { keyId: principalA.keyId, tokenName: principalA.name, principal: principalA },
  )
  assert.equal(resA1.status, 'accepted')
  assert.ok(resA1.ledgerEventId)

  // Token B posts the EXACT SAME sourceId='ci' and eventId='shared-id-1' -> MUST NOT collide or leak Token A's eventId!
  const resB1 = await h.rt.eventsIngest(
    { sourceId: 'ci', eventType: 'deploy.done', eventId: 'shared-id-1', summary: 'Beta deploy', botId: 'b1' },
    { keyId: principalB.keyId, tokenName: principalB.name, principal: principalB },
  )
  assert.equal(resB1.status, 'accepted', 'different principal.keyId must never collide on dedupeKey')
  assert.notEqual(resB1.ledgerEventId, resA1.ledgerEventId, 'must allocate distinct ledgerEventId per principal')

  // Retries by each token deduplicate strictly within their own principal namespace!
  const resA2 = await h.rt.eventsIngest(
    { sourceId: 'ci', eventType: 'deploy.done', eventId: 'shared-id-1', summary: 'Alpha deploy retry', botId: 'b1' },
    { keyId: principalA.keyId, tokenName: principalA.name, principal: principalA },
  )
  const resB2 = await h.rt.eventsIngest(
    { sourceId: 'ci', eventType: 'deploy.done', eventId: 'shared-id-1', summary: 'Beta deploy retry', botId: 'b1' },
    { keyId: principalB.keyId, tokenName: principalB.name, principal: principalB },
  )
  assert.equal(resA2.status, 'duplicate')
  assert.equal(resA2.ledgerEventId, resA1.ledgerEventId)
  assert.equal(resB2.status, 'duplicate')
  assert.equal(resB2.ledgerEventId, resB1.ledgerEventId)
  assert.equal(h.followups.length, 2, 'exactly one delivery for Token A and one for Token B')
})
