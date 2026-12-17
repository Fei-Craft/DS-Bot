import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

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

function loadSecretCard({ location } = {}) {
  return getBundle().then((code) => {
    // Hooks live per component instance (by tree path + component name), so
    // conditionally mounted components such as AddSecret keep their own state.
    const stores = new Map()
    let active = null
    const react = {
      Fragment: 'fragment',
      createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
      useContext: ctx => ctx.value,
      useMemo: make => make(),
      useCallback: fn => fn,
      createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) } }),
      useState: (initial) => {
        const store = active
        const i = store.index++
        if (!(i in store.slots)) store.slots[i] = typeof initial === 'function' ? initial() : initial
        return [store.slots[i], next => { store.slots[i] = typeof next === 'function' ? next(store.slots[i]) : next }]
      },
      useRef: (initial) => {
        const store = active
        const i = store.index++
        if (!(i in store.slots)) store.slots[i] = { current: initial }
        return store.slots[i]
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
      ...(location === undefined ? {} : { location }),
      require: name => (name === 'react' ? react : {}),
    })
    const expand = (node, path) => {
      if (node === null || node === undefined || node === false || node === true) return node
      if (typeof node !== 'object') return node
      if (Array.isArray(node)) {
        return node.map((child, i) => {
          const key = child && typeof child === 'object' && child.props?.key !== undefined ? `k:${String(child.props.key)}` : String(i)
          return expand(child, `${path}/${key}`)
        })
      }
      if (typeof node.type === 'function') {
        const key = `${path}::${node.type.name || 'Component'}`
        let store = stores.get(key)
        if (store === undefined) { store = { slots: [], index: 0 }; stores.set(key, store) }
        store.index = 0
        const previous = active
        active = store
        let result
        try { result = node.type(node.props) } finally { active = previous }
        return expand(result, path)
      }
      return { ...node, props: { ...(node.props ?? {}), children: expand(node.props?.children, path) } }
    }
    const render = (Component, props) => expand(react.createElement(Component, props), 'root')
    const findAll = (node, pred, out = []) => {
      if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
      if (!node || typeof node !== 'object') return out
      if (pred(node)) out.push(node)
      for (const child of node.props?.children ?? []) findAll(child, pred, out)
      return out
    }
    const textOf = (node) => {
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(textOf).join('')
      if (!node || typeof node !== 'object') return ''
      return textOf(node.props?.children ?? [])
    }
    const buttonWithText = (tree, text) => findAll(tree, n => n.type === 'button' && textOf(n).trim() === text)[0]
    return { ...mod.exports, react, render, findAll, textOf, buttonWithText }
  })
}

const plain = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))

const provider = (kind, overrides = {}) => ({
  kind,
  label: kind,
  referencePrefix: `${kind}://`,
  referenceHint: `${kind}://item/field`,
  configFields: [],
  supportsUnlock: false,
  supportsLock: false,
  supportsStatus: false,
  supportsTransient: false,
  builtin: false,
  config: {},
  ...overrides,
})

const builtinProvider = provider('onepassword', {
  label: '1Password',
  referencePrefix: 'op://',
  referenceHint: 'op://vault/item/field',
  configFields: [{ key: 'account', label: 'Account', type: 'text', placeholder: 'my.1password.com' }],
  builtin: true,
})

const makeActions = (calls = {}) => ({
  secretSet: payload => { calls.set = [...(calls.set ?? []), payload]; return Promise.resolve(true) },
  secretUpdate: () => Promise.resolve(true),
  secretDelete: () => Promise.resolve(true),
  secretEncrypt: () => Promise.resolve(true),
  setPrefs: patch => { calls.prefs = [...(calls.prefs ?? []), patch]; return Promise.resolve(true) },
  secretProviderStatus: providerId => { calls.status = [...(calls.status ?? []), providerId]; return Promise.resolve(calls.statusResult ?? { state: 'locked', canUnlock: false }) },
  secretProviderUnlock: (providerId, secret) => { calls.unlock = [...(calls.unlock ?? []), [providerId, secret]]; return Promise.resolve(calls.unlockResult ?? { state: 'ready', canUnlock: false }) },
  secretProviderLock: providerId => { calls.lock = [...(calls.lock ?? []), providerId]; return Promise.resolve(calls.lockResult ?? { state: 'locked', canUnlock: true }) },
})

const Section = ({ title, action, children }) => ({ type: 'section', props: { children: [title, action, children] } })

test('SecretsPage renders every provider from secretStore.providers and validates references by prefix', async () => {
  const { SecretsPage, render, findAll, textOf, buttonWithText } = await loadSecretCard()
  const calls = {}
  const roster = {
    bots: [],
    byId: {},
    secrets: [],
    prefs: {},
    secretStore: {
      mode: 'plaintext',
      locked: false,
      providers: [builtinProvider, provider('fakevault', { label: 'FakeVault' }), provider('labvault', { label: 'Lab Vault' })],
    },
  }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }

  let tree = render(SecretsPage, props)
  const addButton = buttonWithText(tree, 'Add a key')
  assert.ok(addButton)
  addButton.props.onClick()
  tree = render(SecretsPage, props)

  for (const label of ['Direct value', '1Password', 'FakeVault', 'Lab Vault']) {
    assert.ok(buttonWithText(tree, label), `source option ${label} must be rendered from metadata`)
  }
  buttonWithText(tree, 'FakeVault').props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'FakeVault reference').length, 1)

  const nameInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Key name')[0]
  nameInput.props.onChange({ target: { value: 'team_key' } })
  tree = render(SecretsPage, props)
  const refInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'FakeVault reference')[0]
  const saveButton = () => findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Save key')[0]

  // A reference from another provider's prefix is rejected before the host sees it.
  refInput().props.onChange({ target: { value: 'op://Vault/Item/field' } })
  tree = render(SecretsPage, props)
  assert.equal(saveButton().props.disabled, true)

  refInput().props.onChange({ target: { value: 'fakevault://item/field' } })
  tree = render(SecretsPage, props)
  assert.equal(saveButton().props.disabled, false)
  saveButton().props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ name: 'TEAM_KEY', purpose: '', reference: 'fakevault://item/field', scope: 'all' }])
})

test('provider configFields render text, https-url and enum controls and save through setPrefs', async () => {
  const { SecretsPage, render, findAll, textOf } = await loadSecretCard()
  const calls = {}
  const fakevault = provider('fakevault', {
    label: 'FakeVault',
    configFields: [
      { key: 'endpoint', label: 'Endpoint', type: 'https-url', placeholder: 'https://vault.example.com', required: true },
      { key: 'mode', label: 'Mode', type: 'enum', options: [{ value: 'auto', label: 'Auto' }, { value: 'local', label: 'Local' }], default: 'auto' },
      { key: 'note', label: 'Note', type: 'text', hint: 'Optional note.' },
    ],
    config: { endpoint: 'https://old.example.com', mode: 'local', note: 'old' },
  })
  const roster = {
    bots: [],
    byId: {},
    secrets: [],
    prefs: {},
    secretStore: { mode: 'plaintext', locked: false, providers: [fakevault] },
  }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)

  const endpoint = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Endpoint')[0]
  const note = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Note')[0]
  assert.equal(endpoint().props.value, 'https://old.example.com')
  assert.equal(endpoint().props.type, 'url')
  assert.equal(note().props.value, 'old')
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Local')[0].props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Auto')[0].props['aria-pressed'], false)

  findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Auto')[0].props.onClick()
  tree = render(SecretsPage, props)
  endpoint().props.onChange({ target: { value: 'https://new.example.com' } })
  tree = render(SecretsPage, props)
  note().props.onChange({ target: { value: 'team' } })
  tree = render(SecretsPage, props)
  const save = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Save')[0]
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await tick()
  assert.deepEqual(plain(calls.prefs), [{
    secretProviders: { fakevault: { endpoint: 'https://new.example.com', mode: 'auto', note: 'team' } },
  }])
})

test('unlock input appears only with supportsUnlock, canUnlock and a local window, and clears on submit', async () => {
  const { SecretsPage, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  let releaseUnlock
  const actions = makeActions(calls)
  actions.secretProviderStatus = (providerId) => {
    calls.status = [...(calls.status ?? []), providerId]
    return Promise.resolve({ state: 'locked', canUnlock: true })
  }
  actions.secretProviderUnlock = (providerId, secret) => {
    calls.unlock = [...(calls.unlock ?? []), [providerId, secret]]
    return new Promise(resolve => { releaseUnlock = resolve })
  }
  const fakevault = provider('fakevault', { label: 'FakeVault', supportsStatus: true, supportsUnlock: true, supportsLock: true })
  const roster = {
    bots: [],
    byId: {},
    secrets: [],
    prefs: {},
    secretStore: { mode: 'plaintext', locked: false, providers: [fakevault] },
  }
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)

  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Unlock key').length, 0)
  buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.deepEqual(calls.status, ['fakevault'])
  const keyInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Unlock key')[0]
  assert.ok(keyInput(), 'locked provider with canUnlock true shows the unlock key field')
  keyInput().props.onChange({ target: { value: 'good-secret' } })
  tree = render(SecretsPage, props)
  assert.equal(keyInput().props.value, 'good-secret')
  buttonWithText(tree, 'Unlock').props.onClick()
  // The value leaves the field as soon as it is submitted, before the driver answers.
  tree = render(SecretsPage, props)
  assert.equal(keyInput().props.value, '')
  await tick()
  assert.deepEqual(calls.unlock, [['fakevault', 'good-secret']])
  releaseUnlock({ state: 'ready', canUnlock: false })
  await tick()
  tree = render(SecretsPage, props)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Unlock key').length, 0)
  assert.ok(buttonWithText(tree, 'Lock'))
})

test('canUnlock false or a non-local window keeps the unlock key field hidden', async () => {
  const local = await loadSecretCard()
  const calls = {}
  const actions = makeActions(calls)
  actions.secretProviderStatus = () => Promise.resolve({ state: 'locked', canUnlock: false })
  const locked = provider('fakevault', { label: 'FakeVault', supportsStatus: true, supportsUnlock: true })
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [locked] } }
  let tree = local.render(local.SecretsPage, { roster, actions, run: p => Promise.resolve(p), Section })
  local.buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  tree = local.render(local.SecretsPage, { roster, actions, run: p => Promise.resolve(p), Section })
  assert.equal(local.findAll(tree, n => n.props?.['aria-label'] === 'Unlock key').length, 0)

  const remote = await loadSecretCard({ location: { protocol: 'https:', hostname: 'remote.example' } })
  const remoteCalls = {}
  const remoteActions = makeActions(remoteCalls)
  remoteActions.secretProviderStatus = () => Promise.resolve({ state: 'locked', canUnlock: true })
  tree = remote.render(remote.SecretsPage, { roster, actions: remoteActions, run: p => Promise.resolve(p), Section })
  assert.equal(remote.findAll(tree, n => n.type === 'button' && remote.textOf(n).trim() === 'Check status').length, 0)
  assert.equal(remote.findAll(tree, n => n.props?.['aria-label'] === 'Unlock key').length, 0)
})

test('disabling a provider removes its source option and marks old references unavailable', async () => {
  const first = await loadSecretCard()
  const calls = {}
  const roster = {
    bots: [],
    byId: {},
    secrets: [],
    prefs: {},
    secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider, provider('fakevault', { label: 'FakeVault' })] },
  }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = first.render(first.SecretsPage, props)
  first.buttonWithText(tree, 'Add a key').props.onClick()
  tree = first.render(first.SecretsPage, props)
  assert.ok(first.buttonWithText(tree, 'FakeVault'))

  const second = await loadSecretCard()
  const nextRoster = {
    ...roster,
    secrets: [{ name: 'OLD_KEY', kind: 'external', providerId: 'fakevault', reference: 'fakevault://item/field', providerAvailable: false, externalStatus: 'unavailable', scope: 'all', createdAt: 1, updatedAt: 1 }],
    secretStore: { ...roster.secretStore, providers: [builtinProvider] },
  }
  tree = second.render(second.SecretsPage, { ...props, roster: nextRoster, actions: makeActions({}) })
  assert.equal(second.findAll(tree, n => n.props?.['aria-label'] === 'FakeVault reference').length, 0)
  assert.equal(second.buttonWithText(tree, 'FakeVault'), undefined)
  assert.equal(second.findAll(tree, n => second.textOf(n).trim() === 'Unavailable').length >= 1, true)
  second.findAll(tree, n => n.type === 'button' && String(n.props.className ?? '').includes('bt-secret-summary'))[0].props.onClick()
  tree = second.render(second.SecretsPage, { ...props, roster: nextRoster, actions: makeActions({}) })
  assert.equal(second.findAll(tree, n => second.textOf(n).includes('This provider is unavailable. The saved reference is kept.')).length >= 1, true)
  second.buttonWithText(tree, 'Add a key').props.onClick()
  tree = second.render(second.SecretsPage, { ...props, roster: nextRoster, actions: makeActions({}) })
  assert.equal(second.buttonWithText(tree, 'FakeVault'), undefined, 'a disabled provider disappears from the source switch immediately')
  assert.ok(second.buttonWithText(tree, '1Password'))
})

test('SecretCard request cards switch between every registered provider and prefill an external reference', async () => {
  const { SecretCard, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = {
    holdCard: () => () => {},
    secretSet: payload => { calls.set = [...(calls.set ?? []), payload]; return Promise.resolve(true) },
    secretCancel: () => Promise.resolve(true),
    secretAllow: () => Promise.resolve(true),
  }
  const bot = { id: 'b1', name: 'Chief' }
  const roster = {
    bots: [bot],
    byId: { b1: bot },
    secrets: [{ name: 'OLD', kind: 'external', providerId: 'fakevault', reference: 'fakevault://item/old', providerAvailable: true, externalStatus: 'ready', scope: 'all', createdAt: 1, updatedAt: 1 }],
    secretStore: { providers: [builtinProvider, provider('fakevault', { label: 'FakeVault' }), provider('labvault', { label: 'Lab Vault' })] },
  }
  const props = { sessionId: 'b1', bot, request: { id: 'r-fill', kind: 'fill', name: 'API_KEY' }, roster, actions }
  let tree = render(SecretCard, props)
  for (const label of ['Direct value', '1Password', 'FakeVault', 'Lab Vault']) {
    assert.ok(buttonWithText(tree, label), `request card source option ${label} must come from provider metadata`)
  }
  buttonWithText(tree, 'Lab Vault').props.onClick()
  tree = render(SecretCard, props)
  const refInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Lab Vault reference')[0]
  assert.ok(refInput())
  refInput().props.onChange({ target: { value: 'labvault://item' } })
  tree = render(SecretCard, props)
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0].props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ requestId: 'r-fill', reference: 'labvault://item', scope: 'all' }])

  const allow = await loadSecretCard()
  const allowTree = allow.render(allow.SecretCard, { ...props, actions: { ...actions }, request: { id: 'r-allow', kind: 'allow', name: 'OLD' } })
  allow.buttonWithText(allowTree, 'Replace value').props.onClick()
  const allowNext = allow.render(allow.SecretCard, { ...props, actions: { ...actions }, request: { id: 'r-allow', kind: 'allow', name: 'OLD' } })
  assert.equal(allow.findAll(allowNext, n => n.type === 'input' && n.props['aria-label'] === 'FakeVault reference')[0].props.value, 'fakevault://item/old')
})

test('vault, ref and file request cards keep their existing flows and op:// keeps strict validation', async () => {
  const { SecretCard, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = {
    holdCard: () => () => {},
    secretSet: payload => { calls.set = [...(calls.set ?? []), payload]; return Promise.resolve(true) },
    secretCancel: () => Promise.resolve(true),
    secretAllow: () => Promise.resolve(true),
  }
  const bot = { id: 'b1', name: 'Chief' }
  const roster = { secrets: [], bots: [bot], byId: { b1: bot }, secretStore: { providers: [builtinProvider, provider('fakevault', { label: 'FakeVault' })] } }

  const vaultProps = { sessionId: 'b1', bot, request: { id: 'r1', kind: 'fill', name: 'DIRECT' }, roster, actions }
  let tree = render(SecretCard, vaultProps)
  const area = findAll(tree, n => n.type === 'textarea')[0]
  area.props.onChange({ target: { value: 'direct-value' } })
  tree = render(SecretCard, vaultProps)
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0].props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ requestId: 'r1', value: 'direct-value', scope: 'all' }])

  calls.set = []
  const refProps = { sessionId: 'b1', bot, request: { id: 'r2', kind: 'fill', name: 'ONCE', delivery: 'ref' }, roster, actions }
  tree = render(SecretCard, refProps)
  assert.ok(buttonWithText(tree, 'Provide once'))
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'once-value' } })
  tree = render(SecretCard, refProps)
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0].props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ requestId: 'r2', value: 'once-value' }])

  calls.set = []
  const fileProps = { sessionId: 'b1', bot, request: { id: 'r3', kind: 'fill', name: 'CERT', delivery: 'file' }, roster, actions }
  tree = render(SecretCard, fileProps)
  assert.ok(buttonWithText(tree, 'Save to file'))
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'file-value' } })
  tree = render(SecretCard, fileProps)
  findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0].props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ requestId: 'r3', value: 'file-value' }])

  // 1Password stays available and its op:// syntax stays strict.
  const page = await loadSecretCard()
  const pageActions = makeActions(calls)
  const pageRoster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider] } }
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  page.buttonWithText(tree, 'Add a key').props.onClick()
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  page.buttonWithText(tree, '1Password').props.onClick()
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  page.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Key name')[0].props.onChange({ target: { value: 'OP_KEY' } })
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  const opInput = () => page.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0]
  const saveKey = () => page.findAll(tree, n => n.type === 'button' && page.textOf(n).trim() === 'Save key')[0]
  opInput().props.onChange({ target: { value: 'op://Vault/Item' } })
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  assert.equal(saveKey().props.disabled, true)
  opInput().props.onChange({ target: { value: 'op://Vault/Item/field' } })
  tree = page.render(page.SecretsPage, { roster: pageRoster, actions: pageActions, run: p => Promise.resolve(p), Section })
  assert.equal(saveKey().props.disabled, false)
})
