// Scan-time integration for the harness routes: a route is found exactly when
// its probe resolves, its entry carries the pseudo-path instead of a CLI path,
// no version or sign-in probe ever spawns for it, and a plain CLI route is
// untouched by the harness branch.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { install } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

async function host(t, { harnessProbe, versionProbeCalls = [], signInProbeCalls = [] } = {}) {
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const home = mkdtempSync(join(tmpdir(), 'dsb-wb-home-'))
  const ctx = fakeContext({ services: { llm } })
  const rt = {
    ctx, home,
    state: { bots: {}, localAgents: { custom: [], profiles: [], sessions: {} } },
    warn: () => {}, save: async () => {},
  }
  t.after(async () => {
    await ctx.dispose()
    await owner.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  install(rt, {
    harnessProbe: harnessProbe ?? (() => undefined),
    probeVersion: async (...args) => { versionProbeCalls.push(args); return undefined },
    probeSignIn: async (...args) => { signInProbeCalls.push(args); return null },
  })
  return { rt, llm, versionProbeCalls, signInProbeCalls }
}

test('a harness route is found through its probe with the pseudo-path', async (t) => {
  const { rt, versionProbeCalls, signInProbeCalls } = await host(t, {
    harnessProbe: productId => (productId === 'workbuddy-desktop' ? { version: '0.2.0-beta.16', pinned: true } : undefined),
  })
  const agents = await rt.localAgentsEndpoint('local-agents', {})
  const entry = agents.detected.find(agent => agent.route === 'local-workbuddy-desktop')
  assert.ok(entry !== undefined, `local-workbuddy-desktop must be detected: ${JSON.stringify(agents.detected.map(a => a.route))}`)
  assert.equal(entry.path, 'harness://workbuddy-desktop')
  assert.match(entry.version ?? '', /0\.2\.0-beta\.16/)
  assert.ok(!/\(unpinned\)/.test(entry.version ?? ''))
  assert.equal(entry.signIn, undefined, 'the harness does not share the desktop sign-in')
  assert.equal(entry.signedIn, null, 'no sign-in probe runs for a harness route')
  // The international route stayed undetected and no CLI probes were spawned.
  assert.equal(agents.detected.some(agent => agent.route === 'local-workbuddy-desktop-ai'), false)
  for (const [path] of versionProbeCalls) {
    assert.ok(!String(path).startsWith('harness://'), `a version probe must never spawn for ${path}`)
  }
  for (const [path] of signInProbeCalls) {
    assert.ok(!String(path).startsWith('harness://'), `a sign-in probe must never spawn for ${path}`)
  }
  assert.equal(rt.isLocalAgentInstalled('local-workbuddy-desktop'), true)
  assert.equal(rt.isLocalAgentAvailable('local-workbuddy-desktop'), true)
  assert.equal(rt.localAgentSupportsFork('local-workbuddy-desktop'), true)
  assert.equal(await rt.ensureLocalAgentForkCapability('local-workbuddy-desktop'), true)
})

test('an unpinned harness package is reported, not refused', async (t) => {
  let version = '0.2.0-beta.17'
  const { rt } = await host(t, {
    harnessProbe: () => ({ version, pinned: false }),
  })
  const agents = await rt.localAgentsEndpoint('local-agents', {})
  const entry = agents.detected.find(agent => agent.route === 'local-workbuddy-desktop')
  assert.ok(entry !== undefined)
  assert.match(entry.version ?? '', /\(unpinned\)/)
  version = '0.2.0-beta.18'
  const refreshed = await rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.match(refreshed.detected.find(agent => agent.route === entry.route)?.version ?? '', /0\.2\.0-beta\.18/)
})

test('without a probe result the harness routes are absent entirely', async (t) => {
  const { rt } = await host(t, { harnessProbe: () => undefined })
  const agents = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(agents.detected.some(agent => agent.route === 'local-workbuddy-desktop'), false)
  assert.equal(agents.detected.some(agent => agent.route === 'local-workbuddy-desktop-ai'), false)
  assert.equal(rt.isLocalAgentInstalled('local-workbuddy-desktop'), false)
  assert.equal(rt.isLocalAgentAvailable('local-workbuddy-desktop'), false)
  assert.equal(rt.isLocalAgentRoute('local-workbuddy-desktop'), true, 'the route id is still a valid local route')
})

test('disposing during an in-flight harness probe aborts it and skips route registration', async () => {
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const home = mkdtempSync(join(tmpdir(), 'dsb-wb-home-'))
  const ctx = fakeContext({ services: { llm } })
  let probeSignal
  let releaseProbe
  const probeEntered = new Promise((resolve) => {
    const rt = {
      ctx, home,
      state: { bots: {}, localAgents: { custom: [], profiles: [], sessions: {} } },
      warn: () => {}, save: async () => {},
    }
    install(rt, {
      harnessProbe: (_productId, { signal } = {}) => {
        probeSignal = signal
        resolve()
        return new Promise((done) => { releaseProbe = () => done({ version: '0.2.0-beta.16', pinned: true }) })
      },
      probeVersion: async () => undefined,
      probeSignIn: async () => null,
    })
  })
  try {
    await probeEntered
    const disposePromise = ctx.dispose()
    assert.equal(probeSignal?.aborted, true, 'teardown aborts in-flight harnessProbe')
    releaseProbe()
    await disposePromise
    assert.equal(llm.listProviders().some(p => p.id.startsWith('local-workbuddy-')), false, 'disposed scan must not re-register routes')
  } finally {
    await owner.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
