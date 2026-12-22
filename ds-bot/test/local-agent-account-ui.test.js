// PR 1a UI seam tests for the Local agents account center. These use the real
// client components with a stateful React harness and mock only the api/bot
// fetch transport; no host, real CLI, account, network or credential is used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle(`
    export { AccountRow, accountGroups, safeAuthUrl, signedInOf } from './src/client/local-agent-accounts.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    return harness.React
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  return { harness, ...mod.exports }
}

async function loadPage() {
  const code = await loadClientBundle(`
    export { LocalAgentsPage } from './src/client/local-agents-page.js'
    export { LocalAgentMenuList, CliList, localAgentsInvalidationKey, useLocalAgents, mergeLocalAgents } from './src/client/agent-cards.js'
    export { UsageQuotasCard, warmClientQuotas } from './src/client/quota-strip.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    return harness.React
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  return { harness, ...mod.exports }
}

function findAll(tree, match, out = []) {
  if (Array.isArray(tree)) {
    for (const child of tree) findAll(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  for (const child of tree.children ?? []) findAll(child, match, out)
  return out
}
function find(tree, match) {
  return findAll(tree, match)[0]
}
function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}
const buttonByText = (tree, label) => find(tree, node => node.type === 'button' && textOf(node).includes(label))

function installFetch(t, handler) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (route, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const value = await handler(body.endpoint, body.payload ?? {})
    return {
      ok: true,
      json: async () => ({ ok: true, value }),
    }
  }
  t.after(() => { globalThis.fetch = before })
  return calls
}

const flush = async (rounds = 4) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

test('safeAuthUrl accepts https and loopback http, rejects credentials and dangerous schemes', async () => {
  const { safeAuthUrl } = await load()
  assert.equal(safeAuthUrl('https://auth.openai.com/codex/device'), 'https://auth.openai.com/codex/device')
  assert.equal(safeAuthUrl('http://localhost:1455/callback'), 'http://localhost:1455/callback')
  assert.equal(safeAuthUrl('http://127.0.0.1:1455/callback'), 'http://127.0.0.1:1455/callback')
  assert.equal(safeAuthUrl('javascript:alert(1)'), null)
  assert.equal(safeAuthUrl('http://169.254.169.254/latest/meta-data'), null)
  assert.equal(safeAuthUrl('https://user:pw@example.com/login'), null)
  assert.equal(safeAuthUrl('not a url'), null)
})

test('accountGroups pairs Global and named accounts with the rich view and degrades without it', async () => {
  const { accountGroups } = await load()
  const legacy = {
    detected: [{ route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: 'C:\\codex.cmd', signIn: 'codex login', signedIn: false, supportsProfiles: true }],
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', version: '0.80.0', signIn: 'codex login', signedIn: false, available: true, configDir: 'legacy-dir' }],
  }
  const rich = {
    accounts: [
      { baseRoute: 'local-codex-cli', loginState: 'signed-in', label: 'Global', accountLabel: 'global@example.invalid', plan: 'pro', configDir: 'global-dir', refs: { bots: 1, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true } },
      { baseRoute: 'local-codex-cli', profileId: 'work', loginState: 'signed-out', accountLabel: 'work@example.invalid', configDir: 'work-dir', refs: { bots: 2, rooms: 1, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true } },
    ],
  }
  const groups = accountGroups(legacy, rich)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].accounts.length, 2)
  assert.equal(groups[0].accounts[0].isGlobal, true)
  assert.equal(groups[0].accounts[0].title, 'Codex CLI')
  assert.equal(groups[0].accounts[0].label, 'global@example.invalid', 'identity comes from accountLabel, never the row-name label')
  assert.equal(groups[0].accounts[0].signedIn, true)
  assert.equal(groups[0].accounts[0].configDir, 'global-dir')
  assert.equal(groups[0].accounts[1].route, 'local-codex-cli@work')
  assert.equal(groups[0].accounts[1].title, 'Work')
  assert.equal(groups[0].accounts[1].label, 'work@example.invalid')
  assert.equal(groups[0].accounts[1].signedIn, false)
  assert.equal(groups[0].accounts[1].configDir, 'work-dir')
  assert.equal(groups[0].accounts[1].refs.bots, 2)
  assert.equal(groups[0].accounts[1].canLogin, true)

  // If the desktop-only rich endpoint is unavailable, the old copy-command path remains.
  const degraded = accountGroups(legacy, null)
  assert.equal(degraded[0].accounts[0].canLogin, false)
  assert.equal(degraded[0].accounts[0].signedIn, false)
  assert.equal(degraded[0].accounts[1].configDir, 'legacy-dir')
})

test('Sign in opens the official login panel, starts exactly one begin, renders url/code, and cancel calls cancel once', async (t) => {
  const { harness, AccountRow } = await load()
  const expiresAt = Date.now() + 60_000
  const calls = installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    if (endpoint === 'local-agent-login-status') return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt, acceptsCode: false, state: 'waiting' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  let changed = 0
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false, onChanged: () => { changed += 1 } }))
  let tree = render()
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'panel starts closed')
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'login panel opens under the account row')
  assert.match(textOf(panel), /Open sign-in page/)
  assert.match(textOf(panel), /FCOD-E42A/)
  const link = find(panel, node => node.type === 'a')
  assert.equal(link.props.href, 'https://auth.openai.com/codex/device')
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noopener noreferrer')
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-begin').length, 1, 'opening the panel starts exactly one login')

  buttonByText(panel, 'Cancel').props.onClick()
  await flush()
  tree = render()
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'cancel closes the panel')
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length, 1, 'cancel reaches the host once')
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-begin').length, 1, 'cancel does not restart sign-in')
  assert.equal(changed, 0, 'cancel does not count as a completed sign-in')
  harness.unmount()
})

test('manual authorization-code panel submits {route, code} and closes after complete', async (t) => {
  const { harness, AccountRow } = await load()
  const calls = installFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-submit') {
      assert.equal(payload.route, 'local-claude-code')
      assert.equal(payload.code, 'right-code-123')
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', acceptsCode: true, state: 'complete' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  let changed = 0
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false, onChanged: () => { changed += 1 } }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  const input = find(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code')
  assert.ok(input, 'acceptsCode=true renders the paste-back input')
  input.props.onChange({ target: { value: 'right-code-123' } })
  tree = render()
  buttonByText(tree, 'Submit code').props.onClick()
  await flush(8)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-submit').length, 1)
  assert.equal(changed, 1, 'completion refreshes the account view')
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'completed panel closes')
  harness.unmount()
})

// Installs a fetch mock whose handler may answer per call with:
//   value              → a successful { ok, value } reply
//   { error: {...} }   → a host refusal { ok: false, error }
//   a thrown Error     → a network-level failure (fetch itself rejects)
//   a promise          → resolved when the test decides (in-flight control)
function installControllableFetch(t, handler) {
  const before = globalThis.fetch
  const calls = []
  globalThis.fetch = async (route, init) => {
    const body = JSON.parse(init.body)
    calls.push({ ...body, at: Date.now() })
    const answer = await handler(body.endpoint, body.payload ?? {}, calls.length)
    return {
      ok: true,
      json: async () => {
        if (answer && typeof answer === 'object' && answer.error !== undefined) return { ok: false, error: answer.error }
        return { ok: true, value: answer }
      },
    }
  }
  t.after(() => { globalThis.fetch = before })
  return calls
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('finding 6: closing the panel after a polling transport failure still cancels the login on the host', async (t) => {
  // Hiro P2-7: a status request that fails must never strand the host-side
  // login. active stays meaningful across transport failures, so Cancel, Esc
  // and unmount all still reach local-agent-login-cancel.
  const { harness, AccountRow } = await load()
  const expiresAt = Date.now() + 60_000
  const challenge = { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt, acceptsCode: false, state: 'waiting' }
  let polls = 0
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') return challenge
    if (endpoint === 'local-agent-login-status') {
      polls += 1
      throw new Error('socket hang up')
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  let panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'panel open with the challenge')

  // Let at least one poll fire and fail (polls run on a 2s interval).
  await untilValue(() => polls >= 1, 5000, 'first failing status poll')
  tree = render()
  panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the panel survives a transport failure — the login may still be alive on the host')

  buttonByText(panel, 'Cancel').props.onClick()
  await flush()
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length, 1, 'cancel reaches the host even though polling failed')
  harness.unmount()

  // Unmounting an open panel after failures must cancel too (Esc/close paths share cancelHost).
  const render2 = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  tree = render2()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render2()
  await flush()
  tree = render2()
  assert.ok(find(tree, node => node.props?.className?.includes?.('bt-la-login')), 'second panel open')
  const cancelsBefore = calls.filter(call => call.endpoint === 'local-agent-login-cancel').length
  harness.unmount()
  await flush()
  assert.ok(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length > cancelsBefore, 'unmounting the panel cancels the login on the host')
})

async function untilValue(check, timeoutMs, label) {
  const start = Date.now()
  for (;;) {
    if (await check()) return true
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(50)
  }
}

test('finding 6: a stale in-flight response of the previous round never closes or completes the retried login', async (t) => {
  // Round 1 expires while its status poll is still in flight (the single
  // in-flight poll hangs). The expired panel offers Try again; the user retries
  // and round 2 begins with a fresh code. The hanging round-1 poll then
  // resolves with 'complete'. If responses are not gated by round, the stale
  // reply closes the new panel and reports a sign-in that never happened.
  const { harness, AccountRow } = await load()
  let polls = 0
  let begins = 0
  let hangRelease
  const hanging = new Promise(resolve => { hangRelease = resolve })
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      begins += 1
      // Round 1 expires almost at once; round 2 lives a full minute.
      const ttl = begins === 1 ? 2_100 : 60_000
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: begins === 1 ? 'OLD-0001' : 'NEW-0002', expiresAt: Date.now() + ttl, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      polls += 1
      if (polls === 1) return hanging.then(() => ({ flow: 'device', state: 'complete', acceptsCode: false }))
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'NEW-0002', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  let changed = 0
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false, onChanged: () => { changed += 1 } }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()

  // Round 1's only poll fires at 2s and hangs; the challenge expires at ~2.1s.
  // Give the 1s clock tick a full extra cycle so the expiry is visible.
  await untilValue(() => polls >= 1, 4000, 'round 1 hanging poll to be in flight')
  await sleep(1500)
  tree = render()
  tree = render()
  const retry = buttonByText(tree, 'Try again')
  assert.ok(retry, 'the expired round offers a retry while its poll is still airborne')
  retry.props.onClick()
  tree = render()
  // The retry first settles the confirmation of the old round's stop, then
  // issues the new begin — a deeper promise chain than a bare begin.
  await flush(10)
  tree = render()
  const panelAfterRetry = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panelAfterRetry, 'the panel stays open for round 2')
  assert.equal(textOf(panelAfterRetry).includes('NEW-0002'), true, 'round 2 runs with its own challenge')

  // The stale round-1 poll resolves as a completed login. It must be ignored:
  // round 2 has not completed, the panel must not close, no refresh may fire.
  hangRelease()
  await flush(8)
  await sleep(150)
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the retried panel is still open — the stale completion of round 1 must not close it')
  assert.equal(changed, 0, 'no sign-in completion was reported for a round the user already left')
  assert.equal(textOf(panel).includes('NEW-0002'), true, 'round 2 still owns the panel')
  harness.unmount()
})

test('finding 6: a rich-view transport failure is visible with a retry, never a silent downgrade to copy commands', async (t) => {
  // The legacy view loads fine; the rich endpoint fails at the transport level.
  // The page must surface that failure with a retry — it must NOT quietly
  // degrade sign-in-capable CLIs into copy-command rows as if the host were old.
  const { harness, LocalAgentsPage } = await loadPage()
  let accountsCalls = 0
  let accountsFail = true
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{ route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: 'C:\\codex.cmd', signIn: 'codex login', signedIn: false, supportsProfiles: true }],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', version: '0.80.0', signIn: 'codex login', signedIn: false, available: true, configDir: 'legacy-dir' }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      accountsCalls += 1
      if (accountsFail) throw new Error('socket hang up')
      return { accounts: [], generatedAt: Date.now() }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(6)
  tree = render()
  const failureText = textOf(tree)
  assert.match(failureText, /Could not load account details|agents\.loadFailed/i, 'the rich-view failure is visible instead of silent')
  const retry = buttonByText(tree, 'Try again')
  assert.ok(retry, 'the failure carries a retry')
  assert.equal(accountsCalls >= 1, true)

  // The legacy rows stay usable in their degraded form: clicking Sign in copies
  // the command instead of opening the guided panel (no guided data exists).
  assert.equal(failureText.includes('Not signed in'), true, 'the degraded legacy rows still render')
  const before = calls.filter(call => call.endpoint === 'local-agent-login-begin').length
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-begin').length, before, 'a degraded row never starts the guided login')
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'a degraded row never opens the guided panel')

  accountsFail = false
  retry.props.onClick()
  await flush(6)
  tree = render()
  assert.equal(textOf(tree).match(/Could not load account details|agents\.loadFailed/i), null, 'a successful retry clears the error')
  harness.unmount()
})

test('finding 6: a host that does not know the rich endpoint falls back quietly, without an error banner', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{ route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: 'C:\\codex.cmd', signIn: 'codex login', signedIn: false, supportsProfiles: true }],
        profiles: [],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') return { error: { code: 'bot/not-found', message: 'Unknown endpoint' } }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(6)
  tree = render()
  assert.equal(textOf(tree).match(/Could not load account details|agents\.loadFailed/i), null, 'an old host degrades silently — that path is supported')
  const signIn = buttonByText(tree, 'Sign in')
  assert.ok(signIn, 'the copy-command sign-in row remains for old hosts')
  signIn.props.onClick()
  tree = render()
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'old-host rows copy the command instead of opening the guided panel')
  harness.unmount()
})

// ---------------------------------------------------------------------------
// Ema's experience review (stage 3, round 2): the login panel's state machine.
// `idle` and unknown states are ended states, never endless Waiting; explicit
// Cancel and Esc only close after the host confirms the stop; a sign-in that
// replaces a live account warns about the sessions it ends.

test('review: a host answer of idle ends the panel — no endless Waiting — with retry offered', async (t) => {
  // The host reports `{ state: 'idle' }` once it holds no run for the route
  // (the terminal snapshot expired, or the process died out of band). The
  // panel must treat it as an ended sign-in, not as a state to wait in.
  const { harness, AccountRow } = await load()
  let polls = 0
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      polls += 1
      return { route: 'local-codex-cli', state: 'idle' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()

  await untilValue(() => polls >= 1, 5000, 'first status poll answering idle')
  await flush(6)
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the panel stays open to report the ended sign-in')
  const text = textOf(panel)
  assert.match(text, /Sign-in is no longer active/i, `idle reads as an ended sign-in, got: ${text.slice(0, 300)}`)
  assert.equal(text.includes('Waiting for sign-in'), false, 'idle never renders an endless Waiting line')
  assert.ok(buttonByText(panel, 'Try again'), 'an ended sign-in offers a retry')
  // Polling stops with the run: nothing in 'idle' is worth checking anymore.
  const seen = polls
  await sleep(2300)
  assert.equal(polls, seen, `no further status polls once the run reads idle (was ${seen}, now ${polls})`)
  harness.unmount()
})

test('review: an unknown host state is honestly unknown, never mistaken for waiting or for signed out', async (t) => {
  // A host newer than this client can name states the page does not know.
  // Inventing a meaning is worse than admitting ignorance — but because such a
  // run may still be alive on the host, closing the panel must still cancel it.
  const { harness, AccountRow } = await load()
  let polls = 0
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      polls += 1
      return { flow: 'device', state: 'provisioning', acceptsCode: false }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()

  await untilValue(() => polls >= 1, 5000, 'first status poll answering an unknown state')
  await flush(6)
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the panel stays open')
  const text = textOf(panel)
  assert.match(text, /Sign-in status is unknown/i, `an unknown state is reported as unknown, got: ${text.slice(0, 300)}`)
  assert.equal(text.includes('Waiting for sign-in'), false, 'an unknown state never renders as endless Waiting')

  // The run behind the unknown state may still be live: closing cancels it.
  const cancel = buttonByText(panel, 'Cancel') ?? buttonByText(panel, 'Close')
  assert.ok(cancel, 'a cancel/close control exists for the unknown state')
  cancel.props.onClick()
  await flush(8)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length, 1,
    'closing a panel whose state is unknown still asks the host to stop the run it may hide')
  harness.unmount()
})

test('review: an explicit cancel that fails keeps the panel open with the error, and retry never begins over the corpse', async (t) => {
  // The cancel transport fails: the host-side login may still be alive. The
  // panel must NOT close, must NOT pretend the cancel succeeded, and a retry
  // must never start a second login while the first one could not be stopped.
  const { harness, AccountRow } = await load()
  let cancelFails = true
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') {
      if (cancelFails) throw new Error('socket hang up')
      return { state: 'cancelled' }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  let panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'panel open')
  const beginsAtOpen = calls.filter(call => call.endpoint === 'local-agent-login-begin').length

  buttonByText(panel, 'Cancel').props.onClick()
  await flush(10)
  tree = render()
  panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'a failed cancel never closes the panel — the login may still be running on the host')
  assert.match(textOf(panel), /Could not cancel sign-in/i, 'the cancel failure is visible, never a silent lie')
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length, 1, 'the cancel attempt did reach the host')

  // While the cancel is unconfirmed, retrying must not begin a parallel login.
  const beginsBeforeRetry = calls.filter(call => call.endpoint === 'local-agent-login-begin').length
  assert.equal(beginsBeforeRetry, beginsAtOpen, 'no extra begin so far')
  const retry = buttonByText(panel, 'Try again')
  assert.ok(retry, 'the failed cancel offers a retry of the cancel')
  retry.props.onClick()
  await flush(10)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-begin').length, beginsAtOpen,
    'retrying after an unconfirmed cancel never begins a second login over the possibly-live first one')

  // Once the cancel actually lands, the panel may close.
  cancelFails = false
  panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  if (panel !== undefined) {
    const cancelAgain = buttonByText(panel, 'Try again') ?? buttonByText(panel, 'Cancel')
    cancelAgain?.props.onClick()
    await flush(10)
    tree = render()
  }
  assert.ok(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length >= 2, 'the cancel is retried until the host confirms it')
  harness.unmount()
})

test('review: Esc behaves like an explicit cancel — failure keeps the panel, the panel itself is focusable', async (t) => {
  const { harness, AccountRow } = await load()
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') throw new Error('socket hang up')
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'panel open')
  assert.equal(panel.props.tabIndex, -1, 'the panel is focusable so Esc reaches it without clicking inside first')
  assert.equal(typeof panel.props.onKeyDown, 'function', 'the panel carries the keyboard handler itself')

  panel.props.onKeyDown({ key: 'Escape', stopPropagation: () => {} })
  await flush(10)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length, 1, 'Esc triggers the host cancel')
  const after = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(after, 'Esc with a failing cancel keeps the panel open — same honesty as the Cancel button')
  assert.match(textOf(after), /Could not cancel sign-in/i, 'the Esc-path cancel failure is visible')
  harness.unmount()
})

test('review: signing in again over a live account warns that existing CLI sessions end and are cleared', async (t) => {
  const { harness, AccountRow } = await load()
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const signedInAccount = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: true, available: true, canLogin: true, canLogout: true,
  }
  const render = acct => harness.render(harness.React.createElement(AccountRow, { account: acct, grouped: true, readOnly: false }))
  let tree = render(signedInAccount)
  assert.ok(buttonByText(tree, 'Sign in again'), 'a signed-in account offers Sign in again')
  buttonByText(tree, 'Sign in again').props.onClick()
  tree = render(signedInAccount)
  await flush()
  tree = render(signedInAccount)
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the panel opens for the re-login')
  assert.match(textOf(panel), /ends and clears the CLI sessions/i,
    'the re-login panel warns that finishing it ends and clears the existing sessions of this account')
  harness.unmount()

  // A fresh sign-in (not yet signed in) carries no such warning — there is nothing to lose.
  const freshAccount = { ...signedInAccount, signedIn: false }
  tree = render(freshAccount)
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render(freshAccount)
  await flush()
  tree = render(freshAccount)
  const freshPanel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(freshPanel, 'the panel opens for the first sign-in')
  assert.equal(textOf(freshPanel).match(/ends and clears the CLI sessions/i), null, 'a first sign-in does not cry wolf')
  harness.unmount()
})

// ---------------------------------------------------------------------------
// Hiro round-3 P2-1 — the Add account entry honors the rich view's
// capabilities.namedAccounts verdict (a Grok too old to isolate its leader
// socket must not offer an entry that only fails after the click). The legacy
// supportsProfiles flag is the fallback for hosts with no rich view at all.

test('r3-5: accountGroups gates canAdd on capabilities.namedAccounts when the rich view knows it', async () => {
  const { accountGroups } = await load()
  const legacy = {
    detected: [
      // supportsProfiles is the CLI-family trait; the rich verdict is what
      // says whether THIS installation may take named accounts right now.
      { route: 'local-grok-cli', name: 'Grok CLI', version: '0.9.0', path: 'C:\\grok.cmd', signIn: 'grok login', signedIn: false, supportsProfiles: true },
      { route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: 'C:\\codex.cmd', signIn: 'codex login', signedIn: false, supportsProfiles: true },
    ],
    profiles: [{ id: 'work', baseRoute: 'local-grok-cli', route: 'local-grok-cli@work', name: 'Work', version: '0.9.0', signIn: 'grok login', signedIn: false, available: true, configDir: 'work-dir' }],
  }
  const rich = {
    accounts: [
      { baseRoute: 'local-grok-cli', loginState: 'signed-out', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: false } },
      { baseRoute: 'local-codex-cli', loginState: 'signed-out', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
    ],
  }
  const groups = accountGroups(legacy, rich)
  const grok = groups.find(group => group.agent.route === 'local-grok-cli')
  const codex = groups.find(group => group.agent.route === 'local-codex-cli')
  assert.equal(grok.canAdd, false, 'a rich verdict of namedAccounts:false closes the Add account entry even though supportsProfiles is true')
  assert.equal(codex.canAdd, true, 'a rich verdict of namedAccounts:true keeps the entry open')
  assert.equal(grok.accounts.length, 2, 'the existing named account stays listed — it must remain visible, editable and removable')

  // Without a rich view (old host) the legacy flag carries the decision.
  const degraded = accountGroups(legacy, null)
  assert.equal(degraded.find(group => group.agent.route === 'local-grok-cli').canAdd, true, 'an old host falls back to supportsProfiles')

  // A rich view that names no verdict for the CLI also falls back.
  const partial = accountGroups(legacy, { accounts: [{ baseRoute: 'local-grok-cli', loginState: 'unknown', capabilities: { loginFlows: [] } }] })
  assert.equal(partial.find(group => group.agent.route === 'local-grok-cli').canAdd, true, 'a missing verdict is not a refusal — only an explicit false is')
})

test('r3-5: the Local agents page renders no Add account control for a CLI whose rich verdict is namedAccounts:false', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{ route: 'local-grok-cli', name: 'Grok CLI', version: '0.9.0', path: 'C:\\grok.cmd', signIn: 'grok login', signedIn: false, supportsProfiles: true }],
        profiles: [{ id: 'work', baseRoute: 'local-grok-cli', route: 'local-grok-cli@work', name: 'Work', version: '0.9.0', signIn: 'grok login', signedIn: false, available: true, configDir: 'work-dir' }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return { accounts: [{ baseRoute: 'local-grok-cli', loginState: 'signed-out', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: false } }], generatedAt: Date.now() }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()
  assert.equal(buttonByText(tree, 'Add account'), undefined, 'no Add account control renders while the installation cannot isolate named accounts')
  assert.equal(find(tree, node => node.props?.['aria-label'] === 'Add account'), undefined, 'no icon-only Add account either')
  assert.ok(buttonByText(tree, 'Edit'), 'the pre-existing named account keeps its Edit control')
  const remove = find(tree, node => node.props?.['aria-label'] === 'Remove')
  assert.ok(remove !== undefined, 'the pre-existing named account keeps its Remove control')
  harness.unmount()
})

// ---------------------------------------------------------------------------
// Hiro round-3 P2-2 — an unconfirmed cancel must not be bypassable. While the
// host has not confirmed the stop, the panel offers only the retry of the
// stop: no Close control, and Esc/Cancel share the same confirmation.

test('r3-5: a failed cancel offers no Close bypass — only retrying the stop until the host confirms', async (t) => {
  const { harness, AccountRow } = await load()
  let cancelFails = true
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') {
      if (cancelFails) throw new Error('socket hang up')
      return { state: 'cancelled' }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli', isGlobal: true, title: 'Global', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  let panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'panel open')

  buttonByText(panel, 'Cancel').props.onClick()
  await flush(10)
  tree = render()
  panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel, 'the failed cancel keeps the panel')
  assert.match(textOf(panel), /Could not cancel sign-in/i, 'the failure is visible')
  const closeBypass = findAll(panel, node => node.type === 'button' && textOf(node).trim() === 'Close')
  assert.equal(closeBypass.length, 0,
    `while the stop is unconfirmed no Close button may exist at all — it is the bypass that strands a live login without a way back (found ${closeBypass.length})`)
  assert.ok(buttonByText(panel, 'Try again'), 'the retry of the stop is the one way forward')

  // Esc shares the same semantics: it retries the stop, never closes around it.
  const cancelsBeforeEsc = calls.filter(call => call.endpoint === 'local-agent-login-cancel').length
  panel.props.onKeyDown({ key: 'Escape', stopPropagation: () => {} })
  await flush(10)
  tree = render()
  assert.ok(find(tree, node => node.props?.className?.includes?.('bt-la-login')), 'Esc while the stop is unconfirmed keeps the panel too')
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node).trim() === 'Close').length, 0, 'still no Close bypass after Esc')

  // The stop eventually lands: the panel may close, and not before.
  cancelFails = false
  panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  buttonByText(panel, 'Try again').props.onClick()
  await flush(12)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-cancel').length > cancelsBeforeEsc, true, 'the stop was retried until the host confirmed')
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'once the host confirms the stop the panel closes')
  harness.unmount()
})

test('dangerous challenge url is not rendered as a link and readOnly disables the sign-in control', async (t) => {
  const { harness, AccountRow } = await load()
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') return { flow: 'browser', url: 'javascript:alert(1)', acceptsCode: false, state: 'waiting' }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = ro => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: ro }))
  let tree = render(false)
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render(false)
  await flush()
  tree = render(false)
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel)
  assert.equal(find(panel, node => node.type === 'a'), undefined, 'javascript: never becomes an anchor')
  assert.match(textOf(panel), /sign-in link was not recognized/i)
  harness.unmount()

  tree = render(true)
  const button = buttonByText(tree, 'Sign in')
  assert.equal(button.props.disabled, true, 'readOnly disables guided sign-in')
  button.props.onClick?.()
  tree = render(true)
  assert.equal(find(tree, node => node.props?.className?.includes?.('bt-la-login')), undefined, 'readOnly never opens the panel')
  harness.unmount()
})

test('browser flow with acceptsCode shows the paste-back hint, not the generic browser copy', async (t) => {
  const { harness, AccountRow } = await load()
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'browser', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Claude Code', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  const panel = find(tree, node => node.props?.className?.includes?.('bt-la-login'))
  assert.ok(panel)
  assert.match(textOf(panel), /paste the code here/)
  assert.ok(find(panel, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code'))
  harness.unmount()
})

test('opening LoginPanel disables Sign out, Edit and Remove on the same row', async (t) => {
  const { harness, AccountRow } = await load()
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-codex-cli@work', isGlobal: false, title: 'Work', name: 'Codex CLI', version: '0.80.0',
    signIn: 'codex login', signedIn: true, available: true, canLogin: true, canLogout: true,
    profile: { id: 'work', name: 'Work', route: 'local-codex-cli@work', baseRoute: 'local-codex-cli' },
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, {
    account,
    readOnly: false,
    onEdit: () => {},
    onRemove: () => {},
    onLogout: () => {},
  }))
  let tree = render()
  const before = {
    signOut: buttonByText(tree, 'Sign out'),
    edit: buttonByText(tree, 'Edit'),
    remove: find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Remove'),
  }
  assert.equal(before.signOut.props.disabled, false)
  assert.equal(before.edit.props.disabled, false)
  assert.equal(before.remove.props.disabled, false)
  buttonByText(tree, 'Sign in again').props.onClick()
  tree = render()
  await flush()
  tree = render()
  assert.ok(find(tree, node => node.props?.className?.includes?.('bt-la-login')), 'login panel is open')
  assert.equal(buttonByText(tree, 'Sign out').props.disabled, true, 'Sign out is locked while the panel is open')
  assert.equal(buttonByText(tree, 'Edit').props.disabled, true, 'Edit is locked while the panel is open')
  assert.equal(find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Remove').props.disabled, true, 'Remove is locked while the panel is open')
  harness.unmount()
})

test('Local agents page groups multi-account CLIs with per-CLI Add account, Default/named rows, hover detail cards, and untouched Custom agents', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{ route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: 'C:\\codex.cmd', signIn: 'codex login', signedIn: true, supportsProfiles: true }],
        profiles: [{ id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work laptop', version: '0.80.0', signIn: 'codex login', signedIn: false, available: true, configDir: 'work-dir' }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, label: 'Global', accountLabel: 'user@codex.invalid', loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work laptop', accountLabel: 'work@codex.invalid', loginState: 'signed-out', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()
  const pageText = textOf(tree)
  assert.match(pageText, /Detected agents/)
  assert.match(pageText, /Custom agents/)
  assert.match(pageText, /Codex CLI/)
  assert.match(pageText, /Default/)
  assert.match(pageText, /Work laptop/)
  const groupCard = find(tree, node => String(node.props?.className ?? '').includes('bt-la-group'))
  assert.ok(groupCard, 'multi-account CLI renders inside a grouped card')
  const addAccountBtns = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Add account')
  assert.equal(addAccountBtns.length, 2, 'header Add account and per-CLI group Add account both render')
  const names = findAll(tree, node => node.props?.className === 'bt-la-name').map(textOf)
  assert.deepEqual(names, ['Default', 'Work laptop'])
  assert.equal(pageText.includes('C:\\codex.cmd'), false, 'binary path is hidden by default for a clean layout')
  assert.equal(pageText.includes('work-dir'), false, 'config folder is hidden by default for a clean layout')

  // Hovering an account row opens ONE unified detail popover showing its path, and leaving closes immediately for path-only cards.
  const hoverRows = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-item'))
  assert.equal(hoverRows.length, 2)
  hoverRows[1].props.onMouseEnter({ target: { closest: () => null } })
  await new Promise(resolve => setTimeout(resolve, 500))
  tree = render()
  const pops = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-q-pop'))
  assert.equal(pops.length, 1, 'exactly one unified hover card opens')
  assert.match(textOf(pops[0]), /work-dir/)
  const openRows = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-item'))
  openRows[1].props.onMouseLeave()
  tree = render()
  assert.equal(findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-q-pop')).length, 0, 'leaving immediately hides a path-only hover card')

  // Custom agents "+ Add agent" stays dedicated to custom ACP agents.
  buttonByText(tree, 'Add agent').props.onClick()
  tree = render()
  assert.match(textOf(tree), /Command/, 'Add agent directly opens the Custom agents command form')
  harness.unmount()
})

test('LocalAgentsPage supports Save & sign in, env vars, enable/disable switch, cooldown reset, and single-account refresh', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const profiles = []
  let globalEnabled = true
  let cooldown = { coolingDown: true, remainingLabel: '12m', remainingMs: 720_000 }
  const calls = installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli',
          name: 'Codex CLI',
          alias: 'Primary',
          displayName: 'Codex CLI (Primary)',
          version: '0.80.0',
          path: '/usr/local/bin/codex',
          signIn: 'codex login',
          signedIn: true,
          enabled: globalEnabled,
          autoFailover: true,
          supportsProfiles: true,
          cooldown,
        }],
        profiles: [...profiles],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          {
            route: 'local-codex-cli',
            baseRoute: 'local-codex-cli',
            isGlobal: true,
            alias: 'Primary',
            enabled: globalEnabled,
            autoFailover: true,
            accountLabel: 'main@example.invalid',
            plan: 'Pro',
            loginState: 'signed-in',
            cooldown,
            capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          },
          ...profiles.map(p => ({
            route: p.route,
            baseRoute: p.baseRoute,
            profileId: p.id,
            isGlobal: false,
            label: p.name,
            enabled: p.enabled !== false,
            autoFailover: p.autoFailover !== false,
            env: p.env ?? {},
            loginState: 'signed-out',
            capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-add') {
      const created = {
        id: 'work',
        baseRoute: payload.baseRoute,
        route: `${payload.baseRoute}@work`,
        name: payload.name,
        displayName: `Codex CLI (${payload.name})`,
        env: payload.env ?? {},
        enabled: true,
        autoFailover: payload.autoFailover !== false,
        available: true,
        signedIn: false,
        configDir: '/tmp/codex-work',
      }
      profiles.push(created)
      return created
    }
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    if (endpoint === 'local-agent-cooldown-clear') {
      cooldown = null
      return { route: payload.route, ok: true, cooldown: null }
    }
    if (endpoint === 'local-agent-account-refresh') {
      return { route: payload.route, loginState: 'signed-in' }
    }
    if (endpoint === 'local-agent-global-update') {
      if (typeof payload.enabled === 'boolean') globalEnabled = payload.enabled
      return { route: payload.route, enabled: globalEnabled }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Cooldown badge and Reset button appear for cooling accounts.
  assert.match(textOf(tree), /Primary/)
  assert.match(textOf(tree), /Cooldown 12m/)
  buttonByText(tree, 'Reset').props.onClick({ stopPropagation: () => {} })
  await flush(12)
  tree = render()
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-cooldown-clear').length, 1)
  assert.equal(textOf(tree).includes('Cooldown 12m'), false)

  // Single-account refresh calls local-agent-account-refresh without full scan.
  const refreshAccountBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Refresh account')
  assert.ok(refreshAccountBtn)
  refreshAccountBtn.props.onClick({ stopPropagation: () => {} })
  await flush(8)
  tree = render()
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-account-refresh').length, 1)

  // Toggle global enabled switch calls local-agent-global-update.
  const toggleSwitch = find(tree, node => node.type === 'button' && node.props?.role === 'switch')
  assert.ok(toggleSwitch)
  toggleSwitch.props.onClick()
  await flush(8)
  tree = render()
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-global-update' && c.payload.enabled === false).length, 1)
  assert.match(textOf(tree), /Disabled/)

  // Per-CLI group Add account opens form with env vars + Save & sign in, and auto-opens LoginPanel.
  const groupCard = find(tree, node => String(node.props?.className ?? '').includes('bt-la-group'))
  buttonByText(groupCard, 'Add account').props.onClick()
  tree = render()
  const form = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  assert.ok(form, 'per-CLI form opens inline inside the group')
  const nameInput = find(form, node => node.type === 'input' && node.props?.placeholder === 'Work')
  nameInput.props.onChange({ target: { value: 'Team B' } })
  buttonByText(form, 'Add variable').props.onClick()
  tree = render()
  const updatedForm = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  find(updatedForm, node => node.type === 'input' && node.props?.['aria-label'] === 'Variable name').props.onChange({ target: { value: 'HTTP_PROXY' } })
  find(updatedForm, node => node.type === 'input' && node.props?.['aria-label'] === 'Variable value').props.onChange({ target: { value: 'http://127.0.0.1:8080' } })
  tree = render()
  const readyForm = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  buttonByText(readyForm, 'Save & sign in').props.onClick()
  await flush(12)
  tree = render()
  await flush(8)
  tree = render()
  await flush(8)
  tree = render()

  const addCall = calls.find(c => c.endpoint === 'local-agent-profile-add')
  assert.ok(addCall)
  assert.equal(addCall.payload.baseRoute, 'local-codex-cli')
  assert.equal(addCall.payload.name, 'Team B')
  assert.deepEqual(addCall.payload.env, { HTTP_PROXY: 'http://127.0.0.1:8080' })
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-login-begin' && c.payload.route === 'local-codex-cli@work').length, 1, 'Save & sign in immediately starts guided login for the new account')
  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'login panel opens automatically under the new account')
  harness.unmount()
})

test('search filter hides reorder actions, and Save & sign in clears filter so LoginPanel mounts for the new account', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const profiles = [
    { id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/work' },
    { id: 'staging', baseRoute: 'local-codex-cli', route: 'local-codex-cli@staging', name: 'Staging', displayName: 'Codex CLI (Staging)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/staging' },
    { id: 'ops', baseRoute: 'local-codex-cli', route: 'local-codex-cli@ops', name: 'Ops', displayName: 'Codex CLI (Ops)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/ops' },
    { id: 'qa', baseRoute: 'local-codex-cli', route: 'local-codex-cli@qa', name: 'QA', displayName: 'Codex CLI (QA)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/qa' },
  ]
  const calls = installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [...profiles],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({
            route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true,
            loginState: p.signedIn ? 'signed-in' : 'signed-out', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-add') {
      const created = {
        id: 'personal', baseRoute: payload.baseRoute, route: `${payload.baseRoute}@personal`,
        name: payload.name, displayName: `Codex CLI (${payload.name})`, available: true, signedIn: false,
        enabled: true, autoFailover: true, configDir: '/tmp/personal',
      }
      profiles.push(created)
      return created
    }
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'PERS-9999', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Search box appears because >= 5 accounts exist. Filter to "Work" only.
  const search = find(tree, node => node.type === 'input' && node.props?.type === 'search')
  assert.ok(search, 'search input renders with 5 accounts')
  search.props.onChange({ target: { value: 'Work' } })
  tree = render()
  assert.equal(textOf(tree).includes('Staging'), false, 'non-matching accounts are filtered out')

  // Add a non-matching "Personal" account with Save & sign in while filter is active.
  const groupCard = find(tree, node => String(node.props?.className ?? '').includes('bt-la-group'))
  buttonByText(groupCard, 'Add account').props.onClick()
  tree = render()
  const form = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  find(form, node => node.type === 'input' && node.props?.placeholder === 'Work').props.onChange({ target: { value: 'Personal' } })
  tree = render()
  buttonByText(find(tree, node => String(node.props?.className ?? '').includes('bt-la-form')), 'Save & sign in').props.onClick()
  await flush(16)
  tree = render()
  await flush(8)
  tree = render()
  await flush(8)
  tree = render()

  // Search query cleared, Personal row mounted, and guided login immediately started.
  assert.equal(textOf(tree).includes('Personal'), true, 'filter cleared so newly created account is visible')
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-login-begin' && c.payload.route === 'local-codex-cli@personal').length, 1)
  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'login panel mounts immediately even when filter had been active')
  harness.unmount()
})

test('mergeLocalAgents omits disabled routes from rosterModels fallback unless currently bound', async () => {
  const code = await loadClientBundle(`
    export { mergeLocalAgents } from './src/client/agent-cards.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => (id === 'react-dom' ? { createPortal: el => el } : harness.React)
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  const { mergeLocalAgents } = mod.exports

  const rosterModels = [
    { ref: 'local-codex-cli/default', providerName: 'Codex CLI' },
    { ref: 'local-codex-cli@work/default', providerName: 'Codex CLI (Work)' },
  ]
  const disabled = new Set(['local-codex-cli@work'])

  const forOtherBot = mergeLocalAgents([{ route: 'local-codex-cli', name: 'Codex CLI' }], rosterModels, 'local-codex-cli', disabled)
  assert.deepEqual(forOtherBot.map(a => a.route), ['local-codex-cli'], 'disabled route is never leaked back to other Bots')

  const forBoundBot = mergeLocalAgents([{ route: 'local-codex-cli', name: 'Codex CLI' }], rosterModels, 'local-codex-cli@work', disabled)
  assert.deepEqual(forBoundBot.map(a => a.route), ['local-codex-cli', 'local-codex-cli@work'], 'currently bound Bot still sees its own disabled route')
})

test('filtering by a non-matching query keeps an account row with an open LoginPanel mounted and never cancels sign-in', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const profiles = [
    { id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: false, enabled: true, autoFailover: true, configDir: '/tmp/work' },
    { id: 'staging', baseRoute: 'local-codex-cli', route: 'local-codex-cli@staging', name: 'Staging', displayName: 'Codex CLI (Staging)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/staging' },
    { id: 'ops', baseRoute: 'local-codex-cli', route: 'local-codex-cli@ops', name: 'Ops', displayName: 'Codex CLI (Ops)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/ops' },
    { id: 'qa', baseRoute: 'local-codex-cli', route: 'local-codex-cli@qa', name: 'QA', displayName: 'Codex CLI (QA)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/qa' },
  ]
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles,
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({
            route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true,
            loginState: p.signedIn ? 'signed-in' : 'signed-out', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'KEEP-1111', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Open LoginPanel on the unsigned Work row.
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush(8)
  tree = render()
  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'login panel is open')

  // Now filter by a query that does NOT match "Work" ("Staging").
  const search = find(tree, node => node.type === 'input' && node.props?.type === 'search')
  search.props.onChange({ target: { value: 'Staging' } })
  tree = render()
  await flush(6)
  tree = render()

  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'active login panel stays mounted despite non-matching search query')
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-login-cancel').length, 0, 'filtering must never silently cancel an active login')
  harness.unmount()
})

test('filtering out a preceding single-account CLI keeps sibling card key stable so active LoginPanel never unmounts', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [
          // Two adjacent single-account CLIs share one outer card; Codex adds profiles so SearchInput shows.
          { route: 'local-grok-cli', name: 'Grok CLI', version: '0.9.0', path: '/bin/grok', signIn: 'grok login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true },
          { route: 'local-cursor-cli', name: 'Cursor CLI', version: '1.0.0', path: '/bin/cursor', signIn: 'cursor login', signedIn: false, enabled: true, autoFailover: true, supportsProfiles: false },
          { route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/bin/codex', signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true },
        ],
        profiles: [
          { id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/work' },
          { id: 'team', baseRoute: 'local-codex-cli', route: 'local-codex-cli@team', name: 'Team', displayName: 'Codex CLI (Team)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/team' },
        ],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-grok-cli', baseRoute: 'local-grok-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: [], logout: false, namedAccounts: false } },
          { route: 'local-cursor-cli', baseRoute: 'local-cursor-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-out', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: false } },
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@team', baseRoute: 'local-codex-cli', profileId: 'team', isGlobal: false, label: 'Team', enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://cursor.com/device', userCode: 'CURS-7777', expiresAt: Date.now() + 60_000, acceptsCode: false, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Open guided LoginPanel on Cursor CLI (second item inside simple:local-grok-cli card).
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush(8)
  tree = render()
  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'Cursor login panel open')

  // Filter by "Codex" so Grok disappears from the shared simple card.
  const search = find(tree, node => node.type === 'input' && node.props?.type === 'search')
  search.props.onChange({ target: { value: 'Codex' } })
  tree = render()
  await flush(6)
  tree = render()

  assert.equal(textOf(tree).includes('Grok CLI'), false, 'Grok is filtered out')
  assert.ok(find(tree, node => String(node.props?.className ?? '').includes('bt-la-login')), 'Cursor login panel stays mounted without remounting its card')
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-login-cancel').length, 0, 'filtering out preceding CLI never cancels Cursor login')
  harness.unmount()
})

test('filtering by a non-matching query keeps an account row with an unsaved edit draft mounted', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const profiles = [
    { id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/work' },
    { id: 'staging', baseRoute: 'local-codex-cli', route: 'local-codex-cli@staging', name: 'Staging', displayName: 'Codex CLI (Staging)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/staging' },
    { id: 'ops', baseRoute: 'local-codex-cli', route: 'local-codex-cli@ops', name: 'Ops', displayName: 'Codex CLI (Ops)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/ops' },
    { id: 'qa', baseRoute: 'local-codex-cli', route: 'local-codex-cli@qa', name: 'QA', displayName: 'Codex CLI (QA)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/qa' },
  ]
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles,
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({
            route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true,
            loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Open Edit on Work and type an unsaved draft name.
  buttonByText(tree, 'Edit').props.onClick()
  tree = render()
  const form = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  const nameInput = find(form, node => node.type === 'input' && node.props?.placeholder === 'Work')
  nameInput.props.onChange({ target: { value: 'Work Draft Name' } })
  tree = render()

  // Filter by a totally non-matching query: draft stays mounted AND empty state must NOT show alongside it.
  const search = find(tree, node => node.type === 'input' && node.props?.type === 'search')
  search.props.onChange({ target: { value: 'zzz-no-match' } })
  tree = render()
  const pinnedInput = find(tree, node => node.type === 'input' && node.props?.placeholder === 'Work')
  assert.ok(pinnedInput, 'row being edited stays mounted while filtering')
  assert.equal(pinnedInput.props.value, 'Work Draft Name', 'unsaved edit draft is preserved while filtering')
  assert.equal(textOf(tree).includes('No matching accounts.'), false, 'empty-state notice must not render while pinned edit form is visible')
  harness.unmount()
})

test('delayed save of form A never closes a subsequently opened form B or discards B draft (R11 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  let resolveUpdateA
  const profiles = [
    { id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/work' },
    { id: 'ops', baseRoute: 'local-codex-cli', route: 'local-codex-cli@ops', name: 'Ops', displayName: 'Codex CLI (Ops)', available: true, signedIn: true, enabled: true, autoFailover: true, configDir: '/tmp/ops' },
  ]
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles,
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({
            route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true,
            loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-update') {
      return await new Promise(resolve => { resolveUpdateA = () => resolve(profiles[0]) })
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Open Edit on Work (first named Edit button -> index 0), click Save (in-flight).
  const editBtns1 = findAll(tree, node => node.type === 'button' && textOf(node) === 'Edit')
  assert.equal(editBtns1.length, 2)
  editBtns1[0].props.onClick()
  tree = render()
  buttonByText(tree, 'Save').props.onClick()
  await flush(2)
  tree = render()

  // While Work save is pending, open Edit on Ops (only remaining Edit button) and type a draft.
  const editBtns2 = findAll(tree, node => node.type === 'button' && textOf(node) === 'Edit')
  assert.equal(editBtns2.length, 1)
  editBtns2[0].props.onClick()
  tree = render()
  const opsForm = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  const opsNameInput = find(opsForm, node => node.type === 'input' && node.props?.placeholder === 'Work')
  opsNameInput.props.onChange({ target: { value: 'Ops Unsaved Draft' } })
  tree = render()

  // Resolve Work's delayed save response: Ops form and draft must remain mounted!
  resolveUpdateA()
  await flush(10)
  tree = render()
  const survivingInput = find(tree, node => node.type === 'input' && node.props?.placeholder === 'Work')
  assert.ok(survivingInput, 'delayed save of A must not close form B')
  assert.equal(survivingInput.props.value, 'Ops Unsaved Draft', 'form B unsaved draft must remain intact')
  harness.unmount()
})

test('quota-probe cooldown hides Reset action while runtime cooldown shows Reset (R12 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const futureMs = Date.now() + 12 * 60_000
  const profiles = [
    {
      id: 'probed', baseRoute: 'local-codex-cli', route: 'local-codex-cli@probed', name: 'ProbedZero',
      displayName: 'Codex CLI (ProbedZero)', available: true, signedIn: true, enabled: true, autoFailover: true,
      configDir: '/tmp/probed',
      cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 12 * 60_000, source: 'quota-probe' },
    },
    {
      id: 'runtime', baseRoute: 'local-codex-cli', route: 'local-codex-cli@runtime', name: 'RuntimeLimit',
      displayName: 'Codex CLI (RuntimeLimit)', available: true, signedIn: true, enabled: true, autoFailover: true,
      configDir: '/tmp/runtime',
      cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 12 * 60_000, source: 'runtime' },
    },
  ]
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles,
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({
            route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true,
            loginState: 'signed-in', cooldown: p.cooldown, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          })),
        ],
        generatedAt: Date.now(),
      }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  const chips = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd'))
  assert.equal(chips.length, 2, 'both cooling accounts display cooldown chip')
  const resetBtns = findAll(tree, node => node.type === 'button' && textOf(node) === 'Reset')
  assert.equal(resetBtns.length, 1, 'only runtime cooldown renders Reset button; quota-probe cooldown hides it')
  harness.unmount()
})

test('quota refresh clears stale runtime cooldown chip and Reset action on the account row (R13 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const now = Date.now()
  const exhaustedAt = now - 60_000
  const futureMs = now + 10 * 60_000
  let resolveQuota
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true,
          supportsProfiles: true, supportsQuota: true,
          cooldown: { coolingDown: true, exhaustedAt, cooldownUntil: futureMs, remainingMs: 10 * 60_000, source: 'runtime' },
        }],
        profiles: [],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [{
          route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true,
          loginState: 'signed-in',
          cooldown: { coolingDown: true, exhaustedAt, cooldownUntil: futureMs, remainingMs: 10 * 60_000, source: 'runtime' },
          capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
        }],
        generatedAt: now,
      }
    }
    if (endpoint === 'local-agent-quota') {
      return await new Promise(resolve => { resolveQuota = resolve })
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Before quota refresh resolves, initial runtime cooldown chip + Reset button are visible.
  assert.equal(findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd')).length, 1)
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === 'Reset').length, 1)

  // Quota refresh resolves with fresher healthy quota -> clears stale runtime cooldown immediately!
  resolveQuota({
    status: 'ok',
    fetchedAt: now + 1000,
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0.85 }] }],
  })
  await flush(10)
  tree = render()

  assert.equal(findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd')).length, 0, 'cooldown chip clears immediately when refreshed quota proves healthy')
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === 'Reset').length, 0, 'Reset button disappears alongside cleared cooldown')
  harness.unmount()
})

test('quota-probe exhaustion does not overwrite an active runtime cooldown or hide Reset (R14 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const now = Date.now()
  const runtimeUntil = now + 2 * 60 * 60_000
  const probeReset = now + 10 * 60_000
  let resolveQuota
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true,
          supportsProfiles: true, supportsQuota: true,
          cooldown: { coolingDown: true, exhaustedAt: now - 5_000, cooldownUntil: runtimeUntil, remainingMs: 2 * 60 * 60_000, remainingLabel: '2h', source: 'runtime' },
        }],
        profiles: [],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [{
          route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true,
          loginState: 'signed-in',
          cooldown: { coolingDown: true, exhaustedAt: now - 5_000, cooldownUntil: runtimeUntil, remainingMs: 2 * 60 * 60_000, remainingLabel: '2h', source: 'runtime' },
          capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
        }],
        generatedAt: now,
      }
    }
    if (endpoint === 'local-agent-quota') {
      return await new Promise(resolve => { resolveQuota = resolve })
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  resolveQuota({
    status: 'ok',
    fetchedAt: now + 1000,
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0, resetAt: probeReset }] }],
  })
  await flush(10)
  tree = render()

  const chips = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd'))
  assert.equal(chips.length, 1, 'runtime cooldown chip remains visible')
  assert.match(textOf(chips[0]), /2h/, 'keeps unexpired 2h runtime cooldown duration instead of overwriting with 10m probe cooldown')
  const resetBtns = findAll(tree, node => node.type === 'button' && textOf(node) === 'Reset')
  assert.equal(resetBtns.length, 1, 'Reset button stays available while runtime cooldown is active')
  harness.unmount()
})

test('expired cooldown and non-exhausted mixed-window quota probe clear stale quota-probe badge (R15 P2-1)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const now = Date.now()
  const futureMs = now + 10 * 60_000
  const expiredMs = now - 5_000
  let resolveQuota
  installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true,
          supportsProfiles: true, supportsQuota: true,
          cooldown: { coolingDown: true, cooldownUntil: expiredMs, remainingMs: 0, remainingLabel: 'now', source: 'quota-probe' },
        }],
        profiles: [{
          id: 'mixed', baseRoute: 'local-codex-cli', route: 'local-codex-cli@mixed', name: 'Mixed',
          displayName: 'Codex CLI (Mixed)', available: true, signedIn: true, enabled: true, autoFailover: true,
          supportsQuota: true, configDir: '/tmp/mixed',
          cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 10 * 60_000, remainingLabel: '10m', source: 'quota-probe' },
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          {
            route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true,
            loginState: 'signed-in',
            cooldown: { coolingDown: true, cooldownUntil: expiredMs, remainingMs: 0, remainingLabel: 'now', source: 'quota-probe' },
            capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          },
          {
            route: 'local-codex-cli@mixed', baseRoute: 'local-codex-cli', profileId: 'mixed', isGlobal: false, label: 'Mixed',
            enabled: true, autoFailover: true, loginState: 'signed-in',
            cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 10 * 60_000, remainingLabel: '10m', source: 'quota-probe' },
            capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
          },
        ],
        generatedAt: now,
      }
    }
    if (endpoint === 'local-agent-quota') {
      if (payload?.route === 'local-codex-cli@mixed') {
        return await new Promise(resolve => { resolveQuota = resolve })
      }
      return { status: 'unsupported', unsupportedReason: 'unavailable' }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Expired cooldown on Default is already dropped; only Mixed shows its probe cooldown chip.
  assert.equal(findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd')).length, 1)

  // Fresh probe on Mixed has one depleted window (0) and one healthy window (0.5) -> no longer passively exhausted!
  resolveQuota({
    status: 'ok',
    fetchedAt: now + 1000,
    groups: [{
      label: null,
      windows: [
        { window: '5h', remainingFraction: 0, resetAt: futureMs },
        { window: 'weekly', remainingFraction: 0.5, resetAt: futureMs },
      ],
    }],
  })
  await flush(10)
  tree = render()

  assert.equal(findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd')).length, 0, 'mixed-window probe clears stale quota-probe badge')
  harness.unmount()
})

test('live quota-probe exhaustion formats remaining countdown label on the cooldown chip (R16 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const now = Date.now()
  const futureMs = now + 15 * 60_000
  let resolveQuota
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true,
          supportsProfiles: true, supportsQuota: true,
        }],
        profiles: [],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [{
          route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true,
          loginState: 'signed-in',
          capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
        }],
        generatedAt: now,
      }
    }
    if (endpoint === 'local-agent-quota') {
      return await new Promise(resolve => { resolveQuota = resolve })
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  resolveQuota({
    status: 'ok',
    fetchedAt: now + 1000,
    groups: [{ label: null, windows: [{ window: '5h', remainingFraction: 0, resetAt: futureMs }] }],
  })
  await flush(10)
  tree = render()

  const chips = findAll(tree, node => String(node.props?.className ?? '').includes('bt-la-chip-cd'))
  assert.equal(chips.length, 1, 'quota-probe exhaustion shows cooldown chip')
  assert.match(textOf(chips[0]), /Cooldown 15m/, 'cooldown chip includes formatted countdown from cooldownUntil')
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === 'Reset').length, 0, 'quota-probe cooldown hides Reset')
  harness.unmount()
})

test('cooldown badge schedules live countdown tick at next visible minute boundary instead of waiting for full expiry (R17 P2-3)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const now = Date.now()
  const futureMs = now + 15 * 60_000
  const scheduledDelays = []
  const origSetTimeout = globalThis.setTimeout
  t.after(() => { globalThis.setTimeout = origSetTimeout })
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (typeof delay === 'number' && delay >= 1_000) scheduledDelays.push(delay)
    return origSetTimeout(fn, delay, ...args)
  }

  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true,
          supportsProfiles: true, supportsQuota: false,
          cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 15 * 60_000, remainingLabel: '15m', source: 'runtime' },
        }],
        profiles: [],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [{
          route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true,
          loginState: 'signed-in',
          cooldown: { coolingDown: true, cooldownUntil: futureMs, remainingMs: 15 * 60_000, remainingLabel: '15m', source: 'runtime' },
          capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true },
        }],
        generatedAt: now,
      }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  render()
  await flush(8)
  render()

  assert.ok(
    scheduledDelays.some(d => d <= 65_000),
    `expected countdown tick within ~1m for 15m cooldown, got delays: ${JSON.stringify(scheduledDelays)}`,
  )
  harness.unmount()
})

test('LocalAgentMenuList and CliList live-tick cooldown countdown and clear badge on expiry (R18 P2-1)', async (t) => {
  const { harness, LocalAgentMenuList } = await loadPage()
  const now = Date.now()
  const expireAt = now + 120
  const agent = {
    route: 'local-codex-cli',
    name: 'Codex CLI',
    signedIn: true,
    accountLabel: 'alice@example.com',
    cooldown: { coolingDown: true, cooldownUntil: expireAt, remainingMs: 120, remainingLabel: '1s', source: 'runtime' },
  }
  const renderMenu = () => harness.render(harness.React.createElement(LocalAgentMenuList, {
    agents: [agent],
    known: true,
    scanning: false,
    rosterModels: [{ ref: 'local-codex-cli/default', id: 'default', name: 'CLI default', provider: 'local-codex-cli', providerName: 'Codex CLI' }],
    current: 'local-codex-cli/default',
    currentEngine: 'local-codex-cli',
    onPick: () => {},
  }))
  let menuTree = renderMenu()
  assert.match(textOf(menuTree), /Cooldown 1s/, 'model menu initially displays active cooldown')
  await new Promise(r => setTimeout(r, 220))
  menuTree = renderMenu()
  assert.equal(textOf(menuTree).includes('Cooldown'), false, 'model menu drops cooldown badge after expiry')
  assert.match(textOf(menuTree), /alice@example\.com/, 'model menu falls back to account label after cooldown expires')
  harness.unmount()

  const { harness: cardHarness, CliList: CardCliList } = await loadPage()
  const expireAt2 = Date.now() + 120
  const cardAgent = {
    ...agent,
    cooldown: { coolingDown: true, cooldownUntil: expireAt2, remainingMs: 120, remainingLabel: '1s', source: 'runtime' },
  }
  const renderCards = () => cardHarness.render(cardHarness.React.createElement(CardCliList, {
    agents: [cardAgent],
    known: true,
    scanning: false,
    selected: 'local-codex-cli',
    onPick: () => {},
    actions: {},
  }))
  let cardTree = renderCards()
  assert.match(textOf(cardTree), /Cooldown 1s/, 'create-bot card initially displays active cooldown')
  await new Promise(r => setTimeout(r, 220))
  cardTree = renderCards()
  assert.equal(textOf(cardTree).includes('Cooldown'), false, 'create-bot card drops cooldown badge after expiry')
  assert.match(textOf(cardTree), /Signed in/, 'create-bot card reverts to Signed in after cooldown expires')
  cardHarness.unmount()
  void t
})

test('editing account name only submits modified fields without overwriting untouched autoFailover (R20 P2-2)', async (t) => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} }
  globalThis.document = { body: {}, addEventListener: () => {}, removeEventListener: () => {} }
  t.after(() => { globalThis.window = prevWindow; globalThis.document = prevDoc })
  const { harness, LocalAgentsPage } = await loadPage()
  const calls = installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true,
          configDir: '/tmp/work',
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-update') return { route: payload.route, name: payload.name ?? 'Work' }
    if (endpoint === 'local-agent-global-update') return { route: payload.route, alias: payload.name ?? null }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Open Edit on the named profile via its inline Edit button.
  buttonByText(tree, 'Edit').props.onClick({ stopPropagation: () => {} })
  tree = render()
  const form = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  const nameInput = find(form, node => node.type === 'input' && node.props?.placeholder === 'Work')
  nameInput.props.onChange({ target: { value: 'Work Renamed' } })
  tree = render()
  buttonByText(find(tree, node => String(node.props?.className ?? '').includes('bt-la-form')), 'Save').props.onClick()
  await flush(16)

  const profileCall = calls.find(c => c.endpoint === 'local-agent-profile-update')
  assert.ok(profileCall)
  assert.deepEqual(profileCall.payload, { route: 'local-codex-cli@work', name: 'Work Renamed' }, 'profile rename must not resubmit unmodified autoFailover/configDir/env')

  // Open Edit on the global account (first More menu) and change display name only.
  tree = render()
  const moreBtns2 = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'More actions')
  assert.ok(moreBtns2.length >= 1)
  if (moreBtns2[0].props?.ref) {
    moreBtns2[0].props.ref.current = { getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 100, right: 120, width: 20, height: 20 }) }
  }
  moreBtns2[0].props.onClick({ stopPropagation: () => {} })
  tree = render()
  tree = render()
  const editMenuItem = find(tree, node => node.type === 'button' && node.props?.role === 'menuitem' && textOf(node).includes('Edit'))
  assert.ok(editMenuItem, 'global account More menu exposes Edit item')
  editMenuItem.props.onClick({ stopPropagation: () => {} })
  tree = render()
  const globalForm = find(tree, node => String(node.props?.className ?? '').includes('bt-la-form'))
  const aliasInput = find(globalForm, node => node.type === 'input')
  aliasInput.props.onChange({ target: { value: 'Primary' } })
  tree = render()
  buttonByText(find(tree, node => String(node.props?.className ?? '').includes('bt-la-form')), 'Save').props.onClick()
  await flush(8)

  const globalCall = calls.find(c => c.endpoint === 'local-agent-global-update')
  assert.ok(globalCall)
  assert.deepEqual(globalCall.payload, { route: 'local-codex-cli', name: 'Primary' }, 'global rename must not resubmit unmodified autoFailover')
  harness.unmount()
})

test('LocalAgentMenuList labels a disabled current account as Disabled and disables its model buttons (R21 P2-3)', async () => {
  const { harness, LocalAgentMenuList } = await loadPage()
  const picked = []
  const tree = harness.render(harness.React.createElement(LocalAgentMenuList, {
    agents: [],
    disabledRoutes: new Set(['local-codex-cli@work']),
    known: true,
    scanning: false,
    rosterModels: [
      { ref: 'local-codex-cli@work/gpt-5', id: 'gpt-5', name: 'GPT-5', provider: 'local-codex-cli@work', providerName: 'Codex CLI (Work)' },
      { ref: 'local-codex-cli@work/o3', id: 'o3', name: 'o3', provider: 'local-codex-cli@work', providerName: 'Codex CLI (Work)' },
    ],
    current: 'local-codex-cli@work/gpt-5',
    currentEngine: 'local-codex-cli@work',
    onPick: ref => picked.push(ref),
  }))
  assert.match(textOf(tree), /Disabled/, 'disabled currently-bound account shows Disabled indicator')
  const modelBtns = findAll(tree, node => node.type === 'button' && node.props?.role === 'menuitemradio')
  assert.equal(modelBtns.length, 2)
  assert.ok(modelBtns.every(btn => btn.props.disabled === true), 'every model option under disabled account must be disabled')
  for (const btn of modelBtns) btn.props.onClick?.()
  assert.deepEqual(picked, [], 'disabled account models must not invoke onPick')
  harness.unmount()
})

test('useLocalAgents marks uninstalled disabled default accounts from view.disabledRoutes so other Bots cannot pick them (R25 P2-3)', async (t) => {
  const { harness, useLocalAgents, mergeLocalAgents } = await loadPage()
  installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [],
        profiles: [],
        custom: [],
        disabledRoutes: ['local-codex-cli'],
      }
    }
    if (endpoint === 'local-agent-accounts') return { accounts: [], generatedAt: Date.now() }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  let latest
  function Probe() {
    latest = useLocalAgents(true)
    return null
  }
  harness.render(harness.React.createElement(Probe))
  await flush(8)
  harness.render(harness.React.createElement(Probe))
  assert.equal(latest.disabledRoutes.has('local-codex-cli'), true, 'disabledRoutes includes uninstalled disabled default account')

  const rosterModels = [
    { ref: 'local-codex-cli/default', id: 'default', name: 'CLI default', provider: 'local-codex-cli', providerName: 'Codex CLI' },
  ]
  const forOtherBot = mergeLocalAgents(latest.agents, rosterModels, 'deepseek', latest.disabledRoutes)
  assert.equal(forOtherBot.some(a => a.route === 'local-codex-cli'), false, 'disabled uninstalled default account must not reappear in another Bot menu')

  const forBoundBot = mergeLocalAgents(latest.agents, rosterModels, 'local-codex-cli', latest.disabledRoutes)
  assert.equal(forBoundBot.length, 1)
  assert.equal(forBoundBot[0].enabled, false, 'bound Bot still sees its disabled account flagged enabled:false')
  harness.unmount()
})

test('LocalAgentsPage submits relative { baseRoute, id, delta } reorder requests so rapid moves never overwrite each other (R28 P2)', async (t) => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} }
  globalThis.document = { body: {}, addEventListener: () => {}, removeEventListener: () => {} }
  t.after(() => { globalThis.window = prevWindow; globalThis.document = prevDoc })
  const { harness, LocalAgentsPage } = await loadPage()
  const profiles = ['a', 'b', 'c', 'd'].map(id => ({
    id, baseRoute: 'local-codex-cli', route: `local-codex-cli@${id}`, name: id.toUpperCase(),
    displayName: `Codex CLI (${id.toUpperCase()})`, available: true, signedIn: true, enabled: true, autoFailover: true,
    configDir: `/tmp/${id}`,
  }))
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles,
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ...profiles.map(p => ({ route: p.route, baseRoute: p.baseRoute, profileId: p.id, isGlobal: false, label: p.name, enabled: true, autoFailover: true, loginState: 'signed-in', capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } })),
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-reorder') return profiles
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // Trigger Move up on B (index 1 -> More menu index 2) and D (index 3 -> More menu index 4) before list refreshes.
  const openMoveUp = (moreIdx) => {
    const moreBtns = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'More actions')
    const btn = moreBtns[moreIdx]
    if (btn.props?.ref) {
      btn.props.ref.current = { getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 100, right: 120, width: 20, height: 20 }) }
    }
    btn.props.onClick({ stopPropagation: () => {} })
    tree = render()
    tree = render()
    const moveUps = findAll(tree, node => node.type === 'button' && node.props?.role === 'menuitem' && textOf(node).includes('Move up'))
    const moveUp = moveUps.at(-1)
    assert.ok(moveUp, 'More menu exposes Move up item')
    moveUp.props.onClick({ stopPropagation: () => {} })
    tree = render()
  }
  openMoveUp(2) // B
  openMoveUp(4) // D
  await flush(8)

  const reorders = calls.filter(c => c.endpoint === 'local-agent-profile-reorder').map(c => c.payload)
  assert.deepEqual(reorders, [
    { baseRoute: 'local-codex-cli', id: 'b', delta: -1 },
    { baseRoute: 'local-codex-cli', id: 'd', delta: -1 },
  ], 'rapid moves submit atomic relative { baseRoute, id, delta } payloads')
  harness.unmount()
})

test('Remove blocks confirmation while account references are loading and shows explicit warning when usage check fails (R29 P2-2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  let resolveAccounts
  let rejectAccounts
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true,
          configDir: '/tmp/work',
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return await new Promise((res, rej) => { resolveAccounts = res; rejectAccounts = rej })
    }
    if (endpoint === 'local-agent-profile-remove') return []
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(4)
  tree = render()

  // First click arms remove while local-agent-accounts is still pending.
  const removeBtn1 = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Remove')
  removeBtn1.props.onClick()
  tree = render()
  assert.match(textOf(tree), /Checking account usage/)
  const armedBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Click again to remove')
  assert.equal(armedBtn.props.disabled, false, 'confirm remove button stays focusable (not natively disabled) while usage check is in flight so keyboard focus is not lost (R50 P2)')
  assert.equal(armedBtn.props['aria-disabled'], 'true', 'confirm remove button exposes aria-disabled while usage check is in flight')
  armedBtn.props.onClick()
  await flush(4)
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-profile-remove').length, 0, 'cannot delete before references finish loading')

  // When accounts request fails, user sees an explicit unknown-usage warning rather than silent zero-usage.
  rejectAccounts(new Error('network down'))
  await flush(6)
  tree = render()
  assert.match(textOf(tree), /Account usage could not be checked/)
  const armedAfterErr = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Click again to remove')
  assert.equal(armedAfterErr.props.disabled, false, 'user can confirm explicitly after seeing unknown-usage warning')
  assert.equal(armedAfterErr.props['aria-disabled'], undefined, 'aria-disabled clears once usage check finishes')
  void resolveAccounts
  harness.unmount()
})

test('Remove shows no unknown-usage warning when local-agent-accounts succeeds with zero refs (R30 P2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true,
          configDir: '/tmp/work',
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, schedules: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, schedules: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-profile-remove') return []
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  const removeBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Remove')
  removeBtn.props.onClick()
  tree = render()
  await flush(6)
  tree = render()
  const txt = textOf(tree)
  assert.equal(txt.includes('Account usage could not be checked'), false, 'zero refs must not show unknown-usage warning')
  assert.equal(txt.includes('Checking account usage'), false, 'resolved zero refs must not show loading indicator')
  const confirmBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Click again to remove')
  assert.equal(confirmBtn.props.disabled, false)
  confirmBtn.props.onClick()
  await flush(8)
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-profile-remove').length, 1, 'confirmed zero-ref remove executes cleanly')
  harness.unmount()
})

test('first Remove click re-fetches references so newly bound Bots warn before confirmation (R31 P2)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  let accountsFetchCount = 0
  let resolveSecondAccounts
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true,
          configDir: '/tmp/work',
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      accountsFetchCount += 1
      if (accountsFetchCount === 1) {
        return {
          accounts: [
            { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          ],
          generatedAt: Date.now(),
        }
      }
      return await new Promise((res) => { resolveSecondAccounts = res })
    }
    if (endpoint === 'local-agent-profile-remove') return []
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = () => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
  }))
  let tree = render()
  await flush(8)
  tree = render()

  // First click re-checks references and blocks premature confirmation.
  find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Remove').props.onClick()
  tree = render()
  assert.equal(accountsFetchCount, 2, 'first Remove click must re-query references')
  const loadingBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Click again to remove')
  assert.equal(loadingBtn.props.disabled, false, 'confirm button stays focusable while re-checking usage')
  assert.equal(loadingBtn.props['aria-disabled'], 'true', 'confirm click exposes aria-disabled while re-checking usage')
  loadingBtn.props.onClick()
  await flush(4)
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-profile-remove').length, 0)

  // Re-check reveals a newly bound Bot -> warning renders and expectedRefs is sent on confirm.
  resolveSecondAccounts({
    accounts: [
      { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
      { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 1, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
    ],
    generatedAt: Date.now(),
  })
  await flush(8)
  tree = render()
  assert.match(textOf(tree), /Still used by Bots 1/)
  const confirmBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Click again to remove')
  assert.equal(confirmBtn.props.disabled, false)
  confirmBtn.props.onClick()
  await flush(8)
  const removeCalls = calls.filter(c => c.endpoint === 'local-agent-profile-remove')
  assert.equal(removeCalls.length, 1)
  assert.deepEqual(removeCalls[0].payload.expectedRefs, { bots: 1, rooms: 0, classic: 0, archived: 0 })
  harness.unmount()
})

test('open useLocalAgents menu re-fetches when roster revision or catalog changes so disabled/renamed accounts update live (R37 P2-2)', async (t) => {
  const { harness, useLocalAgents, localAgentsInvalidationKey } = await loadPage()
  let round = 0
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      round += 1
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: round === 1 ? 'Codex CLI' : 'Codex Primary', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: round === 1,
        }],
        disabledRoutes: round === 1 ? [] : ['local-codex-cli@work'],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') return { accounts: [], generatedAt: Date.now() }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  let latest = null
  const Probe = ({ roster }) => {
    latest = useLocalAgents(true, localAgentsInvalidationKey(roster))
    return null
  }
  const r1 = { revision: 1, models: [{ ref: 'local-codex-cli/default', providerName: 'Codex CLI' }, { ref: 'local-codex-cli@work/default', providerName: 'Codex CLI (Work)' }] }
  harness.render(harness.React.createElement(Probe, { roster: r1 }))
  await flush(6)
  harness.render(harness.React.createElement(Probe, { roster: r1 }))
  assert.deepEqual(latest.agents.map(a => `${a.route}:${a.name}`), ['local-codex-cli:Codex CLI', 'local-codex-cli@work:Codex CLI (Work)'])

  // Another client disables Work and renames Default -> roster.revision bumps while menu stays open.
  const r2 = { revision: 2, models: [{ ref: 'local-codex-cli/default', providerName: 'Codex Primary' }] }
  harness.render(harness.React.createElement(Probe, { roster: r2 }))
  await flush(6)
  harness.render(harness.React.createElement(Probe, { roster: r2 }))
  assert.equal(calls.filter(c => c.endpoint === 'local-agents').length, 2, 'open menu must re-fetch on roster revision change')
  assert.deepEqual(latest.agents.map(a => `${a.route}:${a.name}`), ['local-codex-cli:Codex Primary'])
  assert.equal(latest.disabledRoutes.has('local-codex-cli@work'), true)
  harness.unmount()
})

test('LocalAgentsPage reloads live when invalidationKey or readOnly changes without dropping an open edit draft (R38 P2-3)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  let round = 0
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agents') {
      round += 1
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: round === 1 ? 'Codex CLI' : 'Codex Updated', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: round === 1 ? 'Work' : 'Work Live',
          displayName: round === 1 ? 'Codex CLI (Work)' : 'Codex CLI (Work Live)', available: true, signedIn: true, enabled: true, autoFailover: true,
          configDir: '/tmp/work',
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: round === 1 ? 'Work' : 'Work Live', enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = (props) => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    ...props,
  }))
  let tree = render({ readOnly: true, invalidationKey: '1#local-codex-cli:Codex CLI' })
  await flush(8)
  tree = render({ readOnly: true, invalidationKey: '1#local-codex-cli:Codex CLI' })
  assert.equal(calls.filter(c => c.endpoint === 'local-agents').length, 1)
  assert.match(textOf(tree), /Work/)

  // Host becomes writable and roster revision updates -> page reloads live.
  tree = render({ readOnly: false, invalidationKey: '2#local-codex-cli:Codex Updated' })
  await flush(8)
  tree = render({ readOnly: false, invalidationKey: '2#local-codex-cli:Codex Updated' })
  assert.equal(calls.filter(c => c.endpoint === 'local-agents').length, 2)
  assert.match(textOf(tree), /Work Live/)

  // Open an edit form on Work, type an unsaved draft, then trigger another external revision -> edit form stays mounted with unsaved draft.
  buttonByText(tree, 'Edit').props.onClick({ stopPropagation: () => {} })
  tree = render({ readOnly: false, invalidationKey: '2#local-codex-cli:Codex Updated' })
  const nameInput = find(tree, node => node.type === 'input' && node.props?.value === 'Work Live')
  assert.ok(nameInput, 'edit form should open for Work Live')
  nameInput.props.onChange({ target: { value: 'Unsaved Draft' } })
  tree = render({ readOnly: false, invalidationKey: '3#local-codex-cli:Codex Updated' })
  await flush(8)
  tree = render({ readOnly: false, invalidationKey: '3#local-codex-cli:Codex Updated' })
  assert.equal(calls.filter(c => c.endpoint === 'local-agents').length, 3)
  assert.ok(find(tree, node => node.type === 'input' && node.props?.value === 'Unsaved Draft'), 'live reload must preserve open edit draft')
  harness.unmount()
})

test('LocalAgentsPage invalidates cached client quota and refetches when another window bumps route configGen (R39 P2-1)', async (t) => {
  const { harness, LocalAgentsPage } = await loadPage()
  let round = 0
  let quotaRound = 0
  const calls = installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      round += 1
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, autoFailover: true, supportsProfiles: true,
          supportsQuota: true, configGen: 0,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
          displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true, autoFailover: true,
          supportsQuota: true, configDir: round === 1 ? '/tmp/dir-a' : '/tmp/dir-b',
          configGen: round === 1 ? 1 : 2,
          quota: null,
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, autoFailover: true, loginState: 'signed-in', refs: { bots: 0, rooms: 0, classic: 0, archived: 0 }, capabilities: { loginFlows: ['device'], logout: true, namedAccounts: true } },
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-quota') {
      if (payload?.route === 'local-codex-cli@work') {
        quotaRound += 1
        return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: quotaRound === 1 ? 0.15 : 0.95 }] }] }
      }
      return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.9 }] }] }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const render = (invalidationKey) => harness.render(harness.React.createElement(LocalAgentsPage, {
    run: promise => promise.then(() => true, () => false),
    readOnly: false,
    invalidationKey,
  }))
  let tree = render('1#local-codex-cli@work:Codex CLI (Work)')
  await flush(10)
  tree = render('1#local-codex-cli@work:Codex CLI (Work)')
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-quota' && c.payload?.route === 'local-codex-cli@work').length, 1)

  // Window B rebinds local-codex-cli@work to dir-b -> host bumps configGen 1 -> 2 and roster revision bumps.
  tree = render('2#local-codex-cli@work:Codex CLI (Work)')
  await flush(10)
  tree = render('2#local-codex-cli@work:Codex CLI (Work)')
  assert.equal(
    calls.filter(c => c.endpoint === 'local-agent-quota' && c.payload?.route === 'local-codex-cli@work').length,
    2,
    'route configGen bump must invalidate cached client quota and re-fetch local-agent-quota',
  )
  // Trigger hover on the Work row to verify the freshly fetched 95% quota renders (not stale 15%).
  const hoverHost = findAll(tree, node => typeof node.props?.onMouseEnter === 'function' && textOf(node).includes('Work')).at(-1)
  assert.ok(hoverHost)
  hoverHost.props.onMouseEnter()
  tree = render('2#local-codex-cli@work:Codex CLI (Work)')
  assert.match(textOf(tree), /95%/, 'hover popover must show new account quota (95%), not stale 15%')
  assert.equal(textOf(tree).includes('15%'), false, 'stale quota from previous configDir must not linger')
  harness.unmount()
})

test('UsageQuotasCard reloads on invalidationKey and invalidates shared quota cache when configGen bumps without mounting LocalAgentsPage (R40 P2)', async (t) => {
  const { harness, UsageQuotasCard } = await loadPage()
  let round = 0
  let quotaRound = 0
  const calls = installControllableFetch(t, async (endpoint, payload) => {
    if (endpoint === 'local-agents') {
      round += 1
      return {
        available: true,
        detected: [{
          route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
          signIn: 'codex login', signedIn: true, enabled: true, supportsProfiles: true, supportsQuota: true, configGen: 0,
        }],
        profiles: [{
          id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: round === 1 ? 'Work' : 'Work Rebound',
          displayName: round === 1 ? 'Codex CLI (Work)' : 'Codex CLI (Work Rebound)', available: true, signedIn: true, enabled: true,
          supportsQuota: true, configGen: round === 1 ? 10 : 11, quota: null,
        }],
        custom: [],
      }
    }
    if (endpoint === 'local-agent-accounts') {
      return {
        accounts: [
          { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, loginState: 'signed-in', accountLabel: 'me@example.com' },
          { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: round === 1 ? 'Work' : 'Work Rebound', enabled: true, loginState: 'signed-in', accountLabel: round === 1 ? 'old@work.dev' : 'new@work.dev' },
        ],
        generatedAt: Date.now(),
      }
    }
    if (endpoint === 'local-agent-quota') {
      if (payload?.route === 'local-codex-cli@work') {
        quotaRound += 1
        return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: quotaRound === 1 ? 0.12 : 0.88 }] }] }
      }
      return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.9 }] }] }
    }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })

  const render = (invalidationKey) => harness.render(harness.React.createElement(UsageQuotasCard, { invalidationKey }))
  let tree = render('1#local-codex-cli@work:Codex CLI (Work)')
  await flush(10)
  tree = render('1#local-codex-cli@work:Codex CLI (Work)')
  await flush(10)
  tree = render('1#local-codex-cli@work:Codex CLI (Work)')
  assert.match(textOf(tree), /12%/)
  assert.match(textOf(tree), /old@work\.dev/)

  // Window B rebinds Work to another account -> roster revision + configGen bump while UsageQuotasCard is open.
  tree = render('2#local-codex-cli@work:Codex CLI (Work Rebound)')
  await flush(10)
  tree = render('2#local-codex-cli@work:Codex CLI (Work Rebound)')
  await flush(10)
  tree = render('2#local-codex-cli@work:Codex CLI (Work Rebound)')
  assert.equal(calls.filter(c => c.endpoint === 'local-agent-quota' && c.payload?.route === 'local-codex-cli@work').length, 2)
  assert.match(textOf(tree), /88%/, 'UsageQuotasCard must invalidate old cached quota when configGen bumps')
  assert.match(textOf(tree), /new@work\.dev/, 'UsageQuotasCard must reflect updated account identity')
  assert.equal(textOf(tree).includes('12%'), false, 'stale quota from old account must not appear')
  harness.unmount()
})

test('UsageQuotasCard evicts pre-synced warmClientQuotas cache on first mount when configGen does not match (R48 P2-2)', async (t) => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = { location: { origin: 'http://127.0.0.1:4100' } }
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  t.after(() => {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  })

  // Case 1: warmClientQuotas ran before configGen was known (un-versioned response), then another window swapped the account.
  {
    const { harness, UsageQuotasCard, warmClientQuotas } = await loadPage()
    const calls = installControllableFetch(t, async (endpoint, payload) => {
      if (endpoint === 'local-agent-quotas') {
        return {
          quotas: {
            'local-codex-cli@work': { status: 'ok', fetchedAt: Date.now(), groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.12 }] }] },
          },
        }
      }
      if (endpoint === 'local-agents') {
        return {
          available: true,
          detected: [{
            route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
            signIn: 'codex login', signedIn: true, enabled: true, supportsProfiles: true, supportsQuota: true, configGen: 0,
          }],
          profiles: [{
            id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
            displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true,
            supportsQuota: true, configGen: 2, quota: null,
          }],
          custom: [],
        }
      }
      if (endpoint === 'local-agent-accounts') {
        return {
          accounts: [
            { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, loginState: 'signed-in', accountLabel: 'me@example.com' },
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, loginState: 'signed-in', accountLabel: 'new@work.dev' },
          ],
          generatedAt: Date.now(),
        }
      }
      if (endpoint === 'local-agent-quota') {
        if (payload?.route === 'local-codex-cli@work') {
          return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.91 }] }] }
        }
        return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.8 }] }] }
      }
      throw new Error(`unexpected endpoint ${endpoint}`)
    })

    warmClientQuotas()
    await flush(8)

    const render = () => harness.render(harness.React.createElement(UsageQuotasCard, { invalidationKey: '1' }))
    let tree = render()
    await flush(10)
    tree = render()
    await flush(10)
    tree = render()
    assert.equal(calls.filter(c => c.endpoint === 'local-agent-quota' && c.payload?.route === 'local-codex-cli@work').length, 1, 'UsageQuotasCard must refetch instead of reusing un-versioned warm cache')
    assert.match(textOf(tree), /91%/, 'UsageQuotasCard must render fresh 91% quota after evicting un-versioned warm cache')
    assert.equal(textOf(tree).includes('12%'), false, 'stale 12% warm cache must not linger')
    harness.unmount()
  }

  // Case 2: warmClientQuotas returned configGens={ work: 1 }, then another window swapped to configGen=2 before first Usage mount.
  {
    const { harness, UsageQuotasCard, warmClientQuotas } = await loadPage()
    const calls = installControllableFetch(t, async (endpoint, payload) => {
      if (endpoint === 'local-agent-quotas') {
        return {
          quotas: {
            'local-codex-cli@work': { status: 'ok', fetchedAt: Date.now(), groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.12 }] }] },
          },
          configGens: { 'local-codex-cli@work': 1 },
        }
      }
      if (endpoint === 'local-agents') {
        return {
          available: true,
          detected: [{
            route: 'local-codex-cli', name: 'Codex CLI', version: '0.80.0', path: '/usr/local/bin/codex',
            signIn: 'codex login', signedIn: true, enabled: true, supportsProfiles: true, supportsQuota: true, configGen: 0,
          }],
          profiles: [{
            id: 'work', baseRoute: 'local-codex-cli', route: 'local-codex-cli@work', name: 'Work',
            displayName: 'Codex CLI (Work)', available: true, signedIn: true, enabled: true,
            supportsQuota: true, configGen: 2, quota: null,
          }],
          custom: [],
        }
      }
      if (endpoint === 'local-agent-accounts') {
        return {
          accounts: [
            { route: 'local-codex-cli', baseRoute: 'local-codex-cli', isGlobal: true, enabled: true, loginState: 'signed-in', accountLabel: 'me@example.com' },
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', profileId: 'work', isGlobal: false, label: 'Work', enabled: true, loginState: 'signed-in', accountLabel: 'new@work.dev' },
          ],
          generatedAt: Date.now(),
        }
      }
      if (endpoint === 'local-agent-quota') {
        if (payload?.route === 'local-codex-cli@work') {
          return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.87 }] }] }
        }
        return { status: 'ok', groups: [{ label: 'Primary', windows: [{ window: '5h', remainingFraction: 0.8 }] }] }
      }
      throw new Error(`unexpected endpoint ${endpoint}`)
    })

    warmClientQuotas()
    await flush(8)

    const render = () => harness.render(harness.React.createElement(UsageQuotasCard, { invalidationKey: '1' }))
    let tree = render()
    await flush(10)
    tree = render()
    await flush(10)
    tree = render()
    assert.equal(calls.filter(c => c.endpoint === 'local-agent-quota' && c.payload?.route === 'local-codex-cli@work').length, 1, 'UsageQuotasCard must refetch when warm cache configGen (1) mismatches host configGen (2)')
    assert.match(textOf(tree), /87%/, 'UsageQuotasCard must render fresh 87% quota')
    assert.equal(textOf(tree).includes('12%'), false, 'stale 12% from configGen=1 must not appear')
    harness.unmount()
  }
})

test('AccountMoreMenu restores focus to trigger button on in-place actions and yields focus on form actions (R49 P2-3)', async (t) => {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  t.after(() => {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  })

  const { harness, AccountRow } = await load()
  let focusCalls = 0
  let copied = 0
  let edited = 0
  const prevClipboard = globalThis.navigator?.clipboard
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => { copied += 1 } } },
  })
  t.after(() => {
    if (prevClipboard !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: prevClipboard } })
    }
  })
  const triggerNode = {
    getBoundingClientRect: () => ({ left: 400, right: 428, top: 120, bottom: 148, width: 28, height: 28 }),
    focus: () => { focusCalls += 1 },
    contains: () => false,
  }
  const account = {
    route: 'local-codex-cli',
    baseRoute: 'local-codex-cli',
    isGlobal: true,
    name: 'Codex CLI',
    title: 'Codex CLI',
    enabled: true,
    signedIn: true,
    configDir: '/tmp/codex-home',
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, {
    account,
    onEdit: () => { edited += 1 },
  }))

  let tree = render()
  const moreBtn = find(tree, node => node.type === 'button' && node.props?.['aria-haspopup'] === 'menu')
  assert.ok(moreBtn, 'more menu trigger must render')
  if (typeof moreBtn.props.ref === 'function') moreBtn.props.ref(triggerNode)
  else if (moreBtn.props.ref && 'current' in moreBtn.props.ref) moreBtn.props.ref.current = triggerNode

  // Open menu and activate in-place action "Copy config folder" -> focus must return to trigger button.
  moreBtn.props.onClick({ stopPropagation() {} })
  tree = render()
  tree = render()
  const copyItem = find(tree, node => node.type === 'button' && node.props?.role === 'menuitem' && textOf(node).includes('Copy config folder'))
  assert.ok(copyItem, 'Copy config folder menuitem must render')
  copyItem.props.onClick({ stopPropagation() {} })
  await flush(4)
  tree = render()
  assert.equal(copied, 1)
  assert.equal(focusCalls, 1, 'in-place menu action must restore focus to trigger button')

  // Open menu again and activate "Edit" (opens autoFocus form) -> must not steal focus back to trigger.
  const moreBtn2 = find(tree, node => node.type === 'button' && node.props?.['aria-haspopup'] === 'menu')
  moreBtn2.props.onClick({ stopPropagation() {} })
  tree = render()
  tree = render()
  const editItem = find(tree, node => node.type === 'button' && node.props?.role === 'menuitem' && textOf(node).includes('Edit'))
  assert.ok(editItem, 'Edit menuitem must render')
  editItem.props.onClick({ stopPropagation() {} })
  tree = render()
  assert.equal(edited, 1)
  assert.equal(focusCalls, 1, 'form-opening menu action must not pull focus away from the form')
  harness.unmount()
})
