// PR 1a UI seam tests for the Local agents account center. These use the real
// client components with a stateful React harness and mock only the api/bot
// fetch transport; no host, real CLI, account, network or credential is used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load({ primitives } = {}) {
  const code = await loadClientBundle(`
    export { AccountRow, accountGroups, safeAuthUrl, signedInOf } from './src/client/local-agent-accounts.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    if (id === '@deepseek-ai/dsh-client-ui-primitives' && primitives) return primitives
    return harness.React
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  return { harness, ...mod.exports }
}

async function loadPage() {
  const code = await loadClientBundle(`
    export { LocalAgentsPage } from './src/client/local-agents-page.js'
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


test('enter and click in one render batch fire a single authorization-code submit, and the lock releases for a retry', async (t) => {
  const { harness, AccountRow } = await load()
  const expiresAt = Date.now() + 60_000
  let resolveFirst
  let submitCount = 0
  const calls = installControllableFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-submit') {
      submitCount += 1
      if (submitCount === 1) return new Promise(resolve => { resolveFirst = resolve })
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', acceptsCode: true, state: 'complete' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  const input = find(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code')
  assert.ok(input, 'the paste-back input is rendered')
  input.props.onChange({ target: { value: 'right-code-123' } })
  tree = render()
  const inputNow = find(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code')
  const submitBtn = buttonByText(tree, 'Submit code')
  // Enter and the click land in the same render batch: both close over the pre-commit
  // `submitting === false`, so only a synchronous claim can stop the second call.
  inputNow.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
  submitBtn.props.onClick()
  await flush(2)
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-submit').length, 1, 'one batch of triggers sends exactly one submit RPC')

  // While the first submit is in flight, a re-rendered trigger must also be refused.
  tree = render()
  const submitBtnBusy = find(tree, node => node.type === 'button' && textOf(node) === 'Submit code')
  assert.ok(submitBtnBusy === undefined || submitBtnBusy.props.disabled === true, 'the button is disabled while the submit is in flight')

  resolveFirst({ flow: 'code', url: 'https://claude.ai/oauth/authorize', acceptsCode: true, state: 'waiting' })
  await flush(6)
  tree = render()
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-submit').length, 1, 'no second RPC appeared while the first was pending')

  // The lock is released once the first submit settles: a fresh trigger goes out.
  // (A completed submit clears the input, so the retry types the code again.)
  const inputAgain = find(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code')
  inputAgain.props.onChange({ target: { value: 'right-code-123' } })
  tree = render()
  const inputReady = find(tree, node => node.type === 'input' && node.props?.['aria-label'] === 'Authorization code')
  inputReady.props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
  await flush(8)
  assert.equal(calls.filter(call => call.endpoint === 'local-agent-login-submit').length, 2, 'the lock releases after settle and a retry reaches the host')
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

test('Local agents page renders flat peer account rows with a single header Add account button, untouched Custom agents, and one unified hover card', async (t) => {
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
  assert.match(pageText, /Work laptop/)
  assert.equal(pageText.includes('Global'), false, 'the nested Global row name is gone')
  assert.equal(find(tree, node => String(node.props?.className ?? '').includes('bt-la-account')), undefined, 'no indented nested account row')
  const addAccountBtns = findAll(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Add account')
  assert.equal(addAccountBtns.length, 1, 'a single Add account button sits in the section header rather than repeating on every row')
  const names = findAll(tree, node => node.props?.className === 'bt-la-name').map(textOf)
  assert.deepEqual(names, ['Codex CLI', 'Work laptop'])
  const logos = findAll(tree, node => node.type === 'img' && String(node.props?.className ?? '').includes('bt-la-logo'))
  assert.equal(logos.length, 2, 'each account is a full peer row with its own logo')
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

test('copy link writes the full original sign-in URL and flips to Copied with a check', async (t) => {
  const { harness, AccountRow } = await load()
  // The real clipboard primitive is external to the test bundle, so this stubs the
  // navigator.clipboard path the same way the app consumes it: record what is written.
  const written = []
  const beforeNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async text => { written.push(text) } } },
    configurable: true,
  })
  t.after(() => {
    if (beforeNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: beforeNavigator, configurable: true })
  })
  const longUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=abc123&redirect_uri=http%3A%2F%2F127.0.0.1%3A5317%2Fcallback&response_type=code&scope=openid+profile&state=' + 'x'.repeat(120)
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: longUrl, expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()

  const copyBtn = buttonByText(tree, 'Copy link')
  assert.ok(copyBtn, 'the panel offers an explicit copy-link button')
  const openLink = find(tree, node => node.type === 'a' && textOf(node).includes('Open sign-in page'))
  assert.equal(openLink.props.href, longUrl, 'the open action still targets the exact original URL')
  // The quiet slot keeps the whole URL in the DOM (middle ellipsis only splits it visually).
  const slot = find(tree, node => String(node.props?.className ?? '').includes('bt-la-linkslot'))
  assert.ok(slot, 'the sign-in link also sits in a quiet read-only slot')
  assert.equal(textOf(slot), longUrl, 'the slot text is the complete untruncated URL')

  copyBtn.props.onClick()
  await flush(6)
  tree = render()
  assert.deepEqual(written, [longUrl], 'copying writes the full original link, never the ellipsized display text')
  const copiedBtn = buttonByText(tree, 'Copied')
  assert.ok(copiedBtn, 'the button flips to the copied confirmation')
  assert.equal(copiedBtn.props['data-copied'], '', 'the copied state is marked for the green check')
  harness.unmount()
})

test('a clipboard refusal reports Copy failed instead of pretending success', async (t) => {
  const { harness, AccountRow } = await load()
  const beforeNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => { throw new Error('denied') } } },
    configurable: true,
  })
  t.after(() => {
    if (beforeNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: beforeNavigator, configurable: true })
  })
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  buttonByText(tree, 'Copy link').props.onClick()
  await flush(6)
  tree = render()
  const failed = buttonByText(tree, 'Copy failed')
  assert.ok(failed, 'a refused copy says so instead of showing Copied')
  harness.unmount()
})

test('a copy promise resolving after the panel unmounts is dropped: no feedback, no dangling timer, no error', async (t) => {
  const { harness, AccountRow } = await load()
  // A clipboard write the test never lets finish until after the unmount.
  let releaseWrite
  const writing = new Promise((resolve) => { releaseWrite = resolve })
  const beforeNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: () => writing } },
    configurable: true,
  })
  t.after(() => {
    if (beforeNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: beforeNavigator, configurable: true })
  })
  // CopyButton's feedback reset timers are the only 1800/2400 ms timers in this flow.
  const feedbackTimers = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const id = realSetTimeout(fn, ms, ...rest)
    if (ms === 1800 || ms === 2400) feedbackTimers.push({ id, ms })
    return id
  }
  t.after(() => { globalThis.setTimeout = realSetTimeout })
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  buttonByText(tree, 'Copy link').props.onClick()
  // The write stays pending: the panel unmounts with the copy promise still in flight.
  harness.unmount()
  releaseWrite(true)
  await flush(6)
  assert.equal(feedbackTimers.length, 0, 'an unmounted CopyButton must never arm its feedback reset timer')
})

test('back-to-back copies resolving out of order keep the newest outcome: a late failure never overwrites the success', async (t) => {
  const { harness, AccountRow } = await load()
  const writes = []
  const writeText = (text) => new Promise((resolve, reject) => { writes.push({ text, resolve, reject }) })
  const beforeNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText } },
    configurable: true,
  })
  t.after(() => {
    if (beforeNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: beforeNavigator, configurable: true })
  })
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  // Two rapid clicks: the first write fails late, the second succeeds first.
  buttonByText(tree, 'Copy link').props.onClick()
  buttonByText(tree, 'Copy link').props.onClick()
  assert.equal(writes.length, 2, 'both clicks reach the clipboard')
  writes[1].resolve()
  await flush(6)
  tree = render()
  assert.ok(buttonByText(tree, 'Copied'), 'the second copy shows its success first')
  writes[0].reject(new Error('denied'))
  await flush(6)
  tree = render()
  assert.ok(buttonByText(tree, 'Copied'), 'the stale first failure must not overwrite the newer success')
  assert.equal(buttonByText(tree, 'Copy failed'), undefined, 'no regression to the failed label')
  harness.unmount()
})

test('device-code login keeps the one-time code copyable and the wait state shares the bottom bar with cancel', async (t) => {
  const { harness, AccountRow } = await load()
  const written = []
  const beforeNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async text => { written.push(text) } } },
    configurable: true,
  })
  t.after(() => {
    if (beforeNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', { value: beforeNavigator, configurable: true })
  })
  const expiresAt = Date.now() + 60_000
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'device', url: 'https://auth.openai.com/codex/device', userCode: 'FCOD-E42A', expiresAt, acceptsCode: false, state: 'waiting' }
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

  const copyCodeBtn = find(tree, node => node.type === 'button' && node.props?.['aria-label'] === 'Copy code')
  assert.ok(copyCodeBtn, 'the device code carries its own copy button')
  copyCodeBtn.props.onClick()
  await flush(6)
  tree = render()
  assert.deepEqual(written, ['FCOD-E42A'], 'copying the device code writes the exact one-time code')

  const foot = find(tree, node => String(node.props?.className ?? '').includes('bt-la-login-foot'))
  assert.ok(foot, 'the bottom bar renders')
  assert.match(textOf(foot), /Waiting for sign-in…/, 'the wait state lives inside the bottom bar')
  const cancelBtn = find(foot, node => node.type === 'button' && textOf(node) === 'Cancel')
  assert.ok(cancelBtn, 'the cancel way out shares the same bottom bar')
  const pulse = find(foot, node => String(node.props?.className ?? '').includes('bt-la-pulse'))
  assert.ok(pulse, 'the wait state carries the pulse indicator')
  harness.unmount()
})

test('writeClipboard synchronous throw, async rejection, and false return all report Copy failed without unhandled rejections', async (t) => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => { process.off('unhandledRejection', onUnhandled) })

  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: 'https://claude.ai/oauth/authorize', expiresAt: Date.now() + 60_000, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })

  const cases = [
    { name: 'synchronous throw', writeClipboard: () => { throw new TypeError('clipboard.writeText is not a function') } },
    { name: 'async rejection', writeClipboard: () => Promise.reject(new Error('Permission denied')) },
    { name: 'false resolution', writeClipboard: () => Promise.resolve(false) },
  ]
  for (const scenario of cases) {
    const { harness, AccountRow } = await load({ primitives: { writeClipboard: scenario.writeClipboard } })
    const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
    let tree = render()
    buttonByText(tree, 'Sign in').props.onClick()
    tree = render()
    await flush()
    tree = render()
    assert.doesNotThrow(() => {
      buttonByText(tree, 'Copy link').props.onClick()
    }, `${scenario.name}: clicking Copy link must never throw synchronously`)
    await flush(6)
    tree = render()
    const failedBtn = buttonByText(tree, 'Copy failed')
    assert.ok(failedBtn, `${scenario.name}: reports Copy failed`)
    assert.equal(failedBtn.props['data-copied'], undefined, `${scenario.name}: never sets data-copied`)
    assert.equal(buttonByText(tree, 'Copied'), undefined, `${scenario.name}: never falsely marks Copied`)
    harness.unmount()
  }

  // Positive control through the writeClipboard primitive path.
  const written = []
  const { harness, AccountRow } = await load({
    primitives: { writeClipboard: async text => { written.push(text); return true } },
  })
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  buttonByText(tree, 'Copy link').props.onClick()
  await flush(6)
  tree = render()
  assert.deepEqual(written, ['https://claude.ai/oauth/authorize'])
  assert.equal(buttonByText(tree, 'Copied')?.props?.['data-copied'], '')
  harness.unmount()

  await flush(4)
  assert.deepEqual(unhandled, [], 'no unhandled promise rejections from any clipboard failure mode')
})

test('upgrading the challenge URL resets stale Copied feedback, clears its timer, and drops in-flight writes for the old URL', async (t) => {
  const loopbackUrl = 'http://127.0.0.1:5317/auth?session=1'
  const externalUrl = 'https://claude.ai/oauth/authorize?session=1&upgraded=1'
  const secondExternalUrl = 'https://claude.ai/oauth/authorize?session=2&upgraded=2'

  // Capture the 2000ms status poll and track 1800ms feedback reset timers deterministically
  // so the URL upgrade lands well before the 1800ms Copied window would naturally expire.
  let pollTick = null
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const fakeIntervals = new Map()
  let nextIntervalId = 1
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 2000) {
      const id = { fakeInterval: nextIntervalId++ }
      fakeIntervals.set(id, fn)
      pollTick = fn
      return id
    }
    return realSetInterval(fn, ms, ...rest)
  }
  globalThis.clearInterval = (id) => {
    if (fakeIntervals.has(id)) {
      if (fakeIntervals.get(id) === pollTick) pollTick = null
      fakeIntervals.delete(id)
      return
    }
    return realClearInterval(id)
  }
  const feedbackTimers = []
  const clearedTimers = new Set()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const id = realSetTimeout(fn, ms, ...rest)
    if (ms === 1800 || ms === 2400) feedbackTimers.push({ id, ms })
    return id
  }
  globalThis.clearTimeout = (id) => {
    clearedTimers.add(id)
    return realClearTimeout(id)
  }
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  })

  const writes = []
  let deferNextWrite = false
  let releaseDeferred = null
  const { harness, AccountRow } = await load({
    primitives: {
      writeClipboard: (text) => {
        writes.push(text)
        if (deferNextWrite) {
          deferNextWrite = false
          return new Promise((resolve) => { releaseDeferred = resolve })
        }
        return Promise.resolve(true)
      },
    },
  })

  const expiresAt = Date.now() + 60_000
  let currentUrl = loopbackUrl
  installFetch(t, async (endpoint) => {
    if (endpoint === 'local-agent-login-begin') {
      return { flow: 'code', url: currentUrl, expiresAt, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-status') {
      return { flow: 'code', url: currentUrl, expiresAt, acceptsCode: true, state: 'waiting' }
    }
    if (endpoint === 'local-agent-login-cancel') return { state: 'cancelled' }
    throw new Error(`unexpected endpoint ${endpoint}`)
  })
  const account = {
    route: 'local-claude-code', isGlobal: true, title: 'Global', name: 'Claude Code', version: '2.0.0',
    signIn: 'claude', signedIn: false, available: true, canLogin: true, canLogout: false,
  }
  const render = () => harness.render(harness.React.createElement(AccountRow, { account, grouped: true, readOnly: false }))
  let tree = render()
  buttonByText(tree, 'Sign in').props.onClick()
  tree = render()
  await flush()
  tree = render()
  assert.equal(typeof pollTick, 'function', 'status poll is registered while waiting')

  // 1. Copy the initial loopback URL and confirm Copied state + active feedback timer.
  buttonByText(tree, 'Copy link').props.onClick()
  await flush(6)
  tree = render()
  assert.deepEqual(writes, [loopbackUrl])
  assert.equal(buttonByText(tree, 'Copied')?.props?.['data-copied'], '', 'loopback copy enters Copied state')
  assert.equal(feedbackTimers.length, 1, 'feedback timer is armed for the loopback copy')
  const firstTimerId = feedbackTimers[0].id
  assert.equal(clearedTimers.has(firstTimerId), false, 'feedback timer is still pending before URL upgrade')

  // 2. Poll upgrades the challenge URL from loopback HTTP to external HTTPS mid-feedback.
  currentUrl = externalUrl
  pollTick()
  await flush(8)
  tree = render()
  assert.equal(find(tree, node => node.type === 'a')?.props?.href, externalUrl, 'panel adopts the upgraded HTTPS URL')
  assert.equal(buttonByText(tree, 'Copied'), undefined, 'stale Copied feedback clears immediately when URL upgrades')
  const resetCopyBtn = buttonByText(tree, 'Copy link')
  assert.ok(resetCopyBtn, 'button returns to idle Copy link label for the upgraded URL')
  assert.equal(resetCopyBtn.props['data-copied'], undefined, 'data-copied clears on URL upgrade')
  assert.equal(clearedTimers.has(firstTimerId), true, 'the old feedback reset timer is cleared on URL upgrade')

  // Re-rendering once more confirms cleared feedback stays idle even if the URL later reverts.
  tree = render()
  assert.equal(buttonByText(tree, 'Copied'), undefined, 'idle state persists after effect cleanup')

  // 3. Clicking Copy link on the upgraded URL copies the new HTTPS URL, and an in-flight write
  //    from that URL must be dropped if the URL changes again before the write resolves.
  deferNextWrite = true
  buttonByText(tree, 'Copy link').props.onClick()
  assert.deepEqual(writes, [loopbackUrl, externalUrl], 'copy targets the upgraded HTTPS URL')
  const timersBeforeSecondUpgrade = feedbackTimers.length
  currentUrl = secondExternalUrl
  pollTick()
  await flush(8)
  tree = render()
  releaseDeferred(true)
  await flush(8)
  tree = render()
  assert.equal(buttonByText(tree, 'Copied'), undefined, 'an in-flight write for the previous URL must not mark the new URL as Copied')
  assert.ok(buttonByText(tree, 'Copy link'), 'button stays at Copy link for the newest URL')
  assert.equal(feedbackTimers.length, timersBeforeSecondUpgrade, 'dropped in-flight write must not arm a reset timer')
  harness.unmount()
})
