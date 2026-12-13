import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { QuotaFailoverPool, quotaViewProvesHealthy } from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { readRouteAccountFingerprint } from '../src/host/local-agents/accounts.js'
import { parseCodexRateLimits, QuotaProbes } from '../src/host/local-agents/quota.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTurns } from '../src/host/turns.js'
import { createRuntime } from '../index.js'
import { derivePrivacyLists, manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const makeJwt = (payload) => {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig-${payload.jti ?? '1'}`
}

const writeCodexAuth = (dir, { accountId, sub, email, accessToken = 'tok-access-1', exp = 1_900_000_000, jti = '1' }) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({
    tokens: {
      account_id: accountId,
      access_token: accessToken,
      refresh_token: `rt-${accountId}-${jti}`,
      id_token: makeJwt({
        iss: 'https://auth.openai.com',
        sub,
        email,
        exp,
        jti,
        'https://api.openai.com/auth': {
          chatgpt_account_id: accountId,
          chatgpt_user_id: sub,
          chatgpt_plan_type: 'plus',
        },
      }),
    },
  }))
}

const writeAgyToken = (homeDir, { email, sub, accessToken = 'agy-at-1', refreshToken = 'agy-rt-1', expiry = '2026-12-20T00:00:00Z' }) => {
  const dir = join(homeDir, '.gemini', 'antigravity-cli')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'oauth',
    id_token_email: email,
    sub,
    token: {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expiry,
      expires_in: 3600,
    },
  }))
}

function makeTestHost({
  home,
  userHome,
  codexHome,
  now,
  readOnly = () => undefined,
  hasLoaded,
  teamWriteAccess,
  quotaBehavior = () => 'ok',
  profiles = [],
  bots = {},
} = {}) {
  const listeners = new Map()
  const adoptedListeners = new Set()
  const effects = []
  let registeredAdapter = null
  const spawnCounts = { opens: 0, prompts: 0 }

  const ctx = {
    logger: { warn() {}, info() {} },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const at = cur.indexOf(fn)
        if (at !== -1) cur.splice(at, 1)
      }
    },
    get(name) {
      if (name === 'llm') return ctx.llm
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    llm: {
      listProviders: () => [],
      registerAdapter(_routes, adapter) {
        registeredAdapter = adapter
        return Object.assign(() => {}, { replace() {} })
      },
    },
  }

  let saveCount = 0
  const rt = {
    ctx,
    home,
    config: {},
    state: {
      bots,
      rooms: {},
      localAgents: { custom: [], profiles, retiredProfiles: [], sessions: {}, windows: {} },
    },
    teamTools: [],
    warn() {},
    readOnly,
    ...(typeof hasLoaded === 'function' ? { hasLoaded } : {}),
    ...(typeof teamWriteAccess === 'function' ? { teamWriteAccess } : {}),
    onAdopted: (fn) => {
      adoptedListeners.add(fn)
      return () => adoptedListeners.delete(fn)
    },
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: id => Object.values(rt.state.bots).find(b => b.sessionId === id || b.id === id)?.id,
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId ?? b.id, b.id])),
    groupOwners: new Map(),
    pastOwners: new Map(),
    isBotSession: id => Object.values(bots).some(b => (b.sessionId ?? b.id) === id),
    noteFailure() {},
    switchJobs: () => [],
    userAnswered() {},
    holdKickoffAgain() {},
    releaseKickoff: async () => false,
    catalog: async () => {},
    load: async () => {},
    save: async () => { saveCount += 1 },
  }

  installTurns(rt)
  installLocalAgents(rt, {
    now,
    userHome,
    env: { CODEX_HOME: codexHome, HOME: userHome },
    findExecutable: cmd => ['codex', 'agy'].includes(cmd) ? join(home, 'mock-cli', cmd) : undefined,
    probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
    probeSignIn: async () => true,
    refreshSearchDirs: async () => {},
  })

  // Replace spawnEngine on the registered adapter with a deterministic in-process fake CLI.
  const origDeps = registeredAdapter.deps
  origDeps.spawnEngine = (_kind, route) => {
    let seq = 0
    return {
      route,
      async open() {
        spawnCounts.opens += 1
        const events = []
        const waiters = []
        const push = (ev) => {
          const w = waiters.shift()
          if (w) w(ev)
          else events.push(ev)
        }
        return {
          acpSessionId: `${route}-sess-${++seq}`,
          dead: false,
          push,
          next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))),
        }
      },
      async prompt(session) {
        spawnCounts.prompts += 1
        const mode = quotaBehavior(route)
        if (mode === 'partial') session.push({ type: 'text', text: 'partial output' })
        if (mode === 'quota' || mode === 'partial') {
          session.push({ type: 'error', error: { message: 'Usage limit reached. Resets in 20m.' } })
          return
        }
        session.push({ type: 'text', text: `ok-from-${route}` })
        session.push({ type: 'done' })
      },
      async closeSession(s) { s.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    }
  }
  origDeps.cwdFor = async () => home
  origDeps.probeCwd = () => mkdtempSync(join(home, 'probe-'))

  const emitTurnEndError = (sessionId, provider, error) => {
    const session = { id: sessionId, requestHeader: () => ({ config: { provider, model: 'default' } }) }
    for (const fn of listeners.get('session/event') ?? []) {
      fn(session, { type: 'turn/start', data: { turn: 1 } })
      fn(session, { type: 'turn/end', data: { reason: { kind: 'error', error } } })
    }
  }

  const runTurn = async (sessionId, provider) => {
    const chunks = []
    try {
      for await (const chunk of registeredAdapter.stream({
        sessionId,
        provider,
        model: 'default',
        messages: [{ id: `m-${Date.now()}-${Math.random()}`, role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })) {
        chunks.push(chunk)
      }
      return chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    } catch (error) {
      emitTurnEndError(sessionId, provider, { code: error.code ?? 'LOCAL_AGENT_QUOTA', status: error.status, message: error.message })
      throw error
    }
  }

  const dispose = async () => {
    for (const fn of effects) await fn?.()
  }

  return {
    rt,
    adapter: registeredAdapter,
    spawnCounts,
    get saveCount() { return saveCount },
    triggerAdopted() {
      for (const fn of adoptedListeners) fn()
    },
    runTurn,
    emitTurnEndError,
    complete(sessionId, provider) {
      const session = { id: sessionId, requestHeader: () => ({ config: { provider, model: 'default' } }) }
      for (const fn of listeners.get('session/event') ?? []) {
        fn(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      }
    },
    dispose,
  }
}

test('parseCodexRateLimits respects disabled windows and ordinaryUsageAllowed=false, and quotaViewProvesHealthy fails closed without valid fetchedAt', () => {
  const now = Date.parse('2026-12-13T08:00:00.000Z')

  // 1) Snapshot-level ordinaryUsageAllowed: false with usedPercent < 100 must NOT look healthy.
  const disallowed = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      ordinaryUsageAllowed: false,
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: Math.floor((now + 86_400_000) / 1000) },
    },
  })
  assert.equal(disallowed.status, 'ok')
  assert.equal(disallowed.ordinaryUsageAllowed, false)
  assert.equal(disallowed.groups[0].windows.every(w => w.disabled === true), true)
  assert.equal(quotaViewProvesHealthy({ ...disallowed, fetchedAt: now + 5_000 }, now), false)

  const pool = new QuotaFailoverPool({ now: () => now })
  pool.markExhausted('local-codex-cli', { error: { message: 'Usage limit reached. Resets in 30m.' } })
  assert.equal(pool.observeQuota('local-codex-cli', { ...disallowed, fetchedAt: now + 5_000 }), false)
  assert.equal(pool.isCoolingDown('local-codex-cli'), true, 'ordinaryUsageAllowed=false must not clear active cooldown')

  // 2) Window-level disabled: true with usedPercent < 100 must NOT prove healthy.
  const disabledWin = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      primary: { usedPercent: 20, disabled: true, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    },
  })
  assert.equal(disabledWin.groups[0].windows[0].disabled, true)
  assert.equal(quotaViewProvesHealthy({ ...disabledWin, fetchedAt: now + 5_000 }, now), false)

  // 3) quotaViewProvesHealthy with sinceMs > 0 MUST fail closed when fetchedAt is missing / null / NaN.
  const healthyBody = {
    status: 'ok',
    groups: [{ windows: [{ window: '5h', remainingFraction: 0.8, resetAt: now + 3_600_000, disabled: false }] }],
  }
  assert.equal(quotaViewProvesHealthy({ ...healthyBody, fetchedAt: undefined }, now), false, 'undefined fetchedAt must fail closed when sinceMs > 0')
  assert.equal(quotaViewProvesHealthy({ ...healthyBody, fetchedAt: null }, now), false, 'null fetchedAt must fail closed when sinceMs > 0')
  assert.equal(quotaViewProvesHealthy({ ...healthyBody, fetchedAt: Number.NaN }, now), false, 'NaN fetchedAt must fail closed when sinceMs > 0')
  assert.equal(quotaViewProvesHealthy({ ...healthyBody, fetchedAt: now - 1 }, now), false, 'older fetchedAt must fail closed')
  assert.equal(quotaViewProvesHealthy({ ...healthyBody, fetchedAt: now + 1 }, now), true, 'strictly newer finite fetchedAt proves healthy')
})

test('Codex and Antigravity external account swap re-evaluates and unlocks LOCAL_AGENT_QUOTA, same-account refresh stays blocked, and swapping back restores original cooldown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-acct-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home')
  const userHome = join(root, 'user-home')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(userHome, { recursive: true })

  let clock = Date.parse('2026-12-13T08:00:00.000Z')
  let activeCodexAccount = 'A'
  let activeAgyAccount = 'A'
  writeCodexAuth(codexHome, { accountId: 'acct-alpha-001', sub: 'user-alpha', email: 'alpha@example.com', accessToken: 'at-alpha-1', jti: '1' })
  writeAgyToken(userHome, { email: 'agy-a@example.com', sub: 'agy-sub-a', accessToken: 'agy-at-1', refreshToken: 'agy-rt-a' })

  const host = makeTestHost({
    home,
    userHome,
    codexHome,
    now: () => clock,
    bots: {
      bCodex: { id: 'bCodex', name: 'CodexBot', sessionId: 's-codex', model: 'local-codex-cli/default', appliedModel: 'local-codex-cli/default' },
      bAgy: { id: 'bAgy', name: 'AgyBot', sessionId: 's-agy', model: 'local-antigravity/default', appliedModel: 'local-antigravity/default' },
    },
    quotaBehavior: (route) => {
      if (route === 'local-codex-cli') return activeCodexAccount === 'A' ? 'quota' : 'ok'
      if (route === 'local-antigravity') return activeAgyAccount === 'A' ? 'quota' : 'ok'
      return 'ok'
    },
  })
  t.after(() => host.dispose())

  // 1) Codex Account A hits quota -> bot.blocked set + cooldown recorded for Account A.
  await assert.rejects(() => host.runTurn('s-codex', 'local-codex-cli'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.rt.state.bots.bCodex.blocked?.code, 'LOCAL_AGENT_QUOTA')
  const originalCodexUntil = clock + 20 * 60_000

  // 2) Same Codex Account A refreshes access_token / rotates id_token exp/jti -> stays blocked, ZERO CLI spawns!
  writeCodexAuth(codexHome, { accountId: 'acct-alpha-001', sub: 'user-alpha', email: 'alpha@example.com', accessToken: 'at-alpha-refreshed-2', exp: 1_999_999_999, jti: '2' })
  const promptsBeforeRefresh = host.spawnCounts.prompts
  await assert.rejects(() => host.runTurn('s-codex', 'local-codex-cli'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.spawnCounts.prompts, promptsBeforeRefresh, 'same-account token refresh must stay in cooldown without spawning CLI')
  assert.equal(host.rt.state.bots.bCodex.blocked?.code, 'LOCAL_AGENT_QUOTA')

  // 3) Externally switch Codex credential to Account B -> automatically recycles warm CLI worker, unlocks, and runs cleanly!
  activeCodexAccount = 'B'
  writeCodexAuth(codexHome, { accountId: 'acct-beta-002', sub: 'user-beta', email: 'beta@example.com', accessToken: 'at-beta-1', jti: '3' })
  const opensBeforeB = host.spawnCounts.opens
  const replyB = await host.runTurn('s-codex', 'local-codex-cli')
  assert.equal(replyB, 'ok-from-local-codex-cli')
  assert.ok(host.spawnCounts.opens > opensBeforeB, 'external account switch must recycle warm CLI session under the new account')
  assert.equal(host.rt.state.bots.bCodex.blocked, undefined, 'external account switch to B lifts A quota block')

  // 4) Switch BACK to exhausted Codex Account A (still before original 20m cooldownUntil) -> restores A cooldown and blocks with ZERO CLI prompts!
  clock += 5 * 60_000
  activeCodexAccount = 'A'
  writeCodexAuth(codexHome, { accountId: 'acct-alpha-001', sub: 'user-alpha', email: 'alpha@example.com', accessToken: 'at-alpha-3', jti: '4' })
  const promptsBeforeSwapBack = host.spawnCounts.prompts
  await assert.rejects(() => host.runTurn('s-codex', 'local-codex-cli'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.spawnCounts.prompts, promptsBeforeSwapBack, 'swapping back to exhausted A must block without hitting upstream')
  const restoredStatus = host.rt.localAgentQuotaBlockMeta?.('local-codex-cli')
  assert.equal(restoredStatus?.cooldownUntil, originalCodexUntil, 'swapping back to A must preserve its original cooldownUntil')

  // 5) Advance past A's original cooldownUntil -> block lifts and A can run again!
  clock = originalCodexUntil + 1_000
  activeCodexAccount = 'A-recovered'
  const replyARecovered = await host.runTurn('s-codex', 'local-codex-cli')
  assert.equal(replyARecovered, 'ok-from-local-codex-cli')
  assert.equal(host.rt.state.bots.bCodex.blocked, undefined)

  // 6) Antigravity: Account A exhausts -> same-account access_token refresh stays blocked -> external swap to B unlocks!
  await assert.rejects(() => host.runTurn('s-agy', 'local-antigravity'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.rt.state.bots.bAgy.blocked?.code, 'LOCAL_AGENT_QUOTA')

  writeAgyToken(userHome, { email: 'agy-a@example.com', sub: 'agy-sub-a', accessToken: 'agy-at-refreshed-2', refreshToken: 'agy-rt-a', expiry: '2026-12-21T00:00:00Z' })
  const agyPromptsBeforeRefresh = host.spawnCounts.prompts
  await assert.rejects(() => host.runTurn('s-agy', 'local-antigravity'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.spawnCounts.prompts, agyPromptsBeforeRefresh, 'Antigravity same-account token refresh must stay blocked')

  activeAgyAccount = 'B'
  writeAgyToken(userHome, { email: 'agy-b@example.com', sub: 'agy-sub-b', accessToken: 'agy-at-b1', refreshToken: 'agy-rt-b' })
  const agyReplyB = await host.runTurn('s-agy', 'local-antigravity')
  assert.equal(agyReplyB, 'ok-from-local-antigravity')
  assert.equal(host.rt.state.bots.bAgy.blocked, undefined)
})

test('persisted quota cooldowns survive cold restart without leaking plaintext secrets, self-heal on swap, and restore cooldown on swap-back', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-restart-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home')
  const userHome = join(root, 'user-home')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(userHome, { recursive: true })

  let clock = Date.parse('2026-12-13T09:00:00.000Z')
  const secretEmail = 'secret-alice-private@example.com'
  const secretAccess = 'tok-super-secret-access-token-xyz'
  const secretAccountId = 'acct-secret-alpha-999'
  writeCodexAuth(codexHome, { accountId: secretAccountId, sub: 'sub-secret-alpha', email: secretEmail, accessToken: secretAccess })

  const bootWithRealStore = async ({ quotaBehavior }) => {
    const listeners = new Map()
    const effects = []
    let registeredAdapter = null
    const spawnCounts = { opens: 0, prompts: 0 }
    const ctx = {
      logger: { warn() {}, info() {} },
      on(event, fn) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      get(name) { return name === 'llm' ? ctx.llm : undefined },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') effects.push(dispose)
      },
      llm: {
        listProviders: () => [],
        registerAdapter(_routes, adapter) { registeredAdapter = adapter; return () => {} },
      },
    }
    const rt = {
      ctx,
      home,
      statePath: join(home, 'state.json'),
      config: {},
      teamTools: [],
      warn() {},
      noteFailure() {},
      switchJobs: () => [],
      userAnswered() {},
      holdKickoffAgain() {},
      releaseKickoff: async () => false,
      catalog: async () => {},
    }
    installStore(rt)
    await rt.load()
    if (!rt.state.bots.b1) {
      rt.state.bots.b1 = { id: 'b1', name: 'Coder', sessionId: 's1', model: 'local-codex-cli/default', appliedModel: 'local-codex-cli/default' }
      await rt.save()
    }
    rt.isBotSession = id => id === 's1'
    rt.chatOwners = new Map([['s1', 'b1']])
    rt.groupOwners = new Map()
    rt.pastOwners = new Map()
    rt.selfOf = id => (id === 's1' ? 'b1' : undefined)
    rt.chatOf = () => 's1'

    installTurns(rt)
    installLocalAgents(rt, {
      now: () => clock,
      userHome,
      env: { ...process.env, CODEX_HOME: codexHome, HOME: userHome },
      findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    await rt.load()

    registeredAdapter.deps.spawnEngine = (_kind, route) => ({
      route,
      async open() {
        spawnCounts.opens += 1
        const events = []
        const waiters = []
        const push = (ev) => { const w = waiters.shift(); if (w) w(ev); else events.push(ev) }
        return { acpSessionId: `${route}-1`, dead: false, push, next: () => (events.length ? Promise.resolve(events.shift()) : new Promise(r => waiters.push(r))) }
      },
      async prompt(session) {
        spawnCounts.prompts += 1
        if (quotaBehavior() === 'quota') {
          session.push({ type: 'error', error: { message: 'Usage limit reached. Resets in 20m.' } })
          return
        }
        session.push({ type: 'text', text: 'cold-restart-ok' })
        session.push({ type: 'done' })
      },
      async closeSession(s) { s.dead = true },
      async close() {},
      forget() {},
      abortSession() {},
    })
    registeredAdapter.deps.cwdFor = async () => home
    registeredAdapter.deps.probeCwd = () => mkdtempSync(join(home, 'probe-'))

    const runTurn = async () => {
      const chunks = []
      try {
        for await (const chunk of registeredAdapter.stream({
          sessionId: 's1',
          provider: 'local-codex-cli',
          model: 'default',
          messages: [{ id: `m-${Date.now()}-${Math.random()}`, role: 'user', content: [{ type: 'text', text: 'go' }] }],
        })) chunks.push(chunk)
        return chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      } catch (error) {
        const session = { id: 's1', requestHeader: () => ({ config: { provider: 'local-codex-cli', model: 'default' } }) }
        for (const fn of listeners.get('session/event') ?? []) {
          fn(session, { type: 'turn/start', data: { turn: 1 } })
          fn(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: error.code ?? 'LOCAL_AGENT_QUOTA', message: error.message } } } })
        }
        throw error
      }
    }

    const dispose = async () => {
      await rt.save()
      for (const fn of effects) await fn?.()
    }
    return { rt, spawnCounts, runTurn, dispose }
  }

  // Boot 1: Account A exhausts quota and persists to state.json.
  const boot1 = await bootWithRealStore({ quotaBehavior: () => 'quota' })
  await assert.rejects(() => boot1.runTurn(), { code: 'LOCAL_AGENT_QUOTA' })
  const expectedUntil = clock + 20 * 60_000
  await boot1.dispose()

  // Verify state.json on disk carries NO plaintext email, token, or raw account_id.
  const rawDisk = readFileSync(join(home, 'state.json'), 'utf8')
  assert.equal(rawDisk.includes(secretEmail), false, 'state.json must never store plaintext email')
  assert.equal(rawDisk.includes(secretAccess), false, 'state.json must never store plaintext access_token')
  assert.equal(rawDisk.includes(secretAccountId), false, 'state.json must never store raw account_id')

  // Boot 2 (cold restart while STILL on Account A before cooldownUntil): must stay blocked with ZERO CLI spawns.
  clock += 2 * 60_000
  const boot2 = await bootWithRealStore({ quotaBehavior: () => 'ok' })
  await assert.rejects(() => boot2.runTurn(), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(boot2.spawnCounts.prompts, 0, 'cold restart on same exhausted Account A must keep blocking')
  assert.equal(boot2.rt.state.bots.b1.blocked?.code, 'LOCAL_AGENT_QUOTA')
  await boot2.dispose()

  // Boot 3 (swap credential to Account B while stopped -> cold restart self-heals & unlocks!).
  writeCodexAuth(codexHome, { accountId: 'acct-beta-222', sub: 'sub-beta', email: 'beta@example.com', accessToken: 'at-beta' })
  const boot3 = await bootWithRealStore({ quotaBehavior: () => 'ok' })
  assert.equal(boot3.rt.state.bots.b1.blocked, undefined, 'cold restart after external swap to B must lift stale block')
  assert.equal(await boot3.runTurn(), 'cold-restart-ok')

  // Still inside Boot 3: swap BACK to Account A -> restores original cooldownUntil from persisted state!
  writeCodexAuth(codexHome, { accountId: secretAccountId, sub: 'sub-secret-alpha', email: secretEmail, accessToken: secretAccess })
  const promptsBeforeBack = boot3.spawnCounts.prompts
  await assert.rejects(() => boot3.runTurn(), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(boot3.spawnCounts.prompts, promptsBeforeBack, 'swap-back to A after cold restart must still block')
  assert.equal(boot3.rt.localAgentQuotaBlockMeta?.('local-codex-cli')?.cooldownUntil, expectedUntil)
  await boot3.dispose()
})

test('multi-bot/profile isolation, read-only safety, and unknown-fingerprint fail-closed are strictly preserved', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-iso-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home')
  const userHome = join(root, 'user-home')
  const codexHome = join(userHome, '.codex')
  const workProfileDir = join(root, 'codex-work')
  mkdirSync(home, { recursive: true })
  mkdirSync(userHome, { recursive: true })

  let clock = Date.parse('2026-12-13T10:00:00.000Z')
  writeCodexAuth(codexHome, { accountId: 'acct-global-a', sub: 'sub-global-a', email: 'ga@example.com' })
  writeCodexAuth(workProfileDir, { accountId: 'acct-work-a', sub: 'sub-work-a', email: 'wa@example.com' })
  writeAgyToken(userHome, { email: 'agy-a@example.com', sub: 'agy-sub-a' })

  let quotaMode = 'quota'
  let readOnlyReason = undefined
  const host = makeTestHost({
    home,
    userHome,
    codexHome,
    now: () => clock,
    readOnly: () => readOnlyReason,
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: workProfileDir }],
    bots: {
      bGlobal: { id: 'bGlobal', name: 'GlobalCodex', sessionId: 's-g', model: 'local-codex-cli/default', appliedModel: 'local-codex-cli/default' },
      bWork: { id: 'bWork', name: 'WorkCodex', sessionId: 's-w', model: 'local-codex-cli@work/default', appliedModel: 'local-codex-cli@work/default' },
      bAgy: { id: 'bAgy', name: 'AgyBot', sessionId: 's-a', model: 'local-antigravity/default', appliedModel: 'local-antigravity/default' },
    },
    quotaBehavior: () => quotaMode,
  })
  t.after(() => host.dispose())

  // Exhaust all 3 routes.
  await assert.rejects(() => host.runTurn('s-g', 'local-codex-cli'), { code: 'LOCAL_AGENT_QUOTA' })
  await assert.rejects(() => host.runTurn('s-w', 'local-codex-cli@work'), { code: 'LOCAL_AGENT_QUOTA' })
  await assert.rejects(() => host.runTurn('s-a', 'local-antigravity'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.rt.state.bots.bGlobal.blocked?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(host.rt.state.bots.bWork.blocked?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(host.rt.state.bots.bAgy.blocked?.code, 'LOCAL_AGENT_QUOTA')

  // 1) Unknown / missing credential file on global Codex -> fail-closed (must NOT clear block or cooldown).
  unlinkSync(join(codexHome, 'auth.json'))
  const promptsBeforeMissing = host.spawnCounts.prompts
  await assert.rejects(() => host.runTurn('s-g', 'local-codex-cli'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(host.spawnCounts.prompts, promptsBeforeMissing, 'missing/unknown fingerprint must fail closed')
  assert.equal(host.rt.state.bots.bGlobal.blocked?.code, 'LOCAL_AGENT_QUOTA')

  // 2) Read-only mode: swapping global Codex to Account B must NOT mutate bot.blocked or call rt.save().
  writeCodexAuth(codexHome, { accountId: 'acct-global-b', sub: 'sub-global-b', email: 'gb@example.com' })
  readOnlyReason = 'another host holds state.lock'
  const savesBeforeRo = host.saveCount
  host.rt.reconcileLocalAgentQuota?.('local-codex-cli')
  assert.equal(host.saveCount, savesBeforeRo, 'read-only host must never save')
  assert.equal(host.rt.state.bots.bGlobal.blocked?.code, 'LOCAL_AGENT_QUOTA', 'read-only host must not mutate persisted bot.blocked')

  // 3) Writable mode: reconcile global Codex (now Account B) lifts ONLY bGlobal, leaving bWork and bAgy untouched!
  readOnlyReason = undefined
  quotaMode = 'ok'
  host.rt.reconcileLocalAgentQuota?.('local-codex-cli')
  assert.equal(host.rt.state.bots.bGlobal.blocked, undefined, 'global Codex bot unblocked after swapping global account')
  assert.equal(host.rt.state.bots.bWork.blocked?.code, 'LOCAL_AGENT_QUOTA', 'isolated @work profile bot stays blocked')
  assert.equal(host.rt.state.bots.bAgy.blocked?.code, 'LOCAL_AGENT_QUOTA', 'Antigravity bot stays blocked')
})

const primary = 'local-codex-cli'
const backup = 'local-codex-cli@work'
const quotaError = { code: 'LOCAL_AGENT_QUOTA', message: 'Usage limit reached. Resets in 20m.' }
const fixtureTime = Date.parse('2026-12-13T08:00:00Z')

async function quotaHost(t, { profile = false, blocked, quotaBehavior, readOnly, hasLoaded, teamWriteAccess } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-r2-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const codexHome = join(userHome, '.codex')
  const work = join(root, 'work')
  mkdirSync(home)
  const change = (id, route = primary) => writeCodexAuth(route === backup ? work : codexHome, { accountId: id, sub: id })
  change('first')
  if (profile) change('sibling', backup)
  const bot = { id: 'b', name: 'Bot', sessionId: 's', model: primary + '/default', ...(blocked ? { blocked } : {}) }
  const host = makeTestHost({
    home, userHome, codexHome, bots: { b: bot }, quotaBehavior, readOnly, hasLoaded, teamWriteAccess, now: () => fixtureTime,
    profiles: profile ? [{ id: 'work', baseRoute: primary, name: 'Work', configDir: work }] : [],
  })
  t.after(async () => {
    await host.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  return { ...host, bot, change, home, userHome, codexHome, state: host.rt.state.localAgents }
}

test('R2 refresh retains the base and profile cooldowns and the archived account', async t => {
  const { rt, adapter, state, change } = await quotaHost(t, { profile: true })
  const exhaust = route => adapter.deps.onQuotaExhausted(route, { error: quotaError })
  exhaust(primary)
  change('second')
  rt.reconcileLocalAgentQuota(primary)
  exhaust(primary)
  exhaust(backup)
  const saved = structuredClone(state.quotaCooldowns)
  const list = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.ok(list.detected.find(a => a.route === primary).cooldown)
  assert.ok(list.profiles.find(a => a.route === backup).cooldown)
  change('first')
  rt.reconcileLocalAgentQuota(primary)
  assert.equal(Object.keys(state.quotaCooldowns.byAccount).length, 3)
  assert.deepEqual(state.quotaCooldowns.byAccount, saved.byAccount)
  assert.ok(rt.localAgentQuotaBlockMeta(primary).cooldownUntil)
})

for (const method of ['stream', 'ask']) {
  test(`R2 ${method} quota belongs to the account that started the request`, async t => {
    const host = await quotaHost(t, { quotaBehavior: () => { host.change('second'); return 'quota' } })
    const { rt, adapter, state, bot } = host
    const original = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
    const run = () => method === 'stream' ? host.runTurn('s', primary)
      : adapter.ask('s', { route: primary, model: 'default', prompt: 'hello', system: '' })
    await assert.rejects(run, { code: 'LOCAL_AGENT_QUOTA' })
    const entry = Object.values(state.quotaCooldowns.byAccount)[0]
    assert.equal(entry.accountFingerprint, original)
    if (bot.blocked) assert.equal(bot.blocked.accountFingerprint, original)
    rt.reconcileLocalAgentQuota(primary)
    assert.equal(bot.blocked, undefined)
    assert.equal(state.quotaCooldowns.byRoute[primary], undefined)
    host.change('first')
    rt.reconcileLocalAgentQuota(primary)
    assert.equal(rt.localAgentQuotaBlockMeta(primary).cooldownUntil, entry.cooldownUntil)
  })

  test(`R2 ${method} late success does not clear a different account's block on return`, async t => {
    const host = await quotaHost(t, { quotaBehavior: () => {
      host.change('first')
      host.bot.blocked = { ...original }
      return 'ok'
    } })
    const { rt, adapter, bot, state } = host
    adapter.deps.onQuotaExhausted(primary, { error: quotaError })
    const original = { code: quotaError.code, provider: primary, sessionId: 's', ...rt.localAgentQuotaBlockMeta(primary) }
    host.change('second')
    rt.reconcileLocalAgentQuota(primary)
    if (method === 'stream') {
      await host.runTurn('s', primary)
      host.complete('s', primary)
    } else await adapter.ask('s', { route: primary, model: 'default', prompt: 'hello', system: '' })
    rt.reconcileLocalAgentQuota(primary)
    assert.deepEqual(bot.blocked, original)
    assert.equal(state.quotaCooldowns.byRoute[primary]?.accountFingerprint, original.accountFingerprint)
  })
}

for (const late of [true, false]) {
  test(`R2 a switch during a stream cannot block the new account on ${late ? 'a late quota error' : 'worker exit'}`, async t => {
    const host = await quotaHost(t, { quotaBehavior: () => {
      host.change('second')
      host.rt.reconcileLocalAgentQuota(primary)
      return 'quota'
    } })
    const before = host.rt.localAgentQuotaBlockMeta(primary).accountFingerprint
    // Either the worker exits first or an already queued quota event wins.
    const closing = Promise.withResolvers()
    if (late) host.adapter.closeRoute = () => closing.promise
    try {
      await assert.rejects(() => host.runTurn('s', primary), { code: late ? 'LOCAL_AGENT_QUOTA' : 'LOCAL_AGENT_EXIT' })
      assert.equal(host.bot.blocked, undefined)
      if (late) assert.equal(Object.values(host.state.quotaCooldowns.byAccount)[0].accountFingerprint, before)
    } finally {
      closing.resolve()
      await host.rt.reconcileLocalAgentQuota(primary)
    }
  })
}

test('R2 an old exhaustion after a resync cannot replace the current cooldown', () => {
  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  pool.syncAccount(primary, 'first')
  pool.syncAccount(primary, 'second')
  const current = pool.markExhausted(primary, { accountFingerprint: 'second', error: quotaError })
  pool.markExhausted(primary, { accountFingerprint: 'first', error: quotaError })
  assert.deepEqual(pool.cooldownOf(primary), current)
  assert.equal(Object.keys(pool.exportState().byAccount).length, 2)
})

for (const method of ['stream', 'ask', 'standby']) {
  test(`R2 ${method} recycles a changed sibling before use, never on standby`, async t => {
    const host = await quotaHost(t, { profile: true, quotaBehavior: route => {
      if (route === backup) return 'ok'
      host.change('replacement', backup)
      return method === 'standby' ? 'partial' : 'quota'
    } })
    const { adapter } = host
    adapter.deps.onQuotaExhausted(backup, { error: quotaError })
    const closed = []
    const closeRoute = adapter.closeRoute.bind(adapter)
    adapter.closeRoute = async (route, ...args) => { closed.push(route); await closeRoute(route, ...args) }
    if (method === 'standby') {
      await assert.rejects(() => host.runTurn('s', primary), { code: 'LOCAL_AGENT_QUOTA' })
      assert.equal(closed.includes(backup), false)
    }
    const result = method === 'ask'
      ? await adapter.ask('s', { route: primary, model: 'default', prompt: 'hello', system: '' })
      : await host.runTurn('s', primary)
    assert.equal(result, 'ok-from-' + backup)
    assert.equal(closed.filter(route => route === backup).length, 1)
  })
}

test('R2 legacy quota blocks recover without removing a current cooldown', async t => {
  const legacy = () => ({ code: quotaError.code, provider: primary, sessionId: 's', at: fixtureTime - 1000 })
  const { bot, rt, adapter } = await quotaHost(t, { blocked: legacy() })
  assert.equal(bot.blocked, undefined, 'a legacy block with no active cooldown must not survive upgrade')
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  bot.blocked = legacy()
  rt.reconcileLocalAgentQuota(primary)
  assert.ok(bot.blocked, 'a real cooldown still blocks')
})

test('R2 the last rollback write is cleared only after route shutdown', async t => {
  const { adapter, rt, state, change } = await quotaHost(t)
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  const record = { route: primary, cliSessionId: 'previous' }
  state.sessions.s = record
  const closing = Promise.withResolvers()
  let started = false
  adapter.closeRoute = async () => {
    started = true
    await closing.promise
    state.sessions.s = { ...record }
  }
  change('second')
  const pending = rt.reconcileLocalAgentQuota(primary)
  try {
    assert.equal(state.sessions.s, record)
    assert.equal(started, true)
  } finally { closing.resolve() }
  await pending
  assert.equal(state.sessions.s, undefined)
})

test('R2 newest readable Antigravity identity wins over legacy files', async t => {
  const { rt, userHome } = await quotaHost(t)
  const route = 'local-antigravity'
  writeAgyToken(userHome, { sub: 'old' })
  const before = rt.localAgentQuotaBlockMeta(route).accountFingerprint
  const folder = join(userHome, '.gemini', 'antigravity-acp')
  mkdirSync(folder, { recursive: true })
  const newer = join(folder, 'acp_token.json')
  writeFileSync(newer, JSON.stringify({ sub: 'new' }))
  utimesSync(newer, 2_000_000_000, 2_000_000_000)
  assert.notEqual(rt.localAgentQuotaBlockMeta(route).accountFingerprint, before)
  writeFileSync(newer, '{')
  assert.equal(rt.localAgentQuotaBlockMeta(route).accountFingerprint, before)
})

for (const [id, variable, dir, filename, identity] of [
  ['codex-cli', 'OPENAI_API_KEY', '.codex', 'auth.json', { account_id: 'local' }],
  ['claude-code', 'ANTHROPIC_API_KEY', '.claude', '.credentials.json', { claudeAiOauth: { accountUuid: 'local' } }],
  ['grok-cli', 'XAI_API_KEY', '.grok', 'auth.json', { work: { email: 'local@example.test' } }],
]) {
  if (id !== 'codex-cli') test(`R2 ${id} file identity survives token refresh and detects a switch`, async t => {
    const { home, userHome } = await quotaHost(t)
    const profileDir = join(userHome, dir)
    mkdirSync(profileDir, { recursive: true })
    const read = (account, token) => {
      const value = id === 'claude-code'
        ? { claudeAiOauth: { accountUuid: account, accessToken: token } }
        : { work: { email: account + '@example.test', key: token } }
      writeFileSync(join(profileDir, filename), JSON.stringify(value))
      return readRouteAccountFingerprint({ id, profile: true, profileDir }, { home: userHome, env: {}, stateDir: home })
    }
    const original = read('first', 'one')
    assert.ok(original)
    assert.equal(read('first', 'two'), original)
    assert.notEqual(read('second', 'three'), original)
  })

  test(`R2 ${id} detects configured identities without crossing profile boundaries`, async t => {
    const { home, userHome } = await quotaHost(t)
    const spec = { id }
    const read = (config, env = {}) => readRouteAccountFingerprint(config, { home: userHome, env, stateDir: home })
    const file = join(userHome, dir, filename)
    if (id === 'codex-cli') unlinkSync(file)
    const first = read(spec, { [variable]: 'fixture-one' })
    assert.ok(first)
    assert.notEqual(read(spec, { [variable]: 'fixture-two' }), first)
    assert.equal(read({ ...spec, env: { [variable]: 'fixture-one' } }, { [variable]: 'fixture-two' }), first)
    assert.equal(read({ ...spec, profile: true, profileDir: join(home, 'empty') }, { [variable]: 'fixture-one' }), null)
    mkdirSync(join(userHome, dir), { recursive: true })
    writeFileSync(file, JSON.stringify(identity))
    assert.ok(read(spec))
    assert.notEqual(read(spec), first)
  })
}

test('R2 fingerprints persist per host with a private key and read-only hosts do not create one', async t => {
  const first = await quotaHost(t)
  const second = await quotaHost(t)
  const fingerprint = host => host.rt.localAgentQuotaBlockMeta(primary)?.accountFingerprint
  const a = fingerprint(first)
  assert.ok(a)
  assert.notEqual(fingerprint(second), a)
  const key = join(first.home, 'quota-fingerprint.key')
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600)
  assert.equal(readRouteAccountFingerprint({ id: 'codex-cli' }, { home: first.userHome, stateDir: first.home, env: {}, readOnly: true }), a)
  const viewer = await quotaHost(t, { readOnly: () => 'read-only' })
  assert.equal(fingerprint(viewer), undefined)
  assert.throws(() => statSync(join(viewer.home, 'quota-fingerprint.key')), { code: 'ENOENT' })
})

const liveQuota = (allowed, secondary = false, disabled = false) => parseCodexRateLimits({
  primary: { usedPercent: 20, windowDurationMins: 300 },
  ...(secondary ? { secondary: { usedPercent: 30, windowDurationMins: 10080, disabled } } : {}),
  ...(allowed === undefined ? {} : { ordinaryUsageAllowed: allowed }),
}, { source: 'live' })

test('R2 partial live readings retain ordinary usage denial until explicit recovery', () => {
  const probes = new QuotaProbes()
  const denied = liveQuota(false, true)
  probes.ingestLive(primary, denied.groups[0].windows, denied)
  const update = liveQuota(undefined)
  const partial = probes.ingestLive(primary, update.groups[0].windows, update)
  assert.equal(partial.ordinaryUsageAllowed, false)
  assert.ok(partial.groups[0].windows.every(w => w.disabled))
  assert.equal(quotaViewProvesHealthy(partial), false)
})

test('R2 single-window recovery clears only disabled flags imposed by the account', () => {
  for (const explicit of [false, true]) {
    const probes = new QuotaProbes()
    const denied = liveQuota(false, true, explicit)
    probes.ingestLive(primary, denied.groups[0].windows, denied)
    const recovered = liveQuota(true)
    const view = probes.ingestLive(primary, recovered.groups[0].windows, recovered)
    assert.equal(view.groups[0].windows[1].disabled, explicit)
    assert.equal(view.groups[0].windows[1].remainingFraction, explicit ? null : 0.7)
  }
})

for (const fallback of ['unsupported', 'error', 'aborted']) {
  test(`R2 ${fallback} last-good fallback retains ordinary usage denial`, async () => {
    const probes = new QuotaProbes()
    await probes.read(primary, { probe: () => liveQuota(false, true) })
    const pending = probes.read(primary, {
      refresh: true,
      probe: () => fallback === 'unsupported' ? { status: 'unsupported', unsupportedReason: 'api-key' } : { status: 'error' },
    })
    if (fallback === 'aborted') probes.invalidate(primary, { dropLastGood: false })
    const view = await pending
    assert.equal(view.status, 'ok')
    assert.equal(view.ordinaryUsageAllowed, false)
    assert.equal(quotaViewProvesHealthy(view), false)
  })
}

test('R3 quota-fingerprint.key is registered in STORAGE_MANIFEST and fenced by real privacy.js across read, write, bash, and run_code', async (t) => {
  const entry = manifestEntry('quota-fingerprint.key')
  assert.ok(entry, 'quota-fingerprint.key must be registered in STORAGE_MANIFEST')
  assert.equal(entry.scope, 'bot-home')
  assert.equal(entry.kind, 'file')
  assert.equal(entry.owner, 'src/host/local-agents/accounts.js')
  assert.equal(entry.writeLeaseRequired, true)
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.moveWithData, true)
  assert.equal(entry.privacyClass, 'unambiguous')
  assert.equal(entry.privacyTier, 'host')
  assert.equal(entry.privacyShared, true)

  const lists = derivePrivacyLists()
  assert.ok(lists.hostProtectedBotHomeFiles.includes('quota-fingerprint.key'), 'hostProtectedBotHomeFiles missing quota-fingerprint.key')
  assert.ok(lists.sharedBotHomeFiles.includes('quota-fingerprint.key'), 'sharedBotHomeFiles missing quota-fingerprint.key')
  assert.ok(lists.hostUnambiguousFiles.includes('quota-fingerprint.key'), 'hostUnambiguousFiles missing quota-fingerprint.key')
  assert.ok(lists.hostRunCodeHomeFileNames.includes('quota-fingerprint.key'), 'hostRunCodeHomeFileNames missing quota-fingerprint.key')

  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-priv-'))
  const home = join(root, 'bot')
  const team = join(home, 'workspace')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(home, 'quota-fingerprint.key'), Buffer.alloc(32, 7), { mode: 0o600 })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const ctx = fakeContext()
  const agentB = {
    id: 'b',
    session: { id: 'b', header: { cwd: team }, requestHeader: () => undefined, deriveMessages: () => [] },
    status: 'idle',
    followup() {},
    steer() {},
    inject() {},
    cancel() {},
    async whenIdle() {},
    inbox: { nextStep: [], nextTurn: [], remove() {} },
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: team, title: 'DS Bot' }),
      list: () => [{ id: 'w1', path: team, title: 'DS Bot' }],
      resolveByPath: async () => ({ id: 'w1', path: team, title: 'DS Bot' }),
      archiveSession: async () => {},
    },
    sessionController: {
      resolveAgent: async () => ({ agent: agentB }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const guard = ctx.listeners.get('tools/execute')[0]
  const run = async (name, args) => {
    let ran = false
    const exec = { name, arguments: args, agent: agentB, callId: 'c1', signal: AbortSignal.timeout(10_000) }
    try {
      await guard(exec, async () => { ran = true })
      return { ran }
    } catch (error) {
      return { ran, error: error.message }
    }
  }

  const keyPath = join(home, 'quota-fingerprint.key')
  for (const [toolName, args] of [
    ['read', { file_path: keyPath }],
    ['write', { file_path: keyPath, content: 'x'.repeat(32) }],
    ['bash', { command: `cat ${keyPath}` }],
    ['run_code', { code: `const k = await tools.read({ file_path: "${keyPath.replaceAll('\\', '\\\\')}" }); return k` }],
  ]) {
    const res = await run(toolName, args)
    assert.equal(res.ran, false, `${toolName} must be blocked from accessing quota-fingerprint.key`)
  }
})

test('R3 readAccountFingerprint and reconcileRouteQuotaAccount respect hasLoaded=false and teamWriteAccess=undefined lease guards', async (t) => {
  let loaded = false
  let lease = undefined
  const host = await quotaHost(t, {
    hasLoaded: () => loaded,
    teamWriteAccess: () => lease,
  })
  const keyPath = join(host.home, 'quota-fingerprint.key')

  // 1) Before rt.load() finishes (hasLoaded === false), key must NOT be created and reconcile must be read-only.
  assert.equal(host.rt.localAgentQuotaBlockMeta(primary), undefined)
  host.rt.reconcileLocalAgentQuota(primary)
  assert.throws(() => statSync(keyPath), { code: 'ENOENT' }, 'must not create quota-fingerprint.key before rt.load() completes')
  assert.equal(host.saveCount, 0)

  // 2) After load finishes, when write lease is absent (teamWriteAccess() === undefined), key must STILL NOT be created
  //    and quota exhaustion must NOT mutate store or save.
  loaded = true
  assert.equal(host.rt.localAgentQuotaBlockMeta(primary), undefined)
  host.rt.reconcileLocalAgentQuota(primary)
  host.adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  assert.throws(() => statSync(keyPath), { code: 'ENOENT' }, 'must not create quota-fingerprint.key while write lease is missing')
  assert.equal(host.state.quotaCooldowns, undefined)
  assert.equal(host.saveCount, 0)

  // 3) Once write lease is granted, key is created 0600 and stable fingerprint is computed.
  lease = 'locked'
  const fp1 = host.rt.localAgentQuotaBlockMeta(primary)?.accountFingerprint
  assert.ok(fp1, 'must compute fingerprint once write lease is acquired')
  if (process.platform !== 'win32') assert.equal(statSync(keyPath).mode & 0o777, 0o600)
  const fp2 = host.rt.localAgentQuotaBlockMeta(primary)?.accountFingerprint
  assert.equal(fp2, fp1)
})

test('R3 hydrateQuotaCooldowns clears in-memory cooldowns, accountCooldowns, and history when external onAdopted drops quotaCooldowns', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, state, change } = host

  // 1) Exhaust account 'first', switch to 'second' and exhaust 'second' too so cooldowns, accountCooldowns, and history are all populated.
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  change('second')
  rt.reconcileLocalAgentQuota(primary)
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  assert.ok(state.quotaCooldowns?.byRoute?.[primary], 'active route cooldown must be persisted')
  assert.equal(Object.keys(state.quotaCooldowns?.byAccount ?? {}).length, 2, 'both accounts must be persisted in byAccount')
  assert.ok(rt.localAgentQuotaBlockMeta(primary)?.cooldownUntil, 'in-memory active cooldown must be present')

  // 2) Simulate another host clearing the last cooldown (`delete store().quotaCooldowns`) and adopting external state.json.
  delete state.quotaCooldowns
  host.triggerAdopted()

  // 3) Active cooldowns must be cleared in memory immediately.
  assert.equal(rt.localAgentQuotaBlockMeta(primary)?.cooldownUntil, undefined, 'active cooldown must be cleared after adopting empty quotaCooldowns')
  assert.equal(state.quotaCooldowns, undefined, 'adopting empty quotaCooldowns must not re-persist stale cooldowns')

  // 4) Switching back to account 'first' must NOT resurrect old accountCooldowns or history, nor write them back to state.
  change('first')
  rt.reconcileLocalAgentQuota(primary)
  assert.equal(rt.localAgentQuotaBlockMeta(primary)?.cooldownUntil, undefined, 'archived accountCooldowns and history for account first must be cleared after adopting empty quotaCooldowns')
  assert.equal(state.quotaCooldowns, undefined, 'reconcile after empty adoption must not write stale cooldowns back to store')
})
