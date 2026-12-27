import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_COOLDOWN_MS, QuotaFailoverPool, parseQuotaCooldownMs, quotaViewProvesHealthy } from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import * as accounts from '../src/host/local-agents/accounts.js'
import { parseCodexRateLimits, QuotaProbes } from '../src/host/local-agents/quota.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTurns } from '../src/host/turns.js'
import { createRuntime } from '../index.js'
import { derivePrivacyLists, manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

// The swap scenario must also load on the pre-fingerprint host.
const {
  fingerprintKeyIdOf, fingerprintsComparable, hasAntigravityKeyringEntry,
  invalidateAntigravityKeyringMeta, parseAntigravityKeyringMeta, peekAntigravityKeyringMeta,
  probeAntigravityKeyringMeta, readFileAccountIdentity, readRouteAccountFingerprint,
} = accounts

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
  readKeyringMeta = () => null,
  probeKeyringMeta,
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
    readKeyringMeta,
    probeKeyringMeta,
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
    emitTurnEvent(sessionId, provider, event) {
      const session = { id: sessionId, requestHeader: () => ({ config: { provider, model: 'default' } }) }
      for (const fn of listeners.get('session/event') ?? []) fn(session, event)
    },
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

async function quotaHost(t, { profile = false, blocked, quotaBehavior, readOnly, hasLoaded, teamWriteAccess, probeKeyringMeta } = {}) {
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
    ...(probeKeyringMeta ? { readKeyringMeta: null, probeKeyringMeta } : {}),
    profiles: profile ? [{ id: 'work', baseRoute: primary, name: 'Work', configDir: work }] : [],
  })
  t.after(async () => {
    await host.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  await host.rt.localAgentsEndpoint('local-agents', {})
  return { ...host, get saveCount() { return host.saveCount }, bot, change, home, userHome, codexHome, state: host.rt.state.localAgents }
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

test('R2 Antigravity CLI token file beats legacy files with legacy fallback when unreadable', async t => {
  const { rt, userHome } = await quotaHost(t)
  const route = 'local-antigravity'
  writeAgyToken(userHome, { sub: 'old' })
  const before = rt.localAgentQuotaBlockMeta(route).accountFingerprint
  const folder = join(userHome, '.gemini', 'antigravity-acp')
  mkdirSync(folder, { recursive: true })
  const legacy = join(folder, 'acp_token.json')
  writeFileSync(legacy, JSON.stringify({ sub: 'legacy' }))
  utimesSync(legacy, 2_000_000_000, 2_000_000_000)
  assert.equal(rt.localAgentQuotaBlockMeta(route).accountFingerprint, before,
    'legacy acp_token.json must not override the primary CLI token file even with a newer mtime')
  const cliFile = join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  writeFileSync(cliFile, '{')
  const legacyFp = rt.localAgentQuotaBlockMeta(route).accountFingerprint
  assert.ok(legacyFp && legacyFp !== before, 'when CLI token file is unreadable it falls back to legacy acp_token.json')
  writeFileSync(legacy, '{')
  assert.equal(rt.localAgentQuotaBlockMeta(route), undefined, 'when all files are corrupt fingerprint fails closed to null and meta is undefined')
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
        : { work: { auth_mode: 'oidc', user_id: account, email: account + '@example.test', key: token, create_time: new Date().toISOString() } }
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
    // Host API keys are stripped by cleanEnv and must never become a fallback fingerprint.
    assert.equal(read(spec, { [variable]: 'fixture-one' }), null)
    const first = read({ ...spec, env: { [variable]: 'fixture-one' } }, { [variable]: 'fixture-two' })
    assert.ok(first)
    assert.notEqual(read({ ...spec, env: { [variable]: 'fixture-two' } }, {}), first)
    assert.equal(read({ ...spec, profile: true, profileDir: join(home, 'empty') }, { [variable]: 'fixture-one' }), null)
    mkdirSync(join(userHome, dir), { recursive: true })
    const fileIdentity = id === 'grok-cli'
      ? { work: { auth_mode: 'oidc', user_id: 'local', email: 'local@example.test', key: 'k', create_time: new Date().toISOString() } }
      : identity
    writeFileSync(file, JSON.stringify(fileIdentity))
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
  assert.deepEqual(state.quotaCooldowns?.byRoute ?? {}, {}, 'reconcile after empty adoption must not write stale route cooldowns back to store')
  assert.deepEqual(state.quotaCooldowns?.byAccount ?? {}, {}, 'reconcile after empty adoption must not write stale account cooldowns back to store')
})

test('R4 [8] missing, damaged, or legacy quota-fingerprint.key fails closed and rebuilds atomically on writer host', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, bot, state, home, userHome } = host
  const keyPath = join(home, 'quota-fingerprint.key')

  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  const origMeta = rt.localAgentQuotaBlockMeta(primary)
  assert.ok(origMeta?.accountFingerprint)
  assert.ok(fingerprintKeyIdOf(origMeta.accountFingerprint))
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's', ...origMeta }

  assert.equal(fingerprintsComparable('first', 'second'), true)
  assert.equal(fingerprintsComparable(origMeta.accountFingerprint, 'codex:0123456789abcdef01234567'), false)

  // Delete key -> reader stays null; writer atomically recreates 0600 key with a new keyId and keeps block/cooldown intact.
  unlinkSync(keyPath)
  assert.equal(readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: true }), null)
  const savedBefore = structuredClone(state.quotaCooldowns)
  const blockedBefore = structuredClone(bot.blocked)
  const freshPool = new QuotaFailoverPool({ now: () => fixtureTime })
  freshPool.importState(savedBefore)
  const rebuiltFp = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: false })
  assert.ok(rebuiltFp)
  assert.notEqual(fingerprintKeyIdOf(rebuiltFp), fingerprintKeyIdOf(origMeta.accountFingerprint))
  if (process.platform !== 'win32') assert.equal(statSync(keyPath).mode & 0o777, 0o600)
  const mismatch = freshPool.syncAccount(primary, rebuiltFp)
  assert.equal(mismatch.switched, false)
  assert.equal(mismatch.keyMismatch, true)
  assert.ok(mismatch.activeCooldown)

  rt.reconcileLocalAgentQuota(primary)
  assert.deepEqual(bot.blocked, blockedBefore, 'key replacement must never lift active LOCAL_AGENT_QUOTA block')
  assert.equal(state.quotaCooldowns?.byRoute?.[primary]?.accountFingerprint, origMeta.accountFingerprint)

  // Damaged key (wrong length) -> read-only host leaves it untouched; writer atomically replaces it.
  writeFileSync(keyPath, 'short', { mode: 0o600 })
  assert.equal(readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: true }), null)
  assert.equal(readFileSync(keyPath, 'utf8'), 'short')
  const replacedAgain = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: false })
  assert.ok(replacedAgain)
  assert.equal(statSync(keyPath).size, 32)
  if (process.platform !== 'win32') {
    chmodSync(keyPath, 0o644)
    assert.equal(readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: true }), null)
    const afterModeFix = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, stateDir: home, env: {}, readOnly: false })
    assert.ok(afterModeFix)
    assert.equal(statSync(keyPath).mode & 0o777, 0o600)
  }

  // Legacy unversioned fingerprint in active cooldown must also fail closed against versioned fingerprint.
  const legacyPool = new QuotaFailoverPool({ now: () => fixtureTime })
  legacyPool.markExhausted(primary, { accountFingerprint: 'codex:0123456789abcdef01234567', error: quotaError })
  const legacyRes = legacyPool.syncAccount(primary, rebuiltFp)
  assert.equal(legacyRes.switched, false)
  assert.equal(legacyRes.keyMismatch, true)
  assert.ok(legacyRes.activeCooldown)
})

test('R4 [9] unreadable auth.json with host OPENAI_API_KEY fails closed and does not unblock', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-r4-9-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  writeCodexAuth(codexHome, { accountId: 'acct-a', sub: 'sub-a' })
  const bot = { id: 'b', name: 'Bot', sessionId: 's', model: primary + '/default' }
  const origKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'fixture-ambient-ignored'
  const host = makeTestHost({ home, userHome, codexHome, bots: { b: bot }, now: () => fixtureTime })
  t.after(async () => {
    if (origKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = origKey
    await host.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  host.adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's', ...host.rt.localAgentQuotaBlockMeta(primary) }
  writeFileSync(join(codexHome, 'auth.json'), '{broken')
  assert.equal(readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, env: { CODEX_HOME: codexHome, OPENAI_API_KEY: 'fixture-ambient-ignored' }, stateDir: home }), null)
  host.rt.reconcileLocalAgentQuota(primary)
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA')
})

test('R4 [10][11] Grok honors GROK_AUTH_PATH precedence, prefers user_id over refresh_token, and filters inactive sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-r4-grok-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const grokHome = join(root, 'grok-home')
  const selected = join(root, 'selected-grok.json')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(userHome, '.grok'), { recursive: true })
  mkdirSync(grokHome, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const nowMs = Date.parse('2026-12-22T00:00:00.000Z')
  const old = '2020-01-01T00:00:00.000Z'
  const fresh = '2026-12-21T00:00:00.000Z'
  const writeGrok = (file, payload) => writeFileSync(file, JSON.stringify(payload))

  writeGrok(join(userHome, '.grok', 'auth.json'), {
    default: { auth_mode: 'oidc', key: 'k0', user_id: 'u-default', email: 'default@example.test', create_time: fresh },
  })
  writeGrok(join(grokHome, 'auth.json'), {
    home: { auth_mode: 'oidc', key: 'k1', user_id: 'u-home', email: 'home@example.test', create_time: fresh },
  })
  writeGrok(selected, {
    legacy: { auth_mode: 'web_login', key: 'kl', user_id: 'u-legacy', email: 'legacy@example.test', create_time: fresh },
    expired: { auth_mode: 'oidc', key: 'ke', user_id: 'u-expired', email: 'expired@example.test', create_time: old },
    active: { auth_mode: 'oidc', key: 'ka', user_id: 'u-selected', email: 'sel@example.test', create_time: fresh, refresh_token: 'rt-1', oidc_issuer: 'https://issuer.example', oidc_client_id: 'c1' },
  })

  const fpOf = (spec, env) => readRouteAccountFingerprint(spec, { home: userHome, env, stateDir: home, now: nowMs })
  const fpDefault = fpOf({ id: 'grok-cli' }, {})
  const fpSelected = fpOf({ id: 'grok-cli' }, { GROK_AUTH_PATH: selected })
  const fpHomeWins = fpOf({ id: 'grok-cli' }, { GROK_HOME: grokHome, GROK_AUTH_PATH: selected })
  assert.ok(fpDefault && fpSelected && fpHomeWins)
  assert.notEqual(fpSelected, fpDefault)
  assert.notEqual(fpHomeWins, fpSelected)
  assert.equal(fpOf({ id: 'grok-cli' }, { GROK_AUTH_PATH: 'relative.json' }), null)
  assert.equal(fpOf({ id: 'grok-cli', profile: true, profileDir: join(root, 'empty-profile') }, { GROK_AUTH_PATH: selected }), null)
  assert.equal(readFileAccountIdentity({ id: 'grok-cli' }, { home: userHome, env: { GROK_AUTH_PATH: selected }, now: nowMs }).accountLabel, 'sel@example.test')

  // Rotating refresh_token must keep same fingerprint when user_id is unchanged; dropping refresh_token with valid create_time still works.
  writeGrok(selected, {
    active: { auth_mode: 'oidc', key: 'ka2', user_id: 'u-selected', email: 'sel@example.test', create_time: fresh, refresh_token: 'rt-2', oidc_issuer: 'https://issuer.example', oidc_client_id: 'c1' },
  })
  assert.equal(fpOf({ id: 'grok-cli' }, { GROK_AUTH_PATH: selected }), fpSelected)
  writeGrok(selected, {
    active: { auth_mode: 'oidc', key: 'ka3', user_id: 'u-selected', create_time: fresh, oidc_issuer: 'https://issuer.example' },
  })
  assert.equal(fpOf({ id: 'grok-cli' }, { GROK_AUTH_PATH: selected }), fpSelected)
  writeGrok(selected, {
    active: { auth_mode: 'oidc', key: 'ka4', user_id: 'u-other', create_time: fresh, oidc_issuer: 'https://issuer.example' },
  })
  assert.notEqual(fpOf({ id: 'grok-cli' }, { GROK_AUTH_PATH: selected }), fpSelected)
})

test('R4 [12][17] Antigravity follows symlinked token files, prioritizes OS keyring for global routes, and isolates profiles', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-quota-r4-agy-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const realToken = join(root, 'managed-agy-token.json')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(userHome, '.gemini', 'antigravity-acp'), { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // [12] Parser checks for macOS security and Windows cmdkey metadata-only output.
  const macA = parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity"\n"cdat"<timedate>=0x32303236  "2026"\n"mdat"<timedate>=0x32303236  "2026"\n')
  const macARefreshed = parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity"\n"cdat"<timedate>=0x32303236  "2026"\n"mdat"<timedate>=0x32303239  "2029"\n')
  const macB = parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity"\n"cdat"<timedate>=0x32303237  "2027"\n"mdat"<timedate>=0x32303237  "2027"\n')
  const macOtherAcct = parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity-2"\n"cdat"<timedate>=0x32303236  "2026"\n"mdat"<timedate>=0x32303236  "2026"\n')
  assert.equal(macARefreshed, macA, 'mdat-only refresh must not change darwin keyring identity')
  assert.ok(macA && macB && macA !== macB, 'cdat change must switch darwin keyring identity')
  assert.ok(macOtherAcct && macOtherAcct !== macA, 'acct change must switch darwin keyring identity')
  assert.equal(parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity"\n'), null)
  assert.equal(parseAntigravityKeyringMeta('darwin', '"acct"<blob>="antigravity"\n"mdat"<timedate>=0x32303239  "2029"\n'), null, 'missing cdat must fail closed even when mdat is present')

  const winAlice = parseAntigravityKeyringMeta('win32', '\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: alice@example.com\n')
  const winBobZh = parseAntigravityKeyringMeta('win32', '\n当前保存的凭据:\n\n    目标: LegacyGeneric:target=gemini:antigravity\n    类型: 普通\n    用户: bob@example.com\n')
  const winConst = parseAntigravityKeyringMeta('win32', '\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n')
  assert.ok(winAlice && winBobZh && winAlice !== winBobZh)
  assert.equal(winConst, null)

  let keyringCalls = 0
  let keyringValue = macA
  const readKeyringMeta = () => { keyringCalls += 1; return keyringValue }
  const fpA = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  keyringValue = macARefreshed
  const fpARefreshed = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  keyringValue = macB
  const fpB = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  keyringValue = macOtherAcct
  const fpOtherAcct = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  assert.equal(fpARefreshed, fpA)
  assert.ok(fpA && fpB && fpOtherAcct && fpA !== fpB && fpA !== fpOtherAcct)
  assert.equal(keyringCalls, 4)

  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  pool.syncAccount('local-antigravity', fpA)
  pool.markExhausted('local-antigravity', { accountFingerprint: fpA, error: quotaError })
  const afterRefresh = pool.syncAccount('local-antigravity', fpARefreshed)
  assert.equal(afterRefresh.switched, false)
  assert.ok(afterRefresh.activeCooldown)
  const afterCdatChange = pool.syncAccount('local-antigravity', fpB)
  assert.equal(afterCdatChange.switched, true)
  pool.syncAccount('local-antigravity', fpA)
  const afterAcctChange = pool.syncAccount('local-antigravity', fpOtherAcct)
  assert.equal(afterAcctChange.switched, true)

  // Isolated profile never consults OS keyring.
  const fpProfile = readRouteAccountFingerprint({ id: 'antigravity', profile: true, profileDir: join(root, 'agy-prof') }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  assert.equal(fpProfile, null)
  assert.equal(keyringCalls, 4)

  // [17] Global routes prefer OS keyring metadata over residual/symlinked token files; when keyring is absent, symlinked token file is still followed.
  writeFileSync(realToken, JSON.stringify({ sub: 'agy-sym-1', id_token_email: 'sym@example.test' }))
  symlinkSync(realToken, join(userHome, '.gemini', 'antigravity-acp', 'acp_token.json'))
  const fpKeyringStill = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  assert.equal(fpKeyringStill, fpOtherAcct, 'non-profile global route uses OS keyring identity ahead of legacy token files')
  assert.ok(keyringCalls > 4)
  keyringValue = null
  const callsAtFallback = keyringCalls
  const fpSym = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, readKeyringMeta })
  assert.ok(fpSym && fpSym !== fpA && fpSym !== fpB)
  assert.equal(keyringCalls, callsAtFallback + 1)
  assert.equal(readFileAccountIdentity({ id: 'antigravity' }, { home: userHome, env: {} }).accountLabel, 'sym@example.test')
})

test('R4 [13] ordinaryUsageAllowed=false triggers passive cooldown, skips route in selectRoute, and preserves masked resetAt', () => {
  const nowMs = Date.parse('2026-12-22T08:00:00.000Z')
  const resetAtSec = Math.floor((nowMs + 3 * 3_600_000) / 1000)
  const parsed = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      ordinaryUsageAllowed: false,
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetAtSec },
    },
  }, { source: 'live', now: nowMs })
  const probes = new QuotaProbes(() => nowMs)
  const view = probes.ingestLive(primary, parsed.groups[0].windows, parsed)
  assert.equal(quotaViewProvesHealthy(view), false)

  const pool = new QuotaFailoverPool({ now: () => nowMs })
  assert.equal(pool.isCoolingDown(primary, { quotaView: view }), true)
  const selected = pool.selectRoute(primary, {
    candidates: [primary, backup],
    signInState: () => true,
    peekQuota: route => (route === primary ? view : null),
  })
  assert.equal(selected.route, backup)
  const cd = parseQuotaCooldownMs({ message: 'quota reached' }, { now: nowMs, quotaView: view })
  assert.equal(cd.resetsAtKnown, true)
  assert.equal(cd.cooldownMs, 3 * 3_600_000)

  const noReset = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      planType: 'plus',
      ordinaryUsageAllowed: false,
      primary: { usedPercent: 100, windowDurationMins: 300 },
    },
  }, { source: 'live', now: nowMs })
  const noResetView = probes.ingestLive(backup, noReset.groups[0].windows, noReset)
  const passive = pool.cooldownOf(backup, { quotaView: noResetView })
  assert.equal(passive?.reason, 'ordinary-usage-denied')
  assert.equal(passive?.resetsAtKnown, false)
  assert.equal(passive?.remainingMs, DEFAULT_COOLDOWN_MS)
})

test('R4 [14] syncAccount recycles warm route when adopted state already carries new owner or unknown-owner cooldown', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, bot, state, change } = host
  const origFp = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)

  // Case A: external host switched to account B and wrote B's active cooldown into state.json.
  change('second')
  const secondFp = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: host.userHome, env: { CODEX_HOME: host.codexHome }, stateDir: host.home })
  assert.notEqual(secondFp, origFp)
  let closed = 0
  const origClose = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = async (route, ...args) => { closed += 1; return origClose(route, ...args) }
  state.sessions.s = { route: primary, cliSessionId: 'old-a-session' }
  state.quotaCooldowns = {
    byRoute: { [primary]: { route: primary, accountFingerprint: secondFp, exhaustedAt: fixtureTime, cooldownUntil: fixtureTime + 600_000, resetsAtKnown: true, consecutiveExhaustions: 2 } },
    byAccount: {},
  }
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's', accountFingerprint: secondFp, cooldownUntil: fixtureTime + 600_000 }
  host.triggerAdopted()
  await rt.reconcileLocalAgentQuota(primary)
  assert.equal(closed, 1, 'must recycle warm route of A when adopting B cooldown')
  assert.equal(state.sessions.s, undefined, 'old session record of A must be cleared')
  assert.equal(bot.blocked?.accountFingerprint, secondFp, 'active cooldown and block for B must be preserved')

  // Case B: unknown-owner active cooldown with changed account still recycles warm route and stays fail-closed.
  change('third')
  state.sessions.s = { route: primary, cliSessionId: 'old-b-session' }
  state.quotaCooldowns = {
    byRoute: { [primary]: { route: primary, accountFingerprint: null, exhaustedAt: fixtureTime, cooldownUntil: fixtureTime + 600_000, resetsAtKnown: true, consecutiveExhaustions: 1 } },
    byAccount: {},
  }
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's', cooldownUntil: fixtureTime + 600_000 }
  host.triggerAdopted()
  await rt.reconcileLocalAgentQuota(primary)
  assert.equal(closed, 2, 'must recycle warm route even when adopted cooldown owner is null')
  assert.equal(state.sessions.s, undefined, 'old session record of B must be cleared')
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA', 'unknown-owner block must remain intact')
})

test('R4 [15] recycleQuotaRoute retains pendingRouteRecycle when host turns read-only during closeRoute', async (t) => {
  let lease = 'locked'
  const host = await quotaHost(t, { teamWriteAccess: () => lease })
  const { adapter, rt, state, change } = host
  state.sessions.s = { route: primary, cliSessionId: 'stale-a' }
  rt.reconcileLocalAgentQuota(primary)
  change('second')
  const closing = Promise.withResolvers()
  adapter.closeRoute = () => closing.promise
  const first = rt.reconcileLocalAgentQuota(primary)
  lease = undefined // lose write lock while closeRoute is in flight
  closing.resolve()
  await first
  assert.equal(state.sessions.s?.cliSessionId, 'stale-a', 'read-only host must not clear persisted session')

  // Once writable again, pending recycle MUST retry and clear the stale session.
  lease = 'locked'
  adapter.closeRoute = async () => {}
  await rt.reconcileLocalAgentQuota(primary)
  assert.equal(state.sessions.s, undefined, 'pending recycle must stay queued and clear stale session once writable')
})

test('R4 [16] healthy sibling route lifts LOCAL_AGENT_QUOTA block unless blocked route gained a newer exhaustion', async (t) => {
  const host = await quotaHost(t, { profile: true, quotaBehavior: route => (route === primary ? 'partial' : 'ok') })
  const { rt, bot, adapter } = host

  // Primary exhausts with partial output -> bot.blocked points at primary.
  await assert.rejects(() => host.runTurn('s', primary), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(bot.blocked?.provider, primary)

  // Healthy turn served by sibling backup lifts bot.blocked.
  assert.equal(await host.runTurn('s', backup), 'ok-from-' + backup)
  host.complete('s', backup)
  assert.equal(bot.blocked, undefined, 'sibling route success must clear primary LOCAL_AGENT_QUOTA block')

  // Newer exhaustion on primary AFTER backup turn started must keep bot.blocked.
  const staleAttempt = {
    route: backup,
    accountFingerprint: rt.localAgentQuotaBlockMeta(backup).accountFingerprint,
    generations: { [primary]: adapter.deps.quotaEpochOf(primary), [backup]: adapter.deps.quotaEpochOf(backup) },
  }
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's', ...rt.localAgentQuotaBlockMeta(primary) }
  assert.equal(rt.canLiftLocalAgentQuotaBlock(bot.blocked, staleAttempt), false)
  adapter.deps.onQuotaHealthy(backup, staleAttempt)
  assert.equal(bot.blocked?.provider, primary, 'backup turn started before newer primary exhaustion must not lift block')
})

test('R4 [18] suppressed late quota/exit failure on kickoff turn still holds kickoff greeting again', async (t) => {
  const held = []
  const cleared = []
  const host = await quotaHost(t, { quotaBehavior: () => 'ok' })
  const { rt } = host
  const origHold = rt.holdKickoffAgain
  rt.holdKickoffAgain = owner => { held.push(owner); origHold?.(owner) }
  rt.clearSentKickoff = owner => { cleared.push(owner) }
  const firstFp = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  host.change('second')
  rt.reconcileLocalAgentQuota(primary)

  // Emit a kickoff turn that fails with a stale-account LOCAL_AGENT_QUOTA / LOCAL_AGENT_EXIT suppressed by localAgentQuotaBlockMeta === null.
  const origQuotaMeta = rt.localAgentQuotaBlockMeta
  rt.localAgentQuotaBlockMeta = () => null
  try {
    for (const code of ['LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT']) {
      held.length = 0
      cleared.length = 0
      host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
      const entry = rt.liveOf('s')
      assert.ok(entry)
      entry.info = { role: 'kickoff' }
      entry.quotaAttempt = { route: primary, accountFingerprint: firstFp }
      host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code, message: 'late failure' } } } })
      assert.equal(host.bot.blocked, undefined)
      assert.deepEqual(held, ['b'], `${code} suppressed by account mismatch must still hold kickoff`)
      assert.deepEqual(cleared, ['b'])
    }

    // Unrelated non-blocking error must NOT hold kickoff again.
    held.length = 0
    cleared.length = 0
    host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 2 } })
    const entry = rt.liveOf('s')
    entry.info = { role: 'kickoff' }
    host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'CANCELLED', message: 'cancelled' } } } })
    assert.deepEqual(held, [])
    assert.deepEqual(cleared, ['b'])
  } finally {
    rt.localAgentQuotaBlockMeta = origQuotaMeta
  }
})

// ---------------------------------------------------------------------------
// Batch 16 R2 (#3834 review): Devin 2xP1 + P2 and Margo 5xmedium + 1xlow.
// ---------------------------------------------------------------------------

test('R2-B16 [F1] Claude refreshToken rotation alone never changes fingerprint or marks switched', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-b16-claude-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'host')
  const claudeDir = join(root, 'claude')
  mkdirSync(home, { recursive: true })
  mkdirSync(claudeDir, { recursive: true })
  const writeCred = (refreshToken, extra = {}) => writeFileSync(join(claudeDir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'at-' + refreshToken, refreshToken, expiresAt: Date.now() + 3600_000, ...extra },
  }))
  const opts = { home: root, env: { CLAUDE_CONFIG_DIR: claudeDir }, stateDir: home }

  // Real Claude OAuth shape has no accountUuid/email: must fail closed to null, never hash refreshToken.
  writeCred('refresh-1')
  assert.equal(readRouteAccountFingerprint({ id: 'claude-code' }, opts), null,
    'Claude credentials without a stable non-secret id must return null rather than a rotating refreshToken fingerprint')

  // Even when a stable identifier is present, rotating refreshToken alone keeps the same fingerprint.
  writeCred('refresh-1', { accountUuid: 'stable-uuid-1' })
  const withId1 = readRouteAccountFingerprint({ id: 'claude-code' }, opts)
  writeCred('refresh-2', { accountUuid: 'stable-uuid-1' })
  const withId2 = readRouteAccountFingerprint({ id: 'claude-code' }, opts)
  assert.ok(withId1 && withId1 === withId2)

  // Pool sync with null (unknown) never reports switched or lifts cooldown.
  const pool = new QuotaFailoverPool()
  pool.syncAccount('local-claude-code', withId1)
  pool.markExhausted('local-claude-code', { accountFingerprint: withId1, error: { message: 'Usage limit reached. Resets in 20m.' } })
  assert.equal(pool.syncAccount('local-claude-code', null).switched, false)
})

test('R2-B16 [F2] restart after healthy account switch clears persisted CLI sessions, same-account restart keeps them', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-b16-restart-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home')
  const userHome = join(root, 'user-home')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  const primary = 'local-codex-cli'
  const secretA = 'acct-restart-secret-alpha-123'
  const secretB = 'acct-restart-secret-beta-456'
  writeCodexAuth(codexHome, { accountId: secretA, sub: 'sub-restart-a', email: 'restart-a@example.com' })

  const boot = async () => {
    const effects = []
    const listeners = new Map()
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
      llm: { listProviders: () => [], registerAdapter() { return () => {} } },
    }
    const rt = {
      ctx, home, statePath: join(home, 'state.json'), config: {}, teamTools: [], warn() {},
      noteFailure() {}, switchJobs: () => [], userAnswered() {}, holdKickoffAgain() {},
      releaseKickoff: async () => false, catalog: async () => {},
    }
    installStore(rt)
    await rt.load()
    rt.botOf = id => rt.state.bots[id]
    installTurns(rt)
    installLocalAgents(rt, {
      now: () => Date.now(),
      userHome,
      env: { ...process.env, CODEX_HOME: codexHome, HOME: userHome },
      findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    await rt.load()
    return {
      rt,
      dispose: async () => {
        await rt.save()
        for (const fn of effects) await fn?.()
      },
    }
  }

  // Boot 1: healthy account A is seen; fingerprint persisted in sanitized form alongside A's session record.
  const b1 = await boot()
  b1.rt.reconcileLocalAgentQuota(primary)
  const savedCa = b1.rt.state.localAgents.quotaCooldowns?.currentAccounts?.[primary]
  assert.ok(typeof savedCa === 'string' && savedCa.length > 0, 'healthy route currentAccounts fingerprint must be persisted in state')
  b1.rt.state.localAgents.sessions.sA = { route: primary, cliSessionId: 'cli-thread-belonging-to-A' }
  await b1.rt.save()
  const rawDisk1 = readFileSync(join(home, 'state.json'), 'utf8')
  assert.equal(rawDisk1.includes(secretA), false, 'state.json never stores plaintext account_id')
  assert.equal(rawDisk1.includes('restart-a@example.com'), false, 'state.json never stores plaintext email')
  await b1.dispose()

  // External swap to Account B while host is stopped.
  writeCodexAuth(codexHome, { accountId: secretB, sub: 'sub-restart-b', email: 'restart-b@example.com' })
  const b2 = await boot()
  // Give the post-load hydrate and async closeRoute + clearRouteSessions chain time to settle.
  for (let i = 0; i < 100 && b2.rt.state.localAgents.sessions.sA !== undefined; i += 1) {
    b2.rt.reconcileLocalAgentQuota()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(b2.rt.state.localAgents.sessions.sA, undefined,
    'restart into account B must clear persisted session records written under account A')
  await b2.rt.save()
  b2.rt.state.localAgents.sessions.sB = { route: primary, cliSessionId: 'cli-thread-belonging-to-B' }
  await b2.rt.save()
  await b2.dispose()

  // Boot 3: restart WITHOUT changing account must NOT wipe B's own persisted session records.
  const b3 = await boot()
  await new Promise(resolve => setTimeout(resolve, 60))
  b3.rt.reconcileLocalAgentQuota(primary)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(b3.rt.state.localAgents.sessions.sB, 'same-account restart must preserve persisted session records')
  await b3.dispose()
})

test('R2-B16 [F4] Codex and Antigravity primary fingerprint ignores email/preferred_username/iss churn when stable id present', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-b16-f4-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'host')
  const codexDir = join(root, 'codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(codexDir, { recursive: true })
  const writeCodexCustom = ({ email, iss }) => writeFileSync(join(codexDir, 'auth.json'), JSON.stringify({
    tokens: {
      account_id: 'acct-stable-99',
      access_token: makeJwt({ sub: 'sub-stable-1', exp: 1_900_000_000 }),
      refresh_token: 'rt-rotating-' + (email ?? 'none'),
      id_token: makeJwt({
        ...(iss !== undefined ? { iss } : {}),
        sub: 'sub-stable-1',
        ...(email !== undefined ? { email } : {}),
        exp: 1_900_000_000,
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct-stable-99', chatgpt_user_id: 'sub-stable-1' },
      }),
    },
  }))
  const cOpts = { home: root, env: { CODEX_HOME: codexDir }, stateDir: home }
  writeCodexCustom({ email: 'first@example.com', iss: 'https://auth.openai.com' })
  const c1 = readRouteAccountFingerprint({ id: 'codex-cli' }, cOpts)
  writeCodexCustom({ email: undefined, iss: undefined })
  const c2 = readRouteAccountFingerprint({ id: 'codex-cli' }, cOpts)
  writeCodexCustom({ email: 'renamed@example.com', iss: 'https://auth.openai.com' })
  const c3 = readRouteAccountFingerprint({ id: 'codex-cli' }, cOpts)
  assert.ok(c1)
  assert.equal(c2, c1, 'dropping email and iss on refresh must not change Codex fingerprint')
  assert.equal(c3, c1, 'changing email and restoring iss must not change Codex fingerprint')

  const agyHome = join(root, 'agy-user')
  mkdirSync(join(agyHome, '.gemini', 'antigravity-cli'), { recursive: true })
  const writeAgy = data => writeFileSync(join(agyHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify(data))
  const aOpts = { home: agyHome, env: {}, stateDir: home, platform: 'linux', readKeyringMeta: () => null }
  writeAgy({ sub: 'agy-sub-stable', id_token_email: 'agy-old@example.com', refresh_token: 'agy-rt-1' })
  const a1 = readRouteAccountFingerprint({ id: 'antigravity' }, aOpts)
  writeAgy({ sub: 'agy-sub-stable', id_token_email: 'agy-new@example.com', refresh_token: 'agy-rt-2', id_token: makeJwt({ iss: 'https://accounts.google.com', email: 'agy-new@example.com' }) })
  const a2 = readRouteAccountFingerprint({ id: 'antigravity' }, aOpts)
  assert.ok(a1)
  assert.equal(a2, a1, 'Antigravity email change and newly present iss must not change fingerprint when sub is unchanged')
})

test('R2-B16 [F5] non-profile Antigravity fingerprint follows keyring then CLI file then legacy token file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-b16-f5-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const cliDir = join(userHome, '.gemini', 'antigravity-cli')
  const legacyDir = join(userHome, '.gemini', 'antigravity-acp')
  mkdirSync(home, { recursive: true })
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(legacyDir, { recursive: true })
  const cliPath = join(cliDir, 'antigravity-oauth-token')
  const legacyPath = join(legacyDir, 'acp_token.json')

  let keyring = 'keyring|darwin|acct=antigravity|cdat=100'
  let keyringCalls = 0
  const opts = { home: userHome, env: {}, stateDir: home, platform: 'darwin', readKeyringMeta: () => { keyringCalls += 1; return keyring } }

  writeFileSync(cliPath, JSON.stringify({ sub: 'cli-sub-1', id_token_email: 'cli@example.com' }))
  writeFileSync(legacyPath, JSON.stringify({ sub: 'legacy-sub-1', id_token_email: 'legacy@example.com' }))

  // Keyring B present while stale file for account A remains: keyring identity wins.
  const fpKeyringOnly = (() => {
    const emptyHome = join(root, 'empty-user')
    mkdirSync(emptyHome, { recursive: true })
    return readRouteAccountFingerprint({ id: 'antigravity' }, { ...opts, home: emptyHome })
  })()
  const withResidue1 = readRouteAccountFingerprint({ id: 'antigravity' }, opts)
  assert.equal(withResidue1, fpKeyringOnly, 'OS keyring identity must win over residual CLI token files')
  keyring = 'keyring|darwin|acct=antigravity|cdat=200'
  const withResidue2 = readRouteAccountFingerprint({ id: 'antigravity' }, opts)
  assert.notEqual(withResidue2, withResidue1, 'keyring account change must change fingerprint even with stale files on disk')

  // Keyring unavailable: CLI token file wins over legacy acp_token.json even when legacy mtime is newer.
  keyring = null
  const fpCli = readRouteAccountFingerprint({ id: 'antigravity' }, opts)
  utimesSync(legacyPath, new Date('2035-01-01'), new Date('2035-01-01'))
  assert.equal(readRouteAccountFingerprint({ id: 'antigravity' }, opts), fpCli, 'CLI token file beats legacy acp_token.json regardless of mtime')

  // Legacy acp_token.json is only a fallback when the CLI token file yields no identity.
  writeFileSync(cliPath, '{not json')
  const fpLegacy = readRouteAccountFingerprint({ id: 'antigravity' }, opts)
  assert.ok(fpLegacy && fpLegacy !== fpCli, 'corrupt CLI token file falls back to legacy acp_token.json')

  // Profile routes stay file-only and never call keyring.
  const profDir = join(root, 'prof')
  mkdirSync(join(profDir, '.gemini'), { recursive: true })
  const callsBeforeProf = keyringCalls
  readRouteAccountFingerprint({ id: 'antigravity', profile: true, profileDir: profDir }, opts)
  assert.equal(keyringCalls, callsBeforeProf)
})

test('R2-B16 [F6] keyMismatch keeps cooldown fail-closed but updates currentAccounts for later swaps', () => {
  let clock = 1_000_000
  const pool = new QuotaFailoverPool({ now: () => clock })
  const route = 'local-codex-cli'
  const fpOldA = 'codex:k:aaaaaaaaaaaa:1111'
  const fpNewB = 'codex:k:bbbbbbbbbbbb:2222'
  const fpNewC = 'codex:k:bbbbbbbbbbbb:3333'

  pool.syncAccount(route, fpOldA)
  pool.markExhausted(route, { accountFingerprint: fpOldA, error: { message: 'Usage limit reached. Resets in 20m.' } })
  const mismatch = pool.syncAccount(route, fpNewB)
  assert.equal(mismatch.switched, false)
  assert.equal(mismatch.keyMismatch, true)
  assert.ok(mismatch.activeCooldown, 'key rotation must not clear an active cooldown')
  assert.equal(pool.currentAccounts.get(route), fpNewB, 'currentAccounts advances to new keyId even on keyMismatch')

  // Cooldown expires: a real swap under the new keyId is now comparable and detected as switched.
  clock += 30 * 60_000
  const afterExpire = pool.syncAccount(route, fpNewC)
  assert.equal(afterExpire.switched, true, 'after cooldown expiry a new-key account swap triggers switched')
  assert.equal(afterExpire.accountFingerprint, fpNewC)

  // Healthy route with no active cooldown: keyMismatch updates currentAccounts immediately.
  const pool2 = new QuotaFailoverPool({ now: () => clock })
  pool2.syncAccount(route, fpOldA)
  assert.equal(pool2.syncAccount(route, fpNewB).keyMismatch, true)
  assert.equal(pool2.currentAccounts.get(route), fpNewB)
  assert.equal(pool2.syncAccount(route, fpNewC).switched, true)
})

test('R2-B16 [F7] canLiftLocalAgentQuotaBlock treats null meta as fail-closed for late old-account success', async t => {
  const host = await quotaHost(t)
  const { rt, adapter, bot, change } = host
  change('acctA')
  rt.reconcileLocalAgentQuota(primary)
  const fpA = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  change('acctB')
  rt.reconcileLocalAgentQuota(primary)
  const fpB = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.ok(fpA && fpB && fpA !== fpB)

  // Pool currently cooling under B; Bot still carries A's block card; a late turn from A reports success.
  adapter.deps.onQuotaExhausted(primary, { error: quotaError, accountFingerprint: fpB })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, accountFingerprint: fpA, sessionId: 's', cooldownUntil: Date.now() + 600_000 }
  const attemptA = { route: primary, accountFingerprint: fpA, generations: {} }
  assert.equal(rt.localAgentQuotaBlockMeta(primary, attemptA), null, 'sanity: meta fails closed to null on cross-account attempt')
  assert.equal(rt.canLiftLocalAgentQuotaBlock(bot.blocked, attemptA), false, 'late success from A must never lift a block while meta is null')

  // Positive control: same account, no cooldown, matching fingerprint still lifts a stale card.
  adapter.deps.onQuotaHealthy(primary, { accountFingerprint: fpB })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, accountFingerprint: fpB, sessionId: 's' }
  assert.equal(rt.canLiftLocalAgentQuotaBlock(bot.blocked, { route: primary, accountFingerprint: fpB, generations: {} }), true)
})

test('R2-B16 [F8] turns.js quota block suppression checks quotaAttempt.route while bot.blocked.provider keeps session route', async t => {
  const backup = 'local-codex-cli@work'
  const host = await quotaHost(t, { profile: true })
  const { rt, bot, change } = host
  const workDir = rt.state.localAgents.profiles.find(p => p.id === 'work').configDir

  // Turn selected primary on the Session, but is actually served by sibling @work.
  host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
  const fpWork1 = rt.localAgentQuotaBlockMeta(backup).accountFingerprint
  const entry = rt.liveOf('s')
  entry.quotaAttempt = { route: backup, accountFingerprint: fpWork1, generations: {} }

  // Mid-turn external account swap on the serving sibling route @work.
  writeCodexAuth(workDir, { accountId: 'work-account-new', sub: 'work-account-new' })
  const seenMetaRoutes = []
  const origMeta = rt.localAgentQuotaBlockMeta
  rt.localAgentQuotaBlockMeta = (route, attempt) => { seenMetaRoutes.push(route); return origMeta(route, attempt) }
  try {
    host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_EXIT', message: 'worker recycled after account switch' } } } })
  } finally {
    rt.localAgentQuotaBlockMeta = origMeta
  }
  assert.deepEqual(seenMetaRoutes, [backup], 'suppression lookup targets quotaAttempt.route rather than Session provider')
  assert.equal(bot.blocked, undefined, 'recycled serving route exit must not block the Bot under a different Session route')

  // Positive control: quota failure on serving route that did NOT change account blocks with provider = Session route.
  change('sibling', backup)
  host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 2 } })
  const freshEntry = rt.liveOf('s')
  freshEntry.quotaAttempt = { route: backup, accountFingerprint: rt.localAgentQuotaBlockMeta(backup).accountFingerprint, generations: {} }
  host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_QUOTA', message: 'Usage limit reached' } } } })
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA')
  assert.equal(bot.blocked?.provider, primary, 'bot.blocked.provider still records the Session selected route')
})

test('R2-B16 [F9] onQuotaHealthy release of LOCAL_AGENT_QUOTA block also calls rt.releaseKickoff', async t => {
  const host = await quotaHost(t)
  const { rt, adapter, bot } = host
  const fp = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, accountFingerprint: fp, sessionId: 's' }
  const released = []
  rt.releaseKickoff = async (target) => { released.push(target.id); return true }
  adapter.deps.onQuotaHealthy(primary, { accountFingerprint: fp })
  assert.equal(bot.blocked, undefined)
  assert.deepEqual(released, ['b'], 'lifting a quota block via onQuotaHealthy must release held kickoff')
})

// ---------------------------------------------------------------------------
// R2b (#3944 sibling review of #3834): close 2 reviewer-proven gaps.
// ---------------------------------------------------------------------------

test('R2b [MF1] deferRecycle persists pendingRecycles tombstone and cold boot clears crash-window session records', async t => {
  // Part A: live resolveQuotaRoute (deferRecycle: true) writes currentAccounts=B together with a tombstone.
  const host = await quotaHost(t)
  const { rt } = host
  host.change('first')
  rt.reconcileLocalAgentQuota(primary)
  const fpA = rt.state.localAgents.quotaCooldowns?.currentAccounts?.[primary]
  assert.ok(fpA)
  rt.state.localAgents.sessions.sA = { route: primary, cliSessionId: 'cli-thread-A' }
  await rt.save()
  host.change('second')
  // Drive the real deferRecycle path used by adapter route resolution.
  host.adapter.deps.resolveQuotaRoute(primary, { sessionId: 's' })
  assert.equal(rt.state.localAgents.quotaCooldowns?.currentAccounts?.[primary] !== fpA, true, 'sanity: currentAccounts advanced to B')
  assert.ok(rt.state.localAgents.sessions.sA, 'deferRecycle leaves session record present until recycle completes')
  assert.ok(Array.isArray(rt.state.localAgents.quotaCooldowns?.pendingRecycles)
    && rt.state.localAgents.quotaCooldowns.pendingRecycles.includes(primary),
  'persisted state must carry pendingRecycles tombstone whenever currentAccounts=B is saved before sessions are cleared')
  await host.dispose()

  // Part B: exact crash-window disk state (currentAccounts=B + pendingRecycles=[route] + sessions.sA) -> cold boot clears sA and tombstone.
  const root = mkdtempSync(join(tmpdir(), 'dsb-r2b-tomb-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'bot-home')
  const userHome = join(root, 'user-home')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  writeCodexAuth(codexHome, { accountId: 'acct-b-tomb', sub: 'sub-b-tomb' })

  const boot = async () => {
    const effects = []
    const ctx = {
      logger: { warn() {} }, on() { return () => {} }, get(n) { return n === 'llm' ? ctx.llm : undefined },
      effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d) },
      llm: { listProviders: () => [], registerAdapter() { return () => {} } },
    }
    const rt = {
      ctx, home, statePath: join(home, 'state.json'), config: {}, teamTools: [], warn() {},
      noteFailure() {}, switchJobs: () => [], userAnswered() {}, holdKickoffAgain() {},
      releaseKickoff: async () => false, catalog: async () => {},
    }
    installStore(rt)
    await rt.load()
    rt.botOf = id => rt.state.bots[id]
    installTurns(rt)
    installLocalAgents(rt, {
      userHome,
      env: { ...process.env, CODEX_HOME: codexHome, HOME: userHome },
      findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    await rt.load()
    return { rt, dispose: async () => { await rt.save(); for (const fn of effects) await fn?.() } }
  }

  const b1 = await boot()
  b1.rt.reconcileLocalAgentQuota(primary)
  const fpB = b1.rt.state.localAgents.quotaCooldowns.currentAccounts[primary]
  // Simulate crash mid-recycle: disk already holds currentAccounts=B and still holds A's session record + tombstone.
  b1.rt.state.localAgents.sessions.sA = { route: primary, cliSessionId: 'cli-thread-A' }
  b1.rt.state.localAgents.quotaCooldowns.pendingRecycles = [primary]
  await b1.rt.save()
  await b1.dispose()

  const b2 = await boot()
  for (let i = 0; i < 100 && b2.rt.state.localAgents.sessions.sA !== undefined; i += 1) {
    b2.rt.reconcileLocalAgentQuota()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(b2.rt.state.localAgents.sessions.sA, undefined, 'cold boot with tombstone must clear A session record even when currentAccounts already equals B')
  assert.equal(b2.rt.state.localAgents.quotaCooldowns?.currentAccounts?.[primary], fpB, 'cleanup preserves currentAccounts fingerprint B')
  for (let i = 0; i < 50; i += 1) {
    const pend = b2.rt.state.localAgents.quotaCooldowns?.pendingRecycles ?? []
    if (!pend.includes(primary)) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal((b2.rt.state.localAgents.quotaCooldowns?.pendingRecycles ?? []).includes(primary), false, 'tombstone removed once recycle cleanup is saved')
  await b2.dispose()
})

test('R2b [MF2] canLiftLocalAgentQuotaBlock with undefined meta (null fingerprint, no cooldown) never throws and lifts stale block', async t => {
  const host = await quotaHost(t)
  const { rt, bot, codexHome } = host
  // Remove auth.json so route's current fingerprint is null and no cooldown exists -> localAgentQuotaBlockMeta returns undefined.
  unlinkSync(join(codexHome, 'auth.json'))
  assert.equal(rt.localAgentQuotaBlockMeta(primary), undefined, 'sanity: meta is undefined for null fingerprint without cooldown')

  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, sessionId: 's' }
  const attempt = { route: primary, accountFingerprint: null, generations: { [primary]: 999 } }
  assert.equal(rt.canLiftLocalAgentQuotaBlock(bot.blocked, attempt), true,
    'meta undefined means no cooldown metadata to rely on; must return true rather than throwing TypeError')

  // Real turns.js turn/end completed path: block is lifted without TypeError.
  host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
  const entry = rt.liveOf('s')
  entry.quotaAttempt = { route: primary, accountFingerprint: null, generations: { [primary]: 999 } }
  host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(bot.blocked, undefined, 'turn/end completed lifts legacy block on null-fingerprint route without throwing')
})

// ---------------------------------------------------------------------------
// Batch 22 R5 (#3834 review): Margo 4x error + 14x warning and klarkxy items.
// ---------------------------------------------------------------------------

test('R5 [1] Windows go-keyring constant User=antigravity fails closed without reading stale disk tokens and never guesses blockIndex=2', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-r5-win-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeAgyToken(userHome, { sub: 'stale-disk-sub', email: 'stale@example.test' })
  const winGoKeyring = '\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: antigravity\n'
  const winOemGarbled = '\n\ufffd\ufffd:\n\n    \ufffd\ufffd: LegacyGeneric:target=gemini:antigravity\n    \ufffd\ufffd: \ufffd\ufffd\n    \ufffd\ufffd\ufffd: Local machine persistence\n'

  assert.equal(hasAntigravityKeyringEntry('win32', winGoKeyring), true)
  assert.equal(hasAntigravityKeyringEntry('win32', winOemGarbled), true)
  assert.equal(parseAntigravityKeyringMeta('win32', winGoKeyring), null)
  assert.equal(parseAntigravityKeyringMeta('win32', winOemGarbled), null, 'garbled localized non-User line must never be guessed via blockIndex=2')

  // Confirmed keyring entry without usable account id must fail closed to null rather than reading stale disk token.
  assert.equal(
    readRouteAccountFingerprint({ id: 'antigravity' }, {
      home: userHome,
      stateDir: home,
      env: {},
      readKeyringMeta: () => ({ present: true, meta: null }),
    }),
    null,
  )
  // Absent keyring still falls back to CLI token file.
  assert.ok(
    readRouteAccountFingerprint({ id: 'antigravity' }, {
      home: userHome,
      stateDir: home,
      env: {},
      readKeyringMeta: () => ({ present: false, meta: null }),
    }),
  )
})

test('R5 [2] Antigravity keyring probe caches async runCommand results, coalesces in-flight calls, and fails closed on cold cache', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'dsb-r5-kr-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), { recursive: true })
  writeAgyToken(userHome, { sub: 'disk-fallback-sub' })
  t.after(() => {
    invalidateAntigravityKeyringMeta()
    rmSync(root, { recursive: true, force: true })
  })

  invalidateAntigravityKeyringMeta()
  assert.equal(peekAntigravityKeyringMeta({ env: {} }), null)
  assert.equal(
    readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {} }),
    null,
    'cold keyring cache must fail closed without calling execFileSync or falling back to shadowed disk files',
  )

  let clock = 1_000_000
  let calls = 0
  const stdout = process.platform === 'darwin'
    ? '"acct"<blob>="antigravity"\n"cdat"<timedate>=0x32303236  "2026"\n'
    : '    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n    User: alice@example.com\n'
  const runCommand = async () => {
    calls += 1
    await new Promise(resolve => setTimeout(resolve, 10))
    return { ok: true, stdout, stderr: '', code: 0, timedOut: false, aborted: false }
  }
  const [r1, r2] = await Promise.all([
    probeAntigravityKeyringMeta({ env: {}, runCommand, now: () => clock }),
    probeAntigravityKeyringMeta({ env: {}, runCommand, now: () => clock }),
  ])
  assert.equal(calls, 1, 'concurrent probes must coalesce')
  assert.equal(r1.present, true)
  assert.equal(r2.meta, r1.meta)
  const fpWarm = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {}, now: () => clock })
  assert.ok(fpWarm)
  assert.equal(calls, 1)

  // TTL expiry marks cached entry stale until next async refresh; invalidation drops it.
  clock += 60_000
  assert.equal(peekAntigravityKeyringMeta({ env: {}, now: () => clock })?.stale, true)
  assert.equal(readRouteAccountFingerprint({ id: 'antigravity' }, {
    home: userHome, stateDir: home, env: {}, now: () => clock,
  }), null, 'stale metadata must not identify an account')
  invalidateAntigravityKeyringMeta()
  assert.equal(peekAntigravityKeyringMeta({ env: {}, now: () => clock }), null)
})

test('R5 [3] quota-fingerprint.key enforces commit-point assertWriteLease before create and replace', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-r5-lease-'))
  const home = join(root, 'host')
  const userHome = join(root, 'user')
  const codexHome = join(userHome, '.codex')
  mkdirSync(home, { recursive: true })
  writeCodexAuth(codexHome, { accountId: 'acct-lease', sub: 'sub-lease' })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const keyPath = join(home, 'quota-fingerprint.key')
  let leaseChecks = 0
  const denyLease = () => {
    leaseChecks += 1
    throw new Error('lease lost')
  }
  assert.equal(
    readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, env: { CODEX_HOME: codexHome }, stateDir: home, readOnly: false, assertWriteLease: denyLease }),
    null,
  )
  assert.ok(leaseChecks >= 1)
  assert.throws(() => statSync(keyPath), { code: 'ENOENT' }, 'refused lease must never create key file')

  // Damaged key must not be replaced when commit-point lease assertion throws.
  writeFileSync(keyPath, 'bad', { mode: 0o600 })
  assert.equal(
    readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, env: { CODEX_HOME: codexHome }, stateDir: home, readOnly: false, assertWriteLease: denyLease }),
    null,
  )
  assert.equal(readFileSync(keyPath, 'utf8'), 'bad', 'refused lease must never replace damaged key file')

  const fp = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: userHome, env: { CODEX_HOME: codexHome }, stateDir: home, readOnly: false, assertWriteLease: () => {} })
  assert.ok(fp)
  assert.equal(statSync(keyPath).size, 32)
})

test('R5 [4] AGY profile token lookup preserves fixed priority even when legacy acp_token.json is newer', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-r5-prof-'))
  const home = join(root, 'host')
  const profDir = join(root, 'agy-prof')
  const dataDir = join(profDir, 'antigravity-acp')
  mkdirSync(home, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const primaryFile = join(dataDir, 'antigravity-oauth-token')
  const legacyFile = join(dataDir, 'acp_token.json')
  writeFileSync(primaryFile, JSON.stringify({ sub: 'primary-b' }))
  const spec = { id: 'antigravity', profile: true, profileDir: profDir }
  const fpPrimary = readRouteAccountFingerprint(spec, { home: root, stateDir: home, env: {} })

  writeFileSync(legacyFile, JSON.stringify({ sub: 'legacy-a' }))
  utimesSync(legacyFile, new Date('2035-01-01'), new Date('2035-01-01'))
  assert.equal(
    readRouteAccountFingerprint(spec, { home: root, stateDir: home, env: {} }),
    fpPrimary,
    'newer mtime on legacy acp_token.json must never shadow profile antigravity-oauth-token',
  )
})

test('R5 [5] ordinaryUsageAllowed=false passive cooldown expires after resetAt and anchors missing resetAt to fetchedAt', () => {
  let clock = Date.parse('2026-12-24T08:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const withReset = {
    status: 'ok',
    fetchedAt: clock,
    ordinaryUsageAllowed: false,
    groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.2, resetAt: clock + 60_000, disabled: true }] }],
  }
  assert.equal(pool.cooldownOf(primary, { quotaView: withReset })?.cooldownUntil, clock + 60_000)
  clock += 60_001
  assert.equal(pool.cooldownOf(primary, { quotaView: withReset }), null, 'expired resetAt must end ordinaryUsageAllowed=false cooldown instead of renewing')

  const noResetFetchedAt = clock
  const withoutReset = {
    status: 'ok',
    fetchedAt: noResetFetchedAt,
    ordinaryUsageAllowed: false,
    groups: [],
  }
  assert.equal(pool.cooldownOf(primary, { quotaView: withoutReset })?.cooldownUntil, noResetFetchedAt + DEFAULT_COOLDOWN_MS)
  clock += 10_000
  assert.equal(pool.cooldownOf(primary, { quotaView: withoutReset })?.cooldownUntil, noResetFetchedAt + DEFAULT_COOLDOWN_MS, 'missing resetAt must stay anchored to fetchedAt')
  clock = noResetFetchedAt + DEFAULT_COOLDOWN_MS
  assert.equal(pool.cooldownOf(primary, { quotaView: withoutReset }), null)
  assert.equal(pool.cooldownOf(primary, { quotaView: { status: 'ok', ordinaryUsageAllowed: false, groups: [] } }), null, 'missing fetchedAt and resetAt must not loop forever')
})

test('R7 [P2.2] unknown exhaustion preserves the longer owner deadline without a false switch', () => {
  let clock = 1_000_000
  const pool = new QuotaFailoverPool({ now: () => clock })
  pool.syncAccount(primary, 'fpA')
  pool.markExhausted(primary, { accountFingerprint: 'fpA', error: { message: 'Usage limit reached. Resets in 20m.' } })
  pool.markExhausted(primary, { accountFingerprint: null, error: { message: 'Usage limit reached. Resets in 5m.' } })
  const until = 1_000_000 + 20 * 60_000
  assert.equal(pool.exportState().byAccount[`${primary}::fpA`]?.cooldownUntil, until)
  clock += 5 * 60_000 + 1
  const res = pool.syncAccount(primary, 'fpA')
  assert.equal(res.switched, false)
  assert.equal(res.activeCooldown?.cooldownUntil, until)
  clock = until
  assert.equal(pool.syncAccount(primary, 'fpA').activeCooldown, null)
})

test('R5 [7] importState enforces byRoute map key and canonicalizes byAccount keys while dropping null-owner entries', () => {
  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  pool.importState({
    byRoute: {
      [primary]: { route: backup, accountFingerprint: 'fp1', exhaustedAt: fixtureTime, cooldownUntil: fixtureTime + 600_000 },
    },
    byAccount: {
      'forged::key': { route: primary, accountFingerprint: 'fp2', exhaustedAt: fixtureTime, cooldownUntil: fixtureTime + 600_000 },
      'unowned::key': { route: primary, accountFingerprint: null, exhaustedAt: fixtureTime, cooldownUntil: fixtureTime + 600_000 },
    },
  })
  assert.ok(pool.cooldownOf(primary), 'byRoute key wins over mismatched raw.route')
  assert.equal(pool.cooldownOf(backup), null, 'mismatched raw.route must not pollute another route')
  const exported = pool.exportState().byAccount
  assert.equal(exported['forged::key'], undefined)
  assert.equal(exported['unowned::key'], undefined)
  assert.ok(exported[`${primary}::fp2`])
})

test('R5 [8] markHealthy rejects mismatched active cooldown owner on keyMismatch and observeQuota returns false', () => {
  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  const fpOld = 'codex:k:aaaaaaaaaaaa:1111'
  const fpNew = 'codex:k:bbbbbbbbbbbb:2222'
  pool.syncAccount(primary, fpOld)
  pool.markExhausted(primary, { accountFingerprint: fpOld, error: quotaError })
  assert.equal(pool.syncAccount(primary, fpNew).keyMismatch, true)

  assert.equal(pool.markHealthy(primary, { accountFingerprint: fpNew }), false)
  assert.ok(pool.cooldownOf(primary))
  assert.ok(pool.exportState().byAccount[`${primary}::${fpOld}`])
  const healthyView = {
    status: 'ok',
    fetchedAt: fixtureTime + 10_000,
    groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.9, resetAt: fixtureTime + 3_600_000, disabled: false }] }],
  }
  assert.equal(pool.observeQuota(primary, healthyView), false)
  assert.ok(pool.cooldownOf(primary))
})

test('R5 [9] clearProfileProbe persists cleared quotaCooldowns on profile update and remove', async (t) => {
  const host = await quotaHost(t, { profile: true })
  const { rt, adapter, state } = host
  adapter.deps.onQuotaExhausted(backup, { error: quotaError })
  assert.ok(state.quotaCooldowns?.byRoute?.[backup])

  const altDir = mkdtempSync(join(tmpdir(), 'dsb-r5-prof-upd-'))
  t.after(() => rmSync(altDir, { recursive: true, force: true }))
  writeCodexAuth(altDir, { accountId: 'alt-acct', sub: 'alt-acct' })
  await rt.localAgentsEndpoint('local-agent-profile-update', { route: backup, configDir: altDir })
  assert.equal(state.quotaCooldowns?.byRoute?.[backup], undefined, 'profile update must clear persisted route cooldown')
  assert.equal(Object.keys(state.quotaCooldowns?.byAccount ?? {}).some(k => k.startsWith(`${backup}::`)), false)

  adapter.deps.onQuotaExhausted(backup, { error: quotaError })
  assert.ok(state.quotaCooldowns?.byRoute?.[backup])
  await rt.localAgentsEndpoint('local-agent-profile-remove', { route: backup })
  assert.equal(state.quotaCooldowns?.byRoute?.[backup], undefined, 'profile remove must clear persisted route cooldown')
  assert.equal(Object.keys(state.quotaCooldowns?.byAccount ?? {}).some(k => k.startsWith(`${backup}::`)), false)
})

test('R5 [10] ingestLive preserves ordinaryUsageAllowed=false even when windows are empty', () => {
  const probes = new QuotaProbes(() => fixtureTime)
  const view = probes.ingestLive(primary, [], { planType: 'plus', ordinaryUsageAllowed: false })
  assert.equal(view?.status, 'ok')
  assert.equal(view?.ordinaryUsageAllowed, false)
  assert.deepEqual(view?.groups, [])
  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  assert.equal(pool.isCoolingDown(primary, { quotaView: view }), true)
})

test('R5 [11] failover sibling quota block tracks quotaRoute so primary reconcile never wipes backup block', async (t) => {
  const host = await quotaHost(t, { profile: true })
  const { rt, adapter, bot } = host
  adapter.deps.onQuotaExhausted(backup, { error: quotaError })
  const backupMeta = rt.localAgentQuotaBlockMeta(backup)

  // Session targets primary, served by backup, which hits quota with partial output.
  host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
  const entry = rt.liveOf('s')
  entry.quotaAttempt = { route: backup, accountFingerprint: backupMeta.accountFingerprint, generations: {} }
  host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: quotaError } } })

  assert.equal(bot.blocked?.provider, primary)
  assert.equal(bot.blocked?.quotaRoute, backup)
  assert.equal(bot.blocked?.accountFingerprint, backupMeta.accountFingerprint)

  // Primary has NO cooldown; reconciling primary must NOT clear backup's block card.
  rt.reconcileLocalAgentQuota(primary)
  assert.equal(bot.blocked?.quotaRoute, backup, 'healthy primary reconcile must leave backup quota block intact')

  // Switching backup's account lifts the block card owned by backup.
  host.change('backup-new-acct', backup)
  rt.reconcileLocalAgentQuota(backup)
  assert.equal(bot.blocked, undefined)
})

test('R5 [12] suppressed LOCAL_AGENT_QUOTA/EXIT skips rememberFailure/blockTasks and passes suppressedQuota=true', async (t) => {
  const host = await quotaHost(t)
  const { rt } = host
  const lifecycle = []
  const blockedTasks = []
  rt.state.rooms.r1 = { id: 'r1', members: ['b'], sessions: { b: 's' } }
  rt.roomOf = id => rt.state.rooms[id]
  rt.notifyTurnLifecycle = event => lifecycle.push(event)
  rt.groupOwners.set('s', { roomId: 'r1', botId: 'b' })
  rt.blockTasks = (...args) => blockedTasks.push(args)
  let metaChecks = 0
  const origMeta = rt.localAgentQuotaBlockMeta
  rt.localAgentQuotaBlockMeta = () => { metaChecks += 1; return null }
  try {
    host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
    rt.liveOf('s').quotaAttempt = { route: primary, accountFingerprint: 'stale-fp' }
    host.emitTurnEvent('s', primary, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_EXIT', message: 'recycled' } } } })
  } finally {
    rt.localAgentQuotaBlockMeta = origMeta
  }
  assert.equal(metaChecks, 1)
  assert.equal(host.bot.blocked, undefined)
  assert.equal(blockedTasks.length, 0, 'suppressed exit must not mark group tasks blocked')
  assert.equal(lifecycle.at(-1)?.type, 'turn/failed')
  assert.equal(lifecycle.at(-1)?.suppressedQuota, true)
})

test('R5 [13] adapter.recycleQuotaRoute fails closed with LOCAL_AGENT_ERROR when write lease drops mid-close', async (t) => {
  let lease = 'locked'
  const host = await quotaHost(t, { teamWriteAccess: () => lease })
  const { adapter, state, change } = host
  state.sessions.s = { route: primary, cliSessionId: 'stale-a' }
  host.rt.reconcileLocalAgentQuota(primary)
  change('second')
  const closing = Promise.withResolvers()
  adapter.closeRoute = () => closing.promise
  const recyclePromise = adapter.deps.resolveQuotaRoute(primary, { sessionId: 's' })
  assert.equal(recyclePromise.recycleRoute, true)
  const pending = adapter.recycleQuotaRoute(primary)
  lease = undefined
  closing.resolve()
  await assert.rejects(() => pending, { code: 'LOCAL_AGENT_ERROR' })
  assert.equal(state.sessions.s?.cliSessionId, 'stale-a')
})

test('R5 [14] onAdopted replaces currentAccounts from adopted state and drops idle stale pendingRouteRecycle entries', async (t) => {
  const host = await quotaHost(t)
  const { rt, state, change } = host
  const fpA = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  change('second')
  const fpB = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: host.userHome, env: { CODEX_HOME: host.codexHome }, stateDir: host.home })
  assert.notEqual(fpB, fpA)

  // Another host already switched to B, cleared pendingRecycles, and saved B's session record.
  state.sessions.sB = { route: primary, cliSessionId: 'thread-B' }
  state.quotaCooldowns = {
    byRoute: {},
    byAccount: {},
    currentAccounts: { [primary]: fpB },
  }
  host.triggerAdopted()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(state.sessions.sB?.cliSessionId, 'thread-B', 'adopted B session must not be wiped as a fake A->B switch')
  assert.equal(state.quotaCooldowns?.pendingRecycles, undefined)
})

test('R5 [15] onQuotaHealthy refuses to lift bot.blocked or release kickoff when markHealthy refuses under keyMismatch', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, bot } = host
  const keyPath = join(host.home, 'quota-fingerprint.key')
  adapter.deps.onQuotaExhausted(primary, { error: quotaError })
  const origMeta = rt.localAgentQuotaBlockMeta(primary)
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, quotaRoute: primary, sessionId: 's', ...origMeta }
  const released = []
  rt.releaseKickoff = async target => { released.push(target.id); return true }

  unlinkSync(keyPath)
  rt.reconcileLocalAgentQuota(primary)
  adapter.deps.onQuotaHealthy(primary, { accountFingerprint: origMeta.accountFingerprint })
  assert.deepEqual(bot.blocked?.accountFingerprint, origMeta.accountFingerprint, 'keyMismatch must keep bot.blocked intact')
  assert.deepEqual(released, [])
})

test('R5 [16] maintain and forkSession reconcile accounts before reusing sessions, and compact/note snapshot quotaAttempt before dispatch', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, state, change } = host
  const firstFp = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)
  assert.ok(state.sessions.s?.cliSessionId)

  // External switch A -> B before forkSession: must NOT fork A's cliSessionId.
  change('second')
  const forked = await adapter.forkSession('s', 's-fork')
  assert.equal(forked, undefined)
  assert.equal(state.sessions.s, undefined, 'forkSession reconcile clears stale session A')

  // External switch B -> C before maintain: must reconcile and refuse stale session B.
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)
  assert.ok(state.sessions.s?.cliSessionId)
  change('third')
  await assert.rejects(() => adapter.maintain('s', undefined, async () => 'should-not-run'), { code: 'LOCAL_AGENT_ERROR' })
  assert.equal(state.sessions.s, undefined, 'maintain reconcile clears stale session B')

  // compact/note snapshot quotaAttempt BEFORE dispatch even if disk switches before collect sees quota error.
  const fpC = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.notEqual(fpC, firstFp)
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)
  const live = adapter.live.get('s')
  const reported = []
  const origExhausted = adapter.deps.onQuotaExhausted
  adapter.deps.onQuotaExhausted = (_route, opts) => { reported.push(opts?.accountFingerprint) }
  live.engine.compact = () => {
    change('fourth')
    live.engineSession.push({ type: 'error', error: { message: 'Usage limit reached. Resets in 20m.' } })
    return true
  }
  await assert.rejects(() => adapter.compact('s'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(reported[0], fpC, 'compact quota error must attribute to pre-dispatch account C, not post-swap D')

  // Same guarantee for adapter.note(): pre-dispatch account D, not post-swap E.
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)
  const fpD = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.notEqual(fpD, fpC)
  const liveNote = adapter.live.get('s')
  reported.length = 0
  liveNote.engine.prompt = async (session) => {
    change('fifth')
    session.push({ type: 'error', error: { message: 'Usage limit reached. Resets in 20m.' } })
  }
  await assert.rejects(() => adapter.note('s', 'handoff note'), { code: 'LOCAL_AGENT_QUOTA' })
  assert.equal(reported[0], fpD, 'note quota error must attribute to pre-dispatch account D, not post-swap E')
  adapter.deps.onQuotaExhausted = origExhausted
})

test('R6 [1][2] antigravity-unified keyring priority, legacy fallback, and macOS exit 44 not-found handling', async (t) => {
  const winStdout = [
    '',
    'Currently stored credentials:',
    '',
    '    Target: LegacyGeneric:target=gemini:antigravity-unified',
    '    Type: Generic',
    '    User: unified@example.com',
    '',
    '    Target: LegacyGeneric:target=gemini:antigravity',
    '    Type: Generic',
    '    User: legacy@example.com',
    '',
  ].join('\n')
  assert.equal(hasAntigravityKeyringEntry('win32', winStdout, { target: 'gemini:antigravity-unified' }), true)
  assert.equal(
    parseAntigravityKeyringMeta('win32', winStdout, { target: 'gemini:antigravity-unified' }),
    'keyring|win32|target=gemini:antigravity-unified|user=unified@example.com',
  )
  const winConstUnified = '\nCurrently stored credentials:\n\n    Target: LegacyGeneric:target=gemini:antigravity-unified\n    Type: Generic\n    User: antigravity-unified\n'
  assert.equal(parseAntigravityKeyringMeta('win32', winConstUnified, { target: 'gemini:antigravity-unified' }), null)

  if (process.platform === 'darwin') {
    const root = mkdtempSync(join(tmpdir(), 'dsb-r6-keyring-'))
    const userHome = join(root, 'user')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ sub: 'disk-fallback-sub' }))
    t.after(() => {
      invalidateAntigravityKeyringMeta()
      rmSync(root, { recursive: true, force: true })
    })

    // Unified entry wins over legacy when both exist.
    invalidateAntigravityKeyringMeta()
    const seen = []
    const unifiedRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async (_cmd, args) => {
        const acct = args[args.indexOf('-a') + 1]
        seen.push(acct)
        return {
          ok: true,
          code: 0,
          stdout: `"acct"<blob>="${acct}"\n"cdat"<timedate>=0x32303237  "2027"\n`,
          stderr: '',
          error: null,
        }
      },
    })
    assert.deepEqual(seen, ['antigravity-unified'])
    assert.equal(unifiedRes.present, true)
    assert.equal(unifiedRes.meta, 'keyring|darwin|acct=antigravity-unified|cdat=32303237')

    // Legacy version (< 1.5.30) queries only `antigravity`.
    const legacySeen = []
    const legacyRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      version: '1.5.20',
      force: true,
      runCommand: async (_cmd, args) => {
        const acct = args[args.indexOf('-a') + 1]
        legacySeen.push(acct)
        return {
          ok: true,
          code: 0,
          stdout: `"acct"<blob>="${acct}"\n"cdat"<timedate>=0x32303235  "2025"\n`,
          stderr: '',
          error: null,
        }
      },
    })
    assert.deepEqual(legacySeen, ['antigravity'])
    assert.equal(legacyRes.meta, 'keyring|darwin|acct=antigravity|cdat=32303235')

    // Unified exit 44 (not found) falls back to legacy; both 44 -> present: false -> disk token fallback.
    const fallbackSeen = []
    const fallbackRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async (_cmd, args) => {
        const acct = args[args.indexOf('-a') + 1]
        fallbackSeen.push(acct)
        if (acct === 'antigravity-unified') {
          return { ok: false, code: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.', error: new Error('probe exited with code 44') }
        }
        return { ok: true, code: 0, stdout: '"acct"<blob>="antigravity"\n"cdat"<timedate>=0x32303236  "2026"\n', stderr: '', error: null }
      },
    })
    assert.deepEqual(fallbackSeen, ['antigravity-unified', 'antigravity'])
    assert.equal(fallbackRes.present, true)
    assert.equal(fallbackRes.meta, 'keyring|darwin|acct=antigravity|cdat=32303236')

    // Both missing (exit 44) caches present: false and unlocks disk token fallback.
    const missingRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async () => ({
        ok: false,
        code: 44,
        stdout: '',
        stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
        error: new Error('probe exited with code 44'),
      }),
    })
    assert.deepEqual({ present: missingRes.present, meta: missingRes.meta }, { present: false, meta: null })
    const fpDisk = readRouteAccountFingerprint({ id: 'antigravity' }, { home: userHome, stateDir: home, env: {} })
    assert.ok(fpDisk, 'exit 44 not-found must allow disk token fallback')

    // Unified present without parseable cdat fails closed without falling back to legacy.
    const unparseableSeen = []
    const unparseableRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async (_cmd, args) => {
        const acct = args[args.indexOf('-a') + 1]
        unparseableSeen.push(acct)
        return { ok: true, code: 0, stdout: '"acct"<blob>="antigravity-unified"\n', stderr: '', error: null }
      },
    })
    assert.deepEqual(unparseableSeen, ['antigravity-unified'])
    assert.deepEqual({ present: unparseableRes.present, meta: unparseableRes.meta }, { present: true, meta: null })

    // Transient error (e.g. exit 36 keychain locked) keeps cached metadata instead of switching to present: false.
    await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async () => ({ ok: true, code: 0, stdout: '"acct"<blob>="antigravity-unified"\n"cdat"<timedate>=0x32303238  "2028"\n', stderr: '', error: null }),
    })
    const lockedRes = await probeAntigravityKeyringMeta({
      platform: 'darwin',
      force: true,
      runCommand: async () => ({ ok: false, code: 36, stdout: '', stderr: 'User interaction is not allowed.', error: new Error('probe exited with code 36') }),
    })
    assert.equal(lockedRes.present, true)
    assert.equal(lockedRes.meta, 'keyring|darwin|acct=antigravity-unified|cdat=32303238')
  }
})

test('R6 [3] stream() snapshots quotaAttempt after liveFor finishes waiting across A->B account switch', async (t) => {
  const host = await quotaHost(t)
  const { rt, adapter, change } = host
  const fpA = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)

  const reported = []
  const origExhausted = adapter.deps.onQuotaExhausted
  adapter.deps.onQuotaExhausted = (route, opts) => {
    reported.push({ route, fp: opts?.accountFingerprint })
    origExhausted(route, opts)
  }
  const origLiveFor = adapter.liveFor.bind(adapter)
  let switchedDuringWait = false
  adapter.liveFor = async (options, cwd, extra) => {
    if (!switchedDuringWait) {
      switchedDuringWait = true
      change('second')
      await rt.reconcileLocalAgentQuota(primary)
    }
    const live = await origLiveFor(options, cwd, extra)
    live.engine.prompt = async (session) => {
      session.push({ type: 'error', error: { message: 'Usage limit reached. Resets in 20m.' } })
    }
    return live
  }

  await assert.rejects(() => host.runTurn('s', primary), { code: 'LOCAL_AGENT_QUOTA' })
  const fpB = rt.localAgentQuotaBlockMeta(primary).accountFingerprint
  assert.notEqual(fpB, fpA)
  assert.equal(reported.length, 1)
  assert.equal(reported[0].fp, fpB, 'quota error after liveFor wait must attribute to account B, not stale A')
})

test('R6 [4] importState advances route generation when cooldown or account changes so pre-adoption turns cannot clear it', () => {
  const pool = new QuotaFailoverPool({ now: () => fixtureTime })
  const genBefore = pool.generationOf(primary)
  const saved = {
    byRoute: {
      [primary]: {
        route: primary,
        accountFingerprint: 'k1:aaa',
        exhaustedAt: fixtureTime - 1000,
        cooldownUntil: fixtureTime + 60_000,
        resetsAtKnown: true,
        consecutiveExhaustions: 1,
      },
    },
    byAccount: {},
    currentAccounts: { [primary]: 'k1:aaa' },
  }
  pool.importState(saved, { replaceCurrentAccounts: true })
  const genAfter = pool.generationOf(primary)
  assert.ok(genAfter > genBefore, 'importState must advance generation when cooldown is imported')
  assert.equal(pool.markHealthy(primary, { generation: genBefore, accountFingerprint: 'k1:aaa' }), false)
  assert.equal(pool.isCoolingDown(primary), true)

  // Re-importing identical state must not bump generation again.
  pool.importState(saved, { replaceCurrentAccounts: true })
  assert.equal(pool.generationOf(primary), genAfter)
})

test('R6 [5] stream() and ask() await warmQuotaAccount before snapshotting quotaAttempt', async (t) => {
  const host = await quotaHost(t)
  const { adapter } = host
  let warmed = false
  let warmCalls = 0
  const events = []
  const origWarm = adapter.deps.warmQuotaAccount
  const origFp = adapter.deps.quotaFingerprintOf
  adapter.deps.warmQuotaAccount = async () => {
    warmCalls += 1
    events.push('warm-start')
    await new Promise(resolve => setTimeout(resolve, 10))
    warmed = true
    events.push('warm-done')
  }
  adapter.deps.quotaFingerprintOf = (route, sessionId) => {
    events.push(`fp:${warmed}`)
    return warmed ? origFp(route, sessionId) : null
  }
  try {
    await host.runTurn('s', primary)
    assert.ok(warmCalls >= 1)
    assert.deepEqual(events.slice(0, 3), ['warm-start', 'warm-done', 'fp:true'])

    warmed = false
    events.length = 0
    const origSpawn = adapter.deps.spawnEngine
    adapter.deps.spawnEngine = (...args) => {
      const eng = origSpawn(...args)
      return {
        ...eng,
        prompt: async (session) => {
          session.push({ type: 'text', text: 'side-ok' })
          session.push({ type: 'done' })
        },
      }
    }
    const text = await adapter.ask('s-ask', { route: primary, prompt: 'ping', system: 'sys' })
    assert.equal(text, 'side-ok')
    assert.deepEqual(events.slice(0, 3), ['warm-start', 'warm-done', 'fp:true'])
  } finally {
    adapter.deps.warmQuotaAccount = origWarm
    adapter.deps.quotaFingerprintOf = origFp
  }
})

test('R6 [6] onAdopted closes local warm live worker from A when currentAccounts switches A->B without dropping adopted B sessions', async (t) => {
  const host = await quotaHost(t)
  const { adapter, state, change } = host
  assert.equal(await host.runTurn('s', primary), 'ok-from-' + primary)
  assert.equal(adapter.live.has('s'), true, 'host should hold a warm live worker on account A')

  change('second')
  const fpB = readRouteAccountFingerprint({ id: 'codex-cli' }, { home: host.userHome, env: { CODEX_HOME: host.codexHome }, stateDir: host.home })
  const closedRoutes = []
  const origCloseRoute = adapter.closeRoute.bind(adapter)
  adapter.closeRoute = (route, reason, opts) => {
    closedRoutes.push(route)
    return origCloseRoute(route, reason, opts)
  }

  state.sessions.sB = { route: primary, cliSessionId: 'thread-B' }
  state.quotaCooldowns = {
    byRoute: {},
    byAccount: {},
    currentAccounts: { [primary]: fpB },
  }
  host.triggerAdopted()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(closedRoutes.includes(primary), 'onAdopted must close warm local live route from account A')
  assert.equal(adapter.live.has('s'), false, 'warm worker from account A must be detached')
  assert.equal(state.sessions.sB?.cliSessionId, 'thread-B', 'adopted B session record must survive')
})

test('R6 [7] local-agent-profile-update restores route cooldowns and store.quotaCooldowns when rt.save() fails', async (t) => {
  const host = await quotaHost(t, { profile: true })
  const { rt, adapter, state } = host
  adapter.deps.onQuotaExhausted(backup, { error: quotaError })
  const savedBefore = structuredClone(state.quotaCooldowns)
  const metaBefore = rt.localAgentQuotaBlockMeta(backup)
  assert.ok(savedBefore?.byRoute?.[backup])
  assert.ok(Number.isFinite(metaBefore?.cooldownUntil))

  const altDir = mkdtempSync(join(tmpdir(), 'dsb-r6-prof-rollback-'))
  t.after(() => rmSync(altDir, { recursive: true, force: true }))
  writeCodexAuth(altDir, { accountId: 'alt-acct', sub: 'alt-acct' })

  const origSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  try {
    await assert.rejects(
      () => rt.localAgentsEndpoint('local-agent-profile-update', { route: backup, configDir: altDir }),
      /disk full/,
    )
  } finally {
    rt.save = origSave
  }
  assert.deepEqual(state.quotaCooldowns?.byRoute?.[backup], savedBefore.byRoute[backup])
  assert.equal(
    Object.keys(state.quotaCooldowns?.byAccount ?? {}).some(k => k.startsWith(`${backup}::`)),
    true,
    'archived account cooldowns must be restored after failed profile save',
  )
  assert.equal(rt.localAgentQuotaBlockMeta(backup)?.cooldownUntil, metaBefore.cooldownUntil)
})

test('R6 [8] suppressed LOCAL_AGENT_QUOTA hands back later/joined coord deliveries instead of settling them via unrecoverableFailure', async (t) => {
  const host = await quotaHost(t)
  const { rt } = host
  const delivered = []
  const settled = []
  rt.deliver = async (payload) => { delivered.push(payload) }
  rt.settleUnadmittedDelivery = (...args) => { settled.push(args); return true }
  rt.hasActiveWorkClaim = () => true
  rt.workOf = info => info?.coordWorkId
  rt.coordDb = {
    getWork: id => ({
      workId: id,
      kind: 'delegated',
      sessionId: 's',
      status: 'running',
      claimToken: id === 'W-later' ? 'tok-later' : id === 'W-joined' ? 'tok-joined' : 'tok-open',
    }),
  }
  const origMeta = rt.localAgentQuotaBlockMeta
  rt.localAgentQuotaBlockMeta = () => null
  try {
    host.emitTurnEvent('s', primary, { type: 'turn/start', data: { turn: 1 } })
    host.emitTurnEvent('s', primary, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: 'initial request' }],
        source: {
          kind: 'bot',
          role: 'request',
          senderSessionId: 'caller-0',
          senderName: 'Caller0',
          exchangeId: 'ex-open',
          coordWorkId: 'W-open',
          coordClaimToken: 'tok-open',
        },
      },
    })
    rt.liveOf('s').quotaAttempt = { route: primary, accountFingerprint: 'stale-fp' }
    // Steer a later coord reply and a joined coord request into turn 1 before suppressed quota error ends it.
    host.emitTurnEvent('s', primary, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: 'later reply' }],
        source: {
          kind: 'bot',
          role: 'reply',
          work: 'W-later',
          senderSessionId: 'caller-1',
          senderName: 'Caller',
          exchangeId: 'ex-later',
          coordWorkId: 'W-later',
          coordClaimToken: 'tok-later',
        },
      },
    })
    host.emitTurnEvent('s', primary, {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: 'joined request' }],
        source: {
          kind: 'bot',
          role: 'request',
          senderSessionId: 'caller-2',
          senderName: 'Caller',
          exchangeId: 'ex-joined',
          coordWorkId: 'W-joined',
          coordClaimToken: 'tok-joined',
        },
      },
    })
    host.emitTurnEvent('s', primary, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'error', error: { code: 'LOCAL_AGENT_QUOTA', message: 'stale account quota' } } },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
  } finally {
    rt.localAgentQuotaBlockMeta = origMeta
  }
  assert.equal(settled.length, 0, 'suppressed stale-account quota must not settle later/joined coord deliveries as unrecoverable failures')
  assert.equal(delivered.some(d => d.coordWorkId === 'W-later' && d.deferred === true), true)
  assert.equal(delivered.some(d => d.coordWorkId === 'W-joined' && d.deferred === true), true)
})

test('R7 [P1.1] recycle holds its gate and shares the save until a skipped write can be retried', async t => {
  const { adapter, state, change, rt } = await quotaHost(t)
  await rt.reconcileLocalAgentQuota(primary)
  state.sessions.s = { route: primary, cliSessionId: 'old-session' }
  const saving = Promise.withResolvers()
  const started = Promise.withResolvers()
  const original = rt.save
  rt.save = async opts => {
    if (!opts?.required) return
    started.resolve()
    return saving.promise
  }
  change('second')
  const first = rt.reconcileLocalAgentQuota(primary)
  await started.promise
  const gated = adapter.hasRouteGate(primary)
  const concurrent = adapter.deps.recycleQuotaRoute(primary)
  const pendingOnDisk = state.quotaCooldowns.pendingRecycles
  change('third')
  const third = rt.reconcileLocalAgentQuota(primary)
  saving.resolve({ skipped: true })
  const results = await Promise.all([first, concurrent, third])
  rt.save = original
  assert.equal(gated, true)
  assert.equal(pendingOnDisk, undefined)
  assert.deepEqual(results, [false, false, false])
  assert.equal(adapter.hasRouteGate(primary), false)
  assert.deepEqual(state.quotaCooldowns.pendingRecycles, [primary])
  assert.equal(await adapter.deps.recycleQuotaRoute(primary), true)
  assert.equal(state.sessions.s, undefined)
  assert.equal(state.quotaCooldowns.pendingRecycles, undefined)
})

test('R7 [P1.2] a real switch under the rebuilt key invalidates affinity but retains the old cooldown', () => {
  const pool = new QuotaFailoverPool()
  const older = 'codex:k:aaaaaaaaaaaa:1111'
  const first = 'codex:k:bbbbbbbbbbbb:2222'
  const second = 'codex:k:bbbbbbbbbbbb:3333'
  pool.syncAccount(primary, older)
  const deadline = pool.markExhausted(primary, { accountFingerprint: older, error: quotaError }).cooldownUntil
  assert.equal(pool.syncAccount(primary, first).switched, false)
  const epoch = pool.generationOf(primary)
  const swap = pool.syncAccount(primary, second)
  assert.equal(swap.switched, true)
  assert.equal(swap.restored, true)
  assert.ok(pool.generationOf(primary) > epoch)
  assert.equal(pool.syncAccount(primary, second).switched, false)
  assert.equal(pool.cooldownOf(primary).cooldownUntil, deadline)
})

test('R7 [P1.4] a primary account switch releases a sibling-served quota block exactly once', async t => {
  const { rt, bot, change, adapter } = await quotaHost(t, { profile: true })
  await rt.reconcileLocalAgentQuota(primary)
  adapter.deps.onQuotaExhausted(backup, { error: quotaError })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, quotaRoute: backup, ...rt.localAgentQuotaBlockMeta(backup) }
  let released = 0
  rt.releaseKickoff = async () => { released++ }
  change('new-primary')
  await rt.reconcileLocalAgentQuota(primary)
  await rt.reconcileLocalAgentQuota(primary)
  assert.equal(bot.blocked, undefined)
  assert.equal(released, 1)
  assert.ok(rt.localAgentQuotaBlockMeta(backup)?.cooldownUntil)
})

test('R7 [P1.4] retry reconciles the serving sibling and the configured provider before dispatch', async t => {
  const { rt, bot } = await quotaHost(t, { profile: true })
  bot.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: primary, quotaRoute: backup, sessionId: 's' }
  const routes = []
  const stop = new Error('stop before dispatch')
  rt.deliver = async () => { throw stop }
  rt.reconcileLocalAgentQuota = async route => {
    routes.push(route)
    if (routes.length === 2) throw stop
  }
  await assert.rejects(rt.resumeBot(bot), stop)
  assert.deepEqual(new Set(routes), new Set([primary, backup]))
})

for (const method of ['stream', 'ask']) {
  test(`R7 [P1.3] ${method} warms the pool again before reactive selection`, async t => {
    const host = await quotaHost(t, { profile: true, quotaBehavior: route => route === primary ? 'quota' : 'ok' })
    const { deps } = host.adapter
    const resolve = deps.resolveQuotaRoute
    let ready = false
    deps.warmQuotaAccount = async () => { ready = true }
    deps.resolveQuotaRoute = (route, opts) => {
      if (opts.exclude?.has(primary)) assert.ok(ready, 'reactive selection used an unwarmed pool')
      const result = resolve(route, opts)
      ready = false
      return result
    }
    const result = method === 'ask'
      ? await host.adapter.ask('s', { route: primary, model: 'default', prompt: 'hello', system: '' })
      : await host.runTurn('s', primary)
    assert.equal(result, 'ok-from-' + backup)
  })

  test(`R7 [P1.5] ${method} cannot dispatch after warming reveals a cooling sibling`, async t => {
    const host = await quotaHost(t, { profile: true })
    const { deps } = host.adapter
    deps.onQuotaExhausted(primary, { error: quotaError })
    let acquired = false
    const liveFor = host.adapter.liveFor.bind(host.adapter)
    host.adapter.liveFor = (...args) => {
      acquired = true
      return liveFor(...args)
    }
    deps.warmQuotaAccount = async route => {
      if (route === backup) deps.onQuotaExhausted(backup, { error: quotaError })
    }
    await assert.rejects(method === 'ask'
      ? host.adapter.ask('s', { route: primary, model: 'default', prompt: 'hello', system: '' })
      : host.runTurn('s', primary), { code: 'LOCAL_AGENT_QUOTA' })
    assert.equal(acquired, false)
    assert.equal(host.spawnCounts.prompts, 0)
  })
}

test('R7 [P2.1] invalidation and forced refresh supersede late keyring probes', async t => {
  if (!['darwin', 'win32'].includes(process.platform)) return t.skip('no OS keyring probe')
  t.after(invalidateAntigravityKeyringMeta)
  for (const force of [true, false]) {
    invalidateAntigravityKeyringMeta()
    const delayed = Promise.withResolvers()
    const first = probeAntigravityKeyringMeta({ env: {}, runCommand: () => delayed.promise })
    if (!force) invalidateAntigravityKeyringMeta()
    let started = false
    const next = probeAntigravityKeyringMeta({ env: {}, force, runCommand: async () => {
      started = true
      return { error: { code: 'ENOENT' } }
    } })
    const fresh = started && await next
    delayed.resolve({ timedOut: true })
    await first
    await next
    assert.equal(started, true)
    assert.equal(peekAntigravityKeyringMeta({ env: {} }).present, fresh.present)
  }
})

test('R7 [P2.3] explicit unknown success cannot clear the known account even at matching generation', () => {
  const pool = new QuotaFailoverPool()
  pool.syncAccount(primary, 'first')
  pool.markExhausted(primary, { accountFingerprint: 'first', error: quotaError })
  const generation = pool.generationOf(primary)
  assert.equal(pool.markHealthy(primary, { generation, accountFingerprint: null }), false)
  assert.ok(pool.cooldownOf(primary))
  assert.ok(pool.exportState().byAccount[primary + '::first'])
  assert.equal(pool.markHealthy(primary, { generation, accountFingerprint: 'first' }), true)
})

test('R7 model-specific account cooldowns survive restart and swap back without blocking a sibling model', () => {
  const pool = new QuotaFailoverPool()
  pool.syncAccount(primary, 'first')
  pool.markExhausted(primary, { model: 'one', accountFingerprint: 'first', error: quotaError })
  pool.syncAccount(primary, 'second')
  const restored = new QuotaFailoverPool()
  restored.importState(pool.exportState())
  assert.equal(restored.cooldownOf(primary, { model: 'one' }), null)
  restored.syncAccount(primary, 'first')
  assert.ok(restored.cooldownOf(primary, { model: 'one' }))
  assert.equal(restored.cooldownOf(primary, { model: 'two' }), null)
})

test('R7 [P1.3] warming an Antigravity profile awaits the global sibling probe before selection', async t => {
  if (!['darwin', 'win32'].includes(process.platform)) return t.skip('no OS keyring probe')
  invalidateAntigravityKeyringMeta()
  t.after(invalidateAntigravityKeyringMeta)
  let probes = 0
  const host = await quotaHost(t, { probeKeyringMeta: async () => { probes++; return null } })
  const before = probes
  await host.adapter.deps.warmQuotaAccount('local-antigravity@work')
  assert.equal(probes, before + 1)
})

test('R7 [P1.1] rejected recycle save leaves a retry marker and releases the route', async t => {
  const { adapter, state, change, rt } = await quotaHost(t)
  await rt.reconcileLocalAgentQuota(primary)
  change('next')
  const save = rt.save
  rt.save = async opts => {
    if (opts?.required) throw new Error('fixture write failure')
  }
  await assert.rejects(rt.reconcileLocalAgentQuota(primary), /fixture write failure/)
  assert.equal(adapter.hasRouteGate(primary), false)
  assert.deepEqual(state.quotaCooldowns.pendingRecycles, [primary])
  rt.save = save
  assert.equal(await adapter.deps.recycleQuotaRoute(primary), true)
  assert.equal(state.quotaCooldowns.pendingRecycles, undefined)
})
