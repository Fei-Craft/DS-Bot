import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { parseBitwardenReference as hostParseBitwardenReference } from '../src/host/secret-providers/bitwarden.js'
import { isBitwardenReference, isValidBitwardenServerUrl, parseBitwardenReference } from '../src/client/bitwarden-ref.js'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
let bundlePromise
const getBundle = () => (bundlePromise ??= build({
  stdin: {
    contents: "export { SecretCard, SecretsPage } from './src/client/secret-card.js'",
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
}).then(({ outputFiles }) => outputFiles[0].text))

function loadSecretCard({ window: windowValue } = {}) {
  return getBundle().then((code) => {
    const slots = []
    let index = 0
    const react = {
      Fragment: 'fragment',
      createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
      useContext: ctx => ctx.value,
      useMemo: make => make(),
      useCallback: fn => fn,
      createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) } }),
      useState: (initial) => {
        const i = index++
        if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
        return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
      },
      useRef: (initial) => {
        const i = index++
        if (!(i in slots)) slots[i] = { current: initial }
        return slots[i]
      },
      useId: () => 'secret-id',
      useEffect() {},
      useLayoutEffect() {},
      useSyncExternalStore: (_sub, snap) => snap(),
    }
    const mod = { exports: {} }
    runInNewContext(code, {
      module: mod,
      exports: mod.exports,
      CSS: { supports: () => true },
      URL,
      require: name => (name === 'react' ? react : {}),
      ...(windowValue === undefined ? {} : { window: windowValue }),
    })
    const expand = (node) => {
      if (node === null || node === undefined || node === false || node === true) return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node !== 'object') return node
      if (typeof node.type === 'function') return expand(node.type(node.props))
      return { ...node, props: { ...(node.props ?? {}), children: expand(node.props?.children) } }
    }
    const render = (Component, props) => {
      index = 0
      return expand(react.createElement(Component, props))
    }
    const findAll = (node, pred, out = []) => {
      if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
      if (!node || typeof node !== 'object') return out
      if (pred(node)) out.push(node)
      for (const child of node.props?.children ?? []) findAll(child, pred, out)
      return out
    }
    return { ...mod.exports, react, render, findAll }
  })
}

const plain = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))

test('client bw:// parser matches the host parser on valid and invalid references', () => {
  const valid = [
    'bw://item-id/password',
    'bw://item-id/username',
    'bw://item-id/notes',
    'bw://item-id/uri',
    'bw://item-id/totp',
    'bw://item-id/field/custom-field',
    'bw://My%20Item/username',
    'bw://%E9%A1%B9%E7%9B%AE/totp',
    'bw://550e8400-e29b-41d4-a716-446655440000/password',
  ]
  for (const value of valid) {
    assert.equal(isBitwardenReference(value), true, `valid: ${value}`)
    assert.notEqual(parseBitwardenReference(value), null)
    assert.notEqual(hostParseBitwardenReference(value), null)
  }
  const invalid = [
    '',
    'bw://',
    'bw://item',
    'bw://item/unknown',
    'bw://item/field',
    'bw://item/field/name/extra',
    'bw://item/../username',
    'bw://item/%2e%2e/username',
    'bw://-item/username',
    'bw://item/-field',
    'bw://item/username%2Fbin',
    'bw://item/field/a%2520b',
    'bw://item/field/%00',
    'bw://item/username?x',
    'op://Vault/Item/field',
    `bw://${'a'.repeat(510)}/username`,
  ]
  for (const value of invalid) {
    assert.equal(isBitwardenReference(value), false, `invalid: ${value}`)
    assert.equal(parseBitwardenReference(value), null, `invalid: ${value}`)
    assert.equal(hostParseBitwardenReference(value), null, `host invalid: ${value}`)
  }
})

test('client server URL validation accepts only clean https addresses', () => {
  assert.equal(isValidBitwardenServerUrl('https://vault.example.com'), true)
  assert.equal(isValidBitwardenServerUrl('https://vault.example.com/bitwarden'), true)
  assert.equal(isValidBitwardenServerUrl('https://vault.example.com/bitwarden/'), true)
  for (const value of ['http://vault.example.com', 'https://user:pass@vault.example.com', 'https://vault.example.com/x?y=1', 'https://vault.example.com/#x', 'https://vault.example.com a', '', null]) {
    assert.equal(isValidBitwardenServerUrl(value), false, String(value))
  }
})

test('SecretCard offers Bitwarden as the third source and saves a bw:// reference', async () => {
  const { SecretCard, render, findAll } = await loadSecretCard()
  const saved = []
  const actions = {
    holdCard: () => () => {},
    secretSet: payload => { saved.push(payload); return Promise.resolve(true) },
    secretCancel: () => Promise.resolve(true),
    secretAllow: () => Promise.resolve(true),
  }
  const props = {
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Chief' },
    request: { id: 'req-1', kind: 'fill', name: 'BW_TOKEN', purpose: 'API' },
    roster: { secrets: [] },
    actions,
  }
  let tree = render(SecretCard, props)
  const buttons = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Bitwarden'))
  assert.equal(buttons.length, 1, 'source switch has a Bitwarden button')
  buttons[0].props.onClick()
  tree = render(SecretCard, props)
  const refInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Bitwarden reference')[0]
  assert.ok(refInput())
  assert.equal(refInput().props.placeholder, 'bw://item-id/password')
  const submit = () => findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0]
  assert.equal(submit().props.disabled, true)
  refInput().props.onChange({ target: { value: 'bw://item-id/not-a-field' } })
  tree = render(SecretCard, props)
  assert.equal(submit().props.disabled, true)
  refInput().props.onChange({ target: { value: 'bw://item-id/password' } })
  tree = render(SecretCard, props)
  assert.equal(submit().props.disabled, false)
  submit().props.onClick()
  await tick()
  assert.deepEqual(plain(saved), [{ requestId: 'req-1', reference: 'bw://item-id/password', scope: 'all' }])
})

test('SecretCard keeps the 1Password source and op:// validation unchanged', async () => {
  const { SecretCard, render, findAll } = await loadSecretCard()
  const saved = []
  const actions = {
    holdCard: () => () => {},
    secretSet: payload => { saved.push(payload); return Promise.resolve(true) },
    secretCancel: () => Promise.resolve(true),
    secretAllow: () => Promise.resolve(true),
  }
  const props = {
    sessionId: 'b1', bot: { id: 'b1', name: 'Chief' },
    request: { id: 'req-op', kind: 'fill', name: 'OP_TOKEN', purpose: 'API' },
    roster: { secrets: [] }, actions,
  }
  let tree = render(SecretCard, props)
  const opButton = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('1Password'))[0]
  assert.ok(opButton)
  opButton.props.onClick()
  tree = render(SecretCard, props)
  const input = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0]
  assert.ok(input)
  assert.equal(input.props.placeholder, 'op://vault/item/field')
  input.props.onChange({ target: { value: 'op://Vault/Item/field' } })
  tree = render(SecretCard, props)
  const submit = findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0]
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await tick()
  assert.deepEqual(plain(saved), [{ requestId: 'req-op', reference: 'op://Vault/Item/field', scope: 'all' }])
})

test('SecretCard replace starts from the secret providerId for a Bitwarden secret', async () => {
  const { SecretCard, render, findAll } = await loadSecretCard()
  const actions = {
    holdCard: () => () => {}, secretSet: () => Promise.resolve(true),
    secretCancel: () => Promise.resolve(true), secretAllow: () => Promise.resolve(true),
  }
  const props = {
    sessionId: 'b1', bot: { id: 'b1', name: 'Chief' },
    request: { id: 'req-ext', kind: 'allow', name: 'BW_TOKEN', purpose: 'Prod' },
    roster: { byId: {}, secrets: [{ name: 'BW_TOKEN', kind: 'external', providerId: 'bitwarden', reference: 'bw://item-id/username', scope: ['b2'] }] },
    actions,
  }
  let tree = render(SecretCard, props)
  const replace = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Replace value'))[0]
  assert.ok(replace)
  replace.props.onClick()
  tree = render(SecretCard, props)
  const input = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Bitwarden reference')[0]
  assert.ok(input, 'Bitwarden secret replace opens its own reference input')
  assert.equal(input.props.value, 'bw://item-id/username')
})

test('SecretsPage Bitwarden settings saves backend and server URL and rejects non-HTTPS input', async () => {
  const { SecretsPage, react, render, findAll } = await loadSecretCard()
  const calls = []
  const actions = {
    setPrefs: payload => { calls.push(payload); return Promise.resolve(true) },
    secretProviderStatus: () => Promise.resolve(null),
  }
  const roster = {
    bots: [{ id: 'b1', name: 'Chief' }], byId: { b1: { id: 'b1', name: 'Chief' } }, secrets: [],
    secretStore: { mode: 'plaintext', locked: false },
    prefs: { secretProviders: { bitwarden: { backend: 'auto' } } },
  }
  const Section = ({ title, settingId, children }) => react.createElement('section', { 'data-setting': settingId, title }, title, children)
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const section = findAll(tree, n => n.props?.['data-setting'] === 'secret-bitwarden')[0]
  assert.ok(section, 'Bitwarden settings section exists')
  const rbw = findAll(section, n => n.type === 'button' && (n.props.children ?? []).includes('rbw'))[0]
  assert.ok(rbw)
  rbw.props.onClick()
  tree = render(SecretsPage, props)
  let input = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Server URL')[0]
  assert.ok(input)
  assert.equal(input.props.placeholder, 'https://vault.example.com')
  input.props.onChange({ target: { value: 'https://vault.example.com' } })
  tree = render(SecretsPage, props)
  const section2 = findAll(tree, n => n.props?.['data-setting'] === 'secret-bitwarden')[0]
  const save = findAll(section2, n => n.type === 'button' && (n.props.children ?? []).includes('Save'))[0]
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await tick()
  assert.deepEqual(plain(calls), [{ secretProviders: { bitwarden: { backend: 'rbw', serverUrl: 'https://vault.example.com' } } }])

  // Non-HTTPS input shows the validation hint and disables Save.
  input = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Server URL')[0]
  input.props.onChange({ target: { value: 'http://vault.example.com' } })
  tree = render(SecretsPage, props)
  assert.match(JSON.stringify(tree), /The server URL must be an https:\/\/ address\./)
  const save2 = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Save'))[0]
  assert.equal(save2.props.disabled, true)
})

test('SecretsPage Bitwarden status, unlock and lock; canUnlock=false hides the master password field', async () => {
  const { SecretsPage, react, render, findAll } = await loadSecretCard()
  let current = { providerId: 'bitwarden', state: 'locked', backend: 'bw', configuredBackend: 'auto', serverUrl: null, canUnlock: true }
  const unlockCalls = []
  const lockCalls = []
  const actions = {
    secretProviderStatus: () => Promise.resolve(current),
    secretProviderUnlock: masterPassword => { unlockCalls.push(masterPassword); current = { ...current, state: 'ready', canUnlock: false }; return Promise.resolve(current) },
    secretProviderLock: () => { lockCalls.push(true); current = { ...current, state: 'locked', canUnlock: true }; return Promise.resolve(current) },
    secretRefreshExternal: () => Promise.resolve(true),
  }
  const roster = { bots: [], byId: {}, secrets: [], secretStore: { mode: 'plaintext', locked: false }, prefs: {} }
  const Section = ({ title, settingId, children }) => react.createElement('section', { 'data-setting': settingId, title }, title, children)
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const check = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Check status'))[0]
  check.props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.ok(findAll(tree, n => n.props?.['data-state'] === 'locked').length > 0)
  const master = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Master password')[0]
  assert.ok(master(), 'canUnlock=true shows the master password field')
  master().props.onChange({ target: { value: 'correct horse' } })
  tree = render(SecretsPage, props)
  const unlock = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Unlock'))[0]
  assert.equal(unlock.props.disabled, false)
  unlock.props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(master().props.value, '', 'submit clears the master password input at once')
  await tick()
  await tick()
  tree = render(SecretsPage, props)
  assert.deepEqual(unlockCalls, ['correct horse'])
  assert.ok(findAll(tree, n => n.props?.['data-state'] === 'ready').length > 0)
  assert.equal(master(), undefined, 'ready state no longer shows the master password field')
  const lock = findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Lock'))[0]
  lock.props.onClick()
  await tick()
  assert.deepEqual(lockCalls, [true])

  // canUnlock=false: even a locked answer never renders the master password field.
  current = { providerId: 'bitwarden', state: 'locked', backend: 'rbw', configuredBackend: 'auto', serverUrl: null, canUnlock: false }
  tree = render(SecretsPage, props)
  findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Check status'))[0].props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Master password').length, 0)
})

test('SecretsPage hides the master password field outside a local trusted window', async () => {
  const { SecretsPage, react, render, findAll } = await loadSecretCard({ window: { location: { protocol: 'https:', hostname: 'vault.example.com' } } })
  const actions = { secretProviderStatus: () => Promise.resolve({ providerId: 'bitwarden', state: 'locked', backend: 'bw', configuredBackend: 'auto', serverUrl: null, canUnlock: true }) }
  const roster = { bots: [], byId: {}, secrets: [], secretStore: { mode: 'plaintext', locked: false }, prefs: {} }
  const Section = ({ title, settingId, children }) => react.createElement('section', { 'data-setting': settingId, title }, title, children)
  let tree = render(SecretsPage, { roster, actions, run: p => Promise.resolve(p), Section })
  findAll(tree, n => n.type === 'button' && (n.props.children ?? []).includes('Check status'))[0].props.onClick()
  await tick()
  tree = render(SecretsPage, { roster, actions, run: p => Promise.resolve(p), Section })
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Master password').length, 0)
})

test('SecretRow summary tag follows providerId', async () => {
  const { SecretsPage, react, render, findAll } = await loadSecretCard()
  const actions = { secretProviderStatus: () => Promise.resolve(null) }
  const roster = {
    bots: [], byId: {}, secrets: [{ name: 'BW_TOKEN', kind: 'external', providerId: 'bitwarden', reference: 'bw://item-id/username', scope: 'all', createdAt: 1, updatedAt: 1, externalStatus: 'ready' }],
    secretStore: { mode: 'plaintext', locked: false }, prefs: {},
  }
  const Section = ({ title, settingId, children }) => react.createElement('section', { 'data-setting': settingId, title }, title, children)
  const tree = render(SecretsPage, { roster, actions, run: p => Promise.resolve(p), Section })
  const tags = findAll(tree, n => n.props?.className === 'bt-tag' && (n.props.children ?? []).includes('Bitwarden'))
  assert.ok(tags.length > 0, 'Bitwarden secret summary shows its provider label')
  assert.equal(findAll(tree, n => n.props?.className === 'bt-tag' && (n.props.children ?? []).includes('1Password')).length, 0)
})
