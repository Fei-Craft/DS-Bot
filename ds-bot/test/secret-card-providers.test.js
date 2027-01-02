import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const BASE_CONTENTS = "export { SecretCard, SecretsPage } from './src/client/secret-card.js'"
const LOCALE_CONTENTS = `import './src/client/locales/all.js'\n${BASE_CONTENTS}\nexport { installLocale } from './src/client/i18n.js'`
const bundles = new Map()
const getBundle = (contents = BASE_CONTENTS) => {
  if (!bundles.has(contents)) {
    bundles.set(contents, build({
      stdin: { contents, resolveDir: PLUGIN },
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
    }).then(({ outputFiles }) => outputFiles[0].text))
  }
  return bundles.get(contents)
}

function loadSecretCard({ location, withLocales = false } = {}) {
  return getBundle(withLocales ? LOCALE_CONTENTS : BASE_CONTENTS).then((code) => {
    // Hooks live per component instance (by tree path + component name), so
    // conditionally mounted components such as AddSecret keep their own state.
    const stores = new Map()
    let active = null
    let pendingEffects = []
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
      useEffect: (fn, deps) => {
        const store = active
        const i = store.index++
        const prev = store.slots[i]
        const changed = prev === undefined || deps === undefined || !prev.deps
          || prev.deps.length !== deps.length || deps.some((dep, j) => !Object.is(dep, prev.deps[j]))
        if (prev === undefined) store.slots[i] = { deps, cleanup: undefined }
        else prev.deps = deps
        if (changed) pendingEffects.push({ store, i, fn })
      },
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
    const render = (Component, props) => {
      pendingEffects = []
      const tree = expand(react.createElement(Component, props), 'root')
      const queue = pendingEffects
      pendingEffects = []
      for (const item of queue) {
        const slot = item.store.slots[item.i]
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = item.fn() || undefined
      }
      return tree
    }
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
  configFields: [{ key: 'account', label: 'Account', type: 'text', placeholder: 'my.1password.com', hint: 'Optional 1Password account identifier.' }],
  builtin: true,
})

function makeTestLocale(active) {
  const dicts = new Map()
  return {
    getLocale: () => ({ active, locales: [] }),
    register: (ns, lang, dict) => {
      if (!dicts.has(ns)) dicts.set(ns, {})
      dicts.get(ns)[lang] = dict
      return () => {}
    },
    bind: ns => (key, params) => {
      const text = dicts.get(ns)?.[active]?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
  }
}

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
  assert.deepEqual(plain(calls.set), [{ name: 'TEAM_KEY', purpose: '', reference: 'fakevault://item/field', providerId: 'fakevault', scope: 'all' }])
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

test('read-only local Settings allows provider session controls but not configuration edits', async () => {
  const { SecretsPage, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = makeActions(calls)
  actions.secretProviderUnlock = async (...args) => { calls.unlock = args; return { state: 'ready' } }
  actions.secretProviderLock = async (...args) => { calls.lock = args; return { state: 'locked' } }
  const fakevault = provider('fakevault', {
    supportsUnlock: true,
    supportsLock: true,
    configFields: [{ key: 'endpoint', label: 'Endpoint', type: 'https-url' }],
  })
  const roster = { readOnly: 'Another window owns the team', secrets: [], secretStore: { mode: 'plaintext', providers: [fakevault] } }
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const input = label => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === label)[0]
  assert.equal(input('Endpoint').props.disabled, true)
  assert.equal(input('Unlock key').props.disabled, false)
  input('Unlock key').props.onChange({ target: { value: 'good-secret' } })
  tree = render(SecretsPage, props)
  assert.equal(buttonWithText(tree, 'Unlock').props.disabled, false)
  buttonWithText(tree, 'Unlock').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.deepEqual(calls.unlock, ['fakevault', 'good-secret'])
  assert.equal(buttonWithText(tree, 'Lock').props.disabled, false)
  buttonWithText(tree, 'Lock').props.onClick()
  await tick()
  assert.deepEqual(calls.lock, ['fakevault'])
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
  assert.equal(remote.findAll(tree, n => n.props?.['data-tone'] === 'ready').length, 0, 'a session-capable provider must not show Ready on a non-local window')
  assert.ok(!remote.textOf(tree).includes('Ready'), 'a session-capable provider must not show a Ready label on a non-local window')

  // A genuinely session-less, zero-config provider still shows its quiet Ready row.
  const plainProvider = provider('plainvault', { label: 'PlainVault', configFields: [] })
  const plainRoster = { ...roster, secretStore: { ...roster.secretStore, providers: [plainProvider] } }
  tree = remote.render(remote.SecretsPage, { roster: plainRoster, actions: remoteActions, run: p => Promise.resolve(p), Section })
  assert.equal(remote.findAll(tree, n => n.props?.['data-tone'] === 'ready').length, 1)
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
  assert.deepEqual(plain(calls.set), [{ requestId: 'r-fill', reference: 'labvault://item', providerId: 'labvault', scope: 'all' }])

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

test('a provider without referencePrefix validates trimmed non-empty references without control characters', async () => {
  const noprefix = provider('noprefix', { label: 'NoPrefix', referencePrefix: '', referenceHint: 'item/field' })
  const add = await loadSecretCard()
  const calls = {}
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [noprefix] } }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = add.render(add.SecretsPage, props)
  add.buttonWithText(tree, 'Add a key').props.onClick()
  tree = add.render(add.SecretsPage, props)
  add.buttonWithText(tree, 'NoPrefix').props.onClick()
  tree = add.render(add.SecretsPage, props)
  add.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Key name')[0].props.onChange({ target: { value: 'NP_KEY' } })
  tree = add.render(add.SecretsPage, props)
  const refInput = () => add.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'NoPrefix reference')[0]
  const saveKey = () => add.findAll(tree, n => n.type === 'button' && add.textOf(n).trim() === 'Save key')[0]
  refInput().props.onChange({ target: { value: '   ' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, true)
  refInput().props.onChange({ target: { value: 'item\u0001field' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, true)
  refInput().props.onChange({ target: { value: '  item/field \n' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, false, 'pasted leading/trailing whitespace must trim cleanly like ReferenceEditor')
  saveKey().props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ name: 'NP_KEY', purpose: '', reference: 'item/field', providerId: 'noprefix', scope: 'all' }])

  const edit = await loadSecretCard()
  const editCalls = {}
  const editRoster = {
    bots: [], byId: {}, prefs: {},
    secrets: [{ name: 'NP', kind: 'external', providerId: 'noprefix', reference: 'item/old', providerAvailable: true, externalStatus: 'ready', scope: 'all', createdAt: 1, updatedAt: 1 }],
    secretStore: { mode: 'plaintext', locked: false, providers: [noprefix] },
  }
  const editActions = makeActions(editCalls)
  tree = edit.render(edit.SecretsPage, { roster: editRoster, actions: editActions, run: p => Promise.resolve(p), Section })
  edit.findAll(tree, n => n.type === 'button' && String(n.props.className ?? '').includes('bt-secret-summary'))[0].props.onClick()
  tree = edit.render(edit.SecretsPage, { roster: editRoster, actions: editActions, run: p => Promise.resolve(p), Section })
  const editInput = edit.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'NoPrefix reference')[0]
  assert.equal(editInput.props.value, 'item/old')
  editInput.props.onChange({ target: { value: 'item/new' } })
  tree = edit.render(edit.SecretsPage, { roster: editRoster, actions: editActions, run: p => Promise.resolve(p), Section })
  const editSave = edit.findAll(tree, n => n.type === 'button' && edit.textOf(n).trim() === 'Save')[1]
  assert.equal(edit.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'NoPrefix reference')[0].props.value, 'item/new')
  assert.equal(editSave.props.disabled, false)
  editSave.props.onClick()
  await tick()
  assert.deepEqual(plain(editCalls.set), [{ name: 'NP', reference: 'item/new', providerId: 'noprefix' }])

  const card = await loadSecretCard()
  const cardCalls = {}
  const bot = { id: 'b1', name: 'Chief' }
  const cardActions = { holdCard: () => () => {}, secretSet: payload => { cardCalls.set = payload; return Promise.resolve(true) }, secretCancel: () => Promise.resolve(true) }
  const cardRoster = { bots: [bot], byId: { b1: bot }, secrets: [], secretStore: { providers: [noprefix] } }
  const cardProps = { sessionId: 'b1', bot, request: { id: 'r1', kind: 'fill', name: 'NP_KEY' }, roster: cardRoster, actions: cardActions }
  tree = card.render(card.SecretCard, cardProps)
  card.buttonWithText(tree, 'NoPrefix').props.onClick()
  tree = card.render(card.SecretCard, cardProps)
  card.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'NoPrefix reference')[0].props.onChange({ target: { value: '  item/field  ' } })
  tree = card.render(card.SecretCard, cardProps)
  const submit = card.findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0]
  assert.equal(submit.props.disabled, false, 'SecretCard must accept pasted surrounding whitespace for prefixless providers')
  submit.props.onClick()
  await tick()
  assert.deepEqual(plain(cardCalls.set), { requestId: 'r1', reference: 'item/field', providerId: 'noprefix', scope: 'all' })
})

test('supportsUnlock without a status method shows the unlock field directly', async () => {
  const { SecretsPage, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const nostatus = provider('nostatus', { label: 'NoStatus', supportsUnlock: true, supportsStatus: false, supportsLock: false })
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [nostatus] } }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const unlockInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Unlock key')[0]
  assert.ok(unlockInput())
  unlockInput().props.onChange({ target: { value: 'good-secret' } })
  tree = render(SecretsPage, props)
  buttonWithText(tree, 'Unlock').props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(unlockInput().props.value, '')
  await tick()
  assert.deepEqual(calls.unlock, [['nostatus', 'good-secret']])
})

test('changing provider config resets stale session status and messages', async () => {
  const { SecretsPage, render, findAll, textOf, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = makeActions(calls)
  actions.secretProviderStatus = () => Promise.resolve({ state: 'ready', canUnlock: false })
  const fakevault = provider('fakevault', { label: 'FakeVault', supportsStatus: true, supportsUnlock: true, supportsLock: true, config: { endpoint: 'https://a.example' } })
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [fakevault] } }
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.equal(findAll(tree, n => n.props?.['data-state'] === 'ready').length, 1)

  const nextRoster = {
    ...roster,
    secretStore: { ...roster.secretStore, providers: [{ ...fakevault, config: { endpoint: 'https://b.example' } }] },
  }
  tree = render(SecretsPage, { ...props, roster: nextRoster })
  tree = render(SecretsPage, { ...props, roster: nextRoster })
  assert.equal(findAll(tree, n => n.props?.['data-state']).length, 0)
  assert.equal(findAll(tree, n => textOf(n).includes('Status: ready')).length, 0)
})

test('an earlier provider status cannot overwrite a newer config or stop its current check', async () => {
  const { SecretsPage, render, findAll, buttonWithText } = await loadSecretCard()
  const actions = makeActions({})
  const checks = []
  actions.secretProviderStatus = () => new Promise(resolve => { checks.push(resolve) })
  const fakevault = provider('fakevault', {
    supportsStatus: true,
    config: { endpoint: 'https://a.example' },
    configFields: [{ key: 'endpoint', label: 'Endpoint', type: 'https-url' }],
  })
  const props = { roster: { secrets: [], secretStore: { providers: [fakevault] } }, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const input = findAll(tree, node => node.type === 'input' && node.props['aria-label'] === 'Endpoint')[0]
  input.props.onChange({ target: { value: 'https://b.example' } })
  tree = render(SecretsPage, props)
  assert.equal(buttonWithText(tree, 'Save').props.disabled, false)
  buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.equal(buttonWithText(tree, 'Save').props.disabled, true)

  const nextProps = { ...props, roster: { ...props.roster, secretStore: { providers: [{ ...fakevault, config: { endpoint: 'https://b.example' } }] } } }
  render(SecretsPage, nextProps)
  tree = render(SecretsPage, nextProps)
  buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  checks[0]({ state: 'unlocked' })
  await tick()
  tree = render(SecretsPage, nextProps)
  assert.equal(findAll(tree, node => node.props?.['data-state']).length, 0)
  assert.equal(buttonWithText(tree, 'Checking…').props.disabled, true)
  checks[1]({ state: 'locked' })
  await tick()
  tree = render(SecretsPage, nextProps)
  assert.equal(findAll(tree, node => node.props?.['data-state'] === 'locked').length, 1)
  assert.equal(buttonWithText(tree, 'Check status').props.disabled, false)
})

test('builtin provider config copy is translated while external plugin copy stays raw', async () => {
  const loaded = await loadSecretCard({ withLocales: true })
  const off = loaded.installLocale(makeTestLocale('zh'))
  try {
    const external = provider('extvault', {
      label: 'ExtVault',
      configFields: [{ key: 'account', label: 'Account', type: 'text', hint: 'Plugin hint' }],
    })
    const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider, external] } }
    const tree = loaded.render(loaded.SecretsPage, { roster, actions: makeActions({}), run: p => Promise.resolve(p), Section })
    assert.equal(loaded.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '账户').length, 1)
    assert.equal(loaded.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Account').length, 1)
    const text = loaded.textOf(tree)
    assert.match(text, /可选的 1Password 账号标识。/)
    assert.match(text, /Plugin hint/)
  } finally {
    off()
  }
})

test('SecretCard Replace falls back to Direct value when the saved external provider is unavailable', async () => {
  const { SecretCard, render, findAll, textOf, buttonWithText } = await loadSecretCard()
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
    secrets: [{
      name: 'STALE_EXT',
      kind: 'external',
      providerId: 'fakevault',
      reference: 'fakevault://item/old',
      providerAvailable: false,
      externalStatus: 'unavailable',
      scope: 'all',
      createdAt: 1,
      updatedAt: 1,
    }],
    secretStore: { providers: [builtinProvider] },
  }
  const props = { sessionId: 'b1', bot, request: { id: 'r-unavail', kind: 'allow', name: 'STALE_EXT' }, roster, actions }
  let tree = render(SecretCard, props)
  buttonWithText(tree, 'Replace value').props.onClick()
  tree = render(SecretCard, props)

  assert.equal(buttonWithText(tree, 'Direct value').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'textarea').length, 1)
  assert.equal(textOf(tree).includes('Only a  reference is saved'), false)

  // Switching to an available external provider must not prefill the unavailable provider's reference.
  buttonWithText(tree, '1Password').props.onClick()
  tree = render(SecretCard, props)
  const opInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '1Password reference')[0]
  assert.ok(opInput)
  assert.equal(opInput.props.value, '')

  // Switching back to Direct value allows submitting a replacement cleanly.
  buttonWithText(tree, 'Direct value').props.onClick()
  tree = render(SecretCard, props)
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'fresh-direct-secret' } })
  tree = render(SecretCard, props)
  const submit = findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0]
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ requestId: 'r-unavail', value: 'fresh-direct-secret', scope: 'all' }])
})

test('AddSecret falls back to Direct value when the selected provider unregisters while the form is open', async () => {
  const { SecretsPage, render, findAll, textOf, buttonWithText } = await loadSecretCard()
  const calls = {}
  const initialRoster = {
    bots: [],
    byId: {},
    secrets: [],
    prefs: {},
    secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider, provider('fakevault', { label: 'FakeVault' })] },
  }
  const actions = makeActions(calls)
  const props = { roster: initialRoster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  buttonWithText(tree, 'Add a key').props.onClick()
  tree = render(SecretsPage, props)
  buttonWithText(tree, 'FakeVault').props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'FakeVault reference').length, 1)

  // Plugin unmounts while AddSecret is still open.
  const nextRoster = {
    ...initialRoster,
    secretStore: { ...initialRoster.secretStore, providers: [builtinProvider] },
  }
  tree = render(SecretsPage, { ...props, roster: nextRoster })
  assert.equal(buttonWithText(tree, 'Direct value').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'textarea').length, 1)
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Key name')[0].props.onChange({ target: { value: 'FALLBACK_KEY' } })
  tree = render(SecretsPage, { ...props, roster: nextRoster })
  findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'direct-fallback-value' } })
  tree = render(SecretsPage, { ...props, roster: nextRoster })
  const saveKey = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Save key')[0]
  assert.equal(saveKey.props.disabled, false)
  saveKey.props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ name: 'FALLBACK_KEY', purpose: '', value: 'direct-fallback-value', scope: 'all' }])
})

test('unlock input appears when status returns locked without canUnlock and hides when ready without canUnlock', async () => {
  const { SecretsPage, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = makeActions(calls)
  actions.secretProviderStatus = () => Promise.resolve({ state: 'locked' })
  actions.secretProviderUnlock = (providerId, secret) => {
    calls.unlock = [...(calls.unlock ?? []), [providerId, secret]]
    return Promise.resolve({ state: 'ready' })
  }
  const minimal = provider('minimal', { label: 'Minimal', supportsStatus: true, supportsUnlock: true, supportsLock: true })
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [minimal] } }
  const props = { roster, actions, run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  buttonWithText(tree, 'Check status').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  const keyInput = () => findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Unlock key')[0]
  assert.ok(keyInput(), 'locked status omitting canUnlock must still show Unlock key input')
  keyInput().props.onChange({ target: { value: 'my-pass' } })
  tree = render(SecretsPage, props)
  buttonWithText(tree, 'Unlock').props.onClick()
  await tick()
  tree = render(SecretsPage, props)
  assert.deepEqual(calls.unlock, [['minimal', 'my-pass']])
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Unlock key').length, 0, 'ready status omitting canUnlock must hide Unlock key input')
})

test('prefixed third-party providers allow spaces and long references while op:// stays strict', async () => {
  const bw = provider('bitwarden', { label: 'Bitwarden', referencePrefix: 'bw://', referenceHint: 'bw://vault/item/field' })
  const add = await loadSecretCard()
  const calls = {}
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider, bw] } }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = add.render(add.SecretsPage, props)
  add.buttonWithText(tree, 'Add a key').props.onClick()
  tree = add.render(add.SecretsPage, props)
  add.buttonWithText(tree, 'Bitwarden').props.onClick()
  tree = add.render(add.SecretsPage, props)
  add.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Key name')[0].props.onChange({ target: { value: 'BW_KEY' } })
  tree = add.render(add.SecretsPage, props)
  const refInput = () => add.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Bitwarden reference')[0]
  const saveKey = () => add.findAll(tree, n => n.type === 'button' && add.textOf(n).trim() === 'Save key')[0]

  // Bare prefix and control chars stay rejected.
  refInput().props.onChange({ target: { value: 'bw://' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, true)
  refInput().props.onChange({ target: { value: 'bw://My Vault\u0001Key' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, true)

  // References > 512 chars are allowed for non-1Password third-party providers.
  refInput().props.onChange({ target: { value: `bw://${'a'.repeat(550)}` } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, false)

  // Spaces inside item/vault names work and trim cleanly on save.
  refInput().props.onChange({ target: { value: '  bw://My Vault/API Key/password  ' } })
  tree = add.render(add.SecretsPage, props)
  assert.equal(saveKey().props.disabled, false)
  saveKey().props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), [{ name: 'BW_KEY', purpose: '', reference: 'bw://My Vault/API Key/password', providerId: 'bitwarden', scope: 'all' }])

  // SecretCard also accepts prefixed third-party references containing spaces.
  const card = await loadSecretCard()
  const cardCalls = {}
  const bot = { id: 'b1', name: 'Chief' }
  const cardActions = { holdCard: () => () => {}, secretSet: payload => { cardCalls.set = payload; return Promise.resolve(true) }, secretCancel: () => Promise.resolve(true) }
  const cardRoster = { bots: [bot], byId: { b1: bot }, secrets: [], secretStore: { providers: [builtinProvider, bw] } }
  const cardProps = { sessionId: 'b1', bot, request: { id: 'r-bw', kind: 'fill', name: 'BW_KEY' }, roster: cardRoster, actions: cardActions }
  tree = card.render(card.SecretCard, cardProps)
  card.buttonWithText(tree, 'Bitwarden').props.onClick()
  tree = card.render(card.SecretCard, cardProps)
  card.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === 'Bitwarden reference')[0].props.onChange({ target: { value: 'bw://My Vault/API Key/password' } })
  tree = card.render(card.SecretCard, cardProps)
  const submit = card.findAll(tree, n => n.type === 'button' && n.props.className === 'bt-q-submit')[0]
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await tick()
  assert.deepEqual(plain(cardCalls.set), { requestId: 'r-bw', reference: 'bw://My Vault/API Key/password', providerId: 'bitwarden', scope: 'all' })
})

test('providerBaseline leaves optional enum without default unselected while defaulting required enum and explicit default', async () => {
  const { SecretsPage, render, findAll, textOf } = await loadSecretCard()
  const calls = {}
  const defvault = provider('defvault', {
    label: 'DefaultVault',
    configFields: [
      { key: 'mode', label: 'Mode', type: 'enum', options: [{ value: 'auto', label: 'Auto' }, { value: 'local', label: 'Local' }], default: 'auto' },
      { key: 'tier', label: 'Tier', type: 'enum', options: [{ value: 'cloud', label: 'Cloud' }, { value: 'selfhosted', label: 'Self-hosted' }], required: true },
      { key: 'extra', label: 'Extra', type: 'enum', options: [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }] },
    ],
    config: {},
  })
  const roster = { bots: [], byId: {}, secrets: [], prefs: {}, secretStore: { mode: 'plaintext', locked: false, providers: [defvault] } }
  const props = { roster, actions: makeActions(calls), run: p => Promise.resolve(p), Section }
  let tree = render(SecretsPage, props)
  const btn = label => findAll(tree, n => n.type === 'button' && textOf(n).trim() === label)[0]

  assert.equal(btn('Auto').props['aria-pressed'], true)
  assert.equal(btn('Cloud').props['aria-pressed'], true)
  assert.equal(btn('Alpha').props['aria-pressed'], false, 'optional enum without default must stay unselected')
  assert.equal(btn('Beta').props['aria-pressed'], false)
  assert.equal(btn('Not set').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'Not set').length, 1)
  assert.equal(btn('Save').props.disabled, true)

  btn('Beta').props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(btn('Beta').props['aria-pressed'], true)
  assert.equal(btn('Save').props.disabled, false)
  btn('Save').props.onClick()
  await tick()
  assert.deepEqual(plain(calls.prefs), [{
    secretProviders: { defvault: { mode: 'auto', tier: 'cloud', extra: 'beta' } },
  }])

  defvault.config = { mode: 'auto', tier: 'cloud', extra: 'beta' }
  tree = render(SecretsPage, props)
  tree = render(SecretsPage, props)
  assert.equal(btn('Beta').props['aria-pressed'], true)
  assert.equal(btn('Save').props.disabled, true)
  btn('Not set').props.onClick()
  tree = render(SecretsPage, props)
  assert.equal(btn('Not set').props['aria-pressed'], true)
  btn('Save').props.onClick()
  await tick()
  assert.deepEqual(plain(calls.prefs.at(-1)), {
    secretProviders: { defvault: { mode: 'auto', tier: 'cloud', extra: '' } },
  })
})

test('SecretCard replace request prefills non-1Password plugin providerId and submits expectedKind replace', async () => {
  const { SecretCard, render, findAll, buttonWithText } = await loadSecretCard()
  const calls = {}
  const actions = {
    holdCard: () => () => {},
    secretSet: body => { calls.set = body; return Promise.resolve({ ok: true }) },
    secretAllow: () => Promise.resolve({ ok: true }),
    secretCancel: () => Promise.resolve({ ok: true }),
  }
  const fakevault = provider('fakevault', { label: 'FakeVault', referencePrefix: 'fv://', referenceHint: 'fv://item/field' })
  const roster = {
    bots: [{ id: 'm1', name: 'Chief', avatar: {} }],
    byId: { m1: { id: 'm1', name: 'Chief', avatar: {} } },
    secrets: [{ name: 'API_KEY', kind: 'external', providerId: 'fakevault', reference: 'fv://old/token', scope: 'all', createdAt: 1, updatedAt: 1 }],
    prefs: {},
    secretStore: { mode: 'plaintext', locked: false, providers: [builtinProvider, fakevault] },
  }
  const props = {
    sessionId: 'm1',
    bot: roster.byId.m1,
    request: { id: 'req-replace', name: 'API_KEY', kind: 'replace', delivery: 'vault', status: 'pending', purpose: 'Rotate key' },
    roster,
    actions,
  }
  let tree = render(SecretCard, props)
  const refInput = findAll(tree, n => n.props?.['aria-label'] === 'FakeVault reference')[0]
  assert.ok(refInput, 'replace card must initialize source to the saved plugin provider, not onepassword')
  assert.equal(refInput.props.value, 'fv://old/token')
  refInput.props.onChange({ target: { value: 'fv://new/token' } })
  tree = render(SecretCard, props)
  buttonWithText(tree, 'Update').props.onClick()
  await tick()
  assert.deepEqual(plain(calls.set), {
    requestId: 'req-replace',
    reference: 'fv://new/token',
    providerId: 'fakevault',
    expectedKind: 'replace',
  })
})
