import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: join(repoRoot, 'ds-bot') },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

const bundleCode = await loadBundle("export { PhonePage } from './src/client/phone-page.js'")

const BUILTIN_PROVIDERS = [
  {
    type: 'builtin:direct-lan',
    name: 'Local network (LAN)',
    defaultScope: 'lan',
    defaultPriority: 10,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    builtin: true,
    fields: [
      {
        key: 'bindMode',
        label: 'Address mode',
        type: 'select',
        default: 'auto',
        options: [
          ['auto', 'Automatic (private LAN IP)'],
          ['manual', 'Manual private IP'],
        ],
      },
      { key: 'bindIp', label: 'Private IP address', type: 'text', default: '', placeholder: '192.168.1.42' },
      { key: 'port', label: 'Port', type: 'number', default: 8789, advanced: true },
    ],
  },
  {
    type: 'builtin:tailscale',
    name: 'Tailscale',
    defaultScope: 'vpn',
    defaultPriority: 20,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    builtin: true,
    fields: [
      { key: 'useServe', label: 'Tailscale HTTPS (Serve)', type: 'boolean', default: true },
      { key: 'servePort', label: 'HTTPS port', type: 'number', default: 8443 },
      { key: 'localPort', label: 'Local port', type: 'number', default: 0, advanced: true },
      { key: 'publicUrl', label: 'Public address override', type: 'url', default: '', advanced: true },
    ],
  },
  {
    type: 'builtin:ssh',
    name: 'SSH tunnel',
    defaultScope: 'loopback',
    defaultPriority: 30,
    supportsWebRemote: false,
    usesCloudAuth: false,
    multiInstance: false,
    builtin: true,
    fields: [
      { key: 'managed', label: 'Managed reverse tunnel', type: 'boolean', default: false },
      { key: 'target', label: 'SSH target', type: 'text', default: '', placeholder: 'user@server' },
      { key: 'sshPort', label: 'SSH port', type: 'number', default: 22, advanced: true },
      { key: 'identityFile', label: 'Identity file', type: 'text', default: '', advanced: true },
      {
        key: 'remoteBind',
        label: 'Remote bind',
        type: 'select',
        default: '127.0.0.1',
        options: [
          ['127.0.0.1', 'Loopback (127.0.0.1)'],
          ['0.0.0.0', 'All interfaces (0.0.0.0)'],
        ],
        advanced: true,
      },
      { key: 'remotePort', label: 'Remote port', type: 'number', default: 8787, advanced: true },
      { key: 'localPort', label: 'Local port', type: 'number', default: 8789, advanced: true },
      { key: 'publicUrl', label: 'Public address', type: 'url', default: '' },
    ],
  },
  {
    type: 'builtin:custom-relay',
    name: 'Custom relay',
    defaultScope: 'wan',
    defaultPriority: 40,
    supportsWebRemote: true,
    usesCloudAuth: false,
    multiInstance: true,
    builtin: true,
    fields: [
      { key: 'server', label: 'Relay Server URL', type: 'url', required: true, default: '', placeholder: 'wss://relay.example.com/v1/link' },
    ],
  },
  {
    type: 'builtin:official-relay',
    name: 'Official relay',
    defaultScope: 'wan',
    defaultPriority: 50,
    supportsWebRemote: true,
    usesCloudAuth: true,
    multiInstance: false,
    builtin: true,
    fields: [],
  },
]

const PLUGIN_PROVIDER = {
  type: 'plugin:cloudflared',
  name: 'Cloudflare Tunnel',
  defaultScope: 'wan',
  defaultPriority: 35,
  supportsWebRemote: false,
  usesCloudAuth: false,
  multiInstance: true,
  builtin: false,
  pluginId: 'ds-bot-channel-cloudflared',
  fields: [
    { key: 'hostname', label: 'Tunnel hostname', type: 'text', required: true, placeholder: 'dsbot.example.com' },
    { key: 'token', label: 'Tunnel token', type: 'secret', secret: true, required: true },
    { key: 'port', label: 'Local port', type: 'number', default: 8789, advanced: true },
  ],
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const listeners = new Map()
  const fakeBody = { nodeType: 1, contains: () => false }
  globalThis.document = {
    body: fakeBody,
    scrollingElement: fakeBody,
    activeElement: null,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(cb)
    },
    removeEventListener(type, cb) { listeners.get(type)?.delete(cb) },
  }
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(cb)
    },
    removeEventListener(type, cb) { listeners.get(type)?.delete(cb) },
  }
  return Promise.resolve().then(fn).finally(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  })
}

function mountPhonePage({ phone, roster: extraRoster = {}, actions: extraActions = {} } = {}) {
  const states = new Map()
  const effects = new Map()
  const memos = new Map()
  let path = ''
  let idx = 0
  let idSeq = 0

  const slot = () => `${path}#${idx++}`
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity),
      }
    },
    useId() {
      const k = slot()
      if (!states.has(k)) states.set(k, `:r${++idSeq}:`)
      return states.get(k)
    },
    useState(init) {
      const k = slot()
      if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init)
      return [states.get(k), next => states.set(k, typeof next === 'function' ? next(states.get(k)) : next)]
    },
    useEffect(fn, deps) {
      const k = slot()
      const prev = effects.get(k)
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects.set(k, { deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    },
    useCallback(fn, deps) {
      const k = slot()
      const prev = memos.get(k)
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      memos.set(k, { deps, value: fn })
      return fn
    },
    useMemo(fn, deps) {
      const k = slot()
      const prev = memos.get(k)
      if (prev && sameDeps(prev.deps, deps)) return prev.value
      const value = fn()
      memos.set(k, { deps, value })
      return value
    },
    useRef(init) {
      const k = slot()
      if (!states.has(k)) states.set(k, { current: init })
      return states.get(k)
    },
    useLayoutEffect(fn, deps) { return React.useEffect(fn, deps) },
  }

  function render(node, prefix = 'r') {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${prefix}.${i}`))
    if (node.type === React.Fragment) {
      return { ...node, children: (node.children ?? []).map((child, i) => render(child, `${prefix}.${child?.props?.key ?? i}`)).filter(c => c !== null) }
    }
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevIdx = idx
      path = prefix
      idx = 0
      const out = node.type({ ...node.props, children: node.children })
      path = prevPath
      idx = prevIdx
      return render(out, `${prefix}>`)
    }
    // Attach synthetic bounding rect for button refs used by useAnchoredMenu / SelectMenu.
    if (typeof node.props?.ref === 'object' && node.props.ref !== null && node.props.ref.current === null) {
      node.props.ref.current = {
        getBoundingClientRect: () => ({ left: 100, right: 240, top: 200, bottom: 232, width: 140, height: 32 }),
        contains: () => false,
        focus: () => {},
      }
    }
    return { ...node, children: (node.children ?? []).map((child, i) => render(child, `${prefix}.${child?.props?.key ?? i}`)).filter(c => c !== null) }
  }

  const mod = { exports: {} }
  new Function('module', 'exports', 'require', bundleCode)(mod, mod.exports, (id) => {
    if (id === 'react-dom') return { createPortal: el => el }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
    return React
  })
  const { PhonePage } = mod.exports

  const calls = []
  let currentPhone = phone
  const actions = {
    phoneSet: patch => { calls.push(['set', patch]); return Promise.resolve() },
    phonePair: () => { calls.push(['pair']); return Promise.resolve() },
    phonePairCancel: () => { calls.push(['pair-cancel']); return Promise.resolve() },
    phoneRemove: id => { calls.push(['remove-device', id]); return Promise.resolve() },
    phoneProbe: () => { calls.push(['probe']); return Promise.resolve() },
    phoneChannelAdd: payload => { calls.push(['channel-add', payload]); return Promise.resolve(currentPhone) },
    phoneChannelUpdate: (id, patch) => { calls.push(['channel-update', id, patch]); return Promise.resolve(currentPhone) },
    phoneChannelRemove: id => { calls.push(['channel-remove', id]); return Promise.resolve(currentPhone) },
    phoneChannelReorder: ids => { calls.push(['channel-reorder', ids]); return Promise.resolve(currentPhone) },
    phoneChannelTest: id => { calls.push(['channel-test', id]); return Promise.resolve({ ok: true, latencyMs: 18 }) },
    openSettings: (page, id) => { calls.push(['open-settings', page, id ?? null]) },
    ...extraActions,
  }

  const setPhone = (next) => { currentPhone = next }
  const draw = () => render(React.createElement(PhonePage, {
    roster: { ...extraRoster, phone: currentPhone },
    actions,
  }))
  const unmount = () => {
    for (const effect of effects.values()) effect.cleanup?.()
  }
  return { draw, setPhone, unmount, calls }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const flush = () => new Promise(r => setImmediate(r))

test('PhonePage renders ordered channel list, all status badges, reorder controls, and enable/disable toggles', async () => {
  await withFakeDom(async () => {
    const phone = {
      on: true,
      status: 'online',
      server: 'wss://relay.dsbot.app/v1/link',
      availableProviders: [...BUILTIN_PROVIDERS, PLUGIN_PROVIDER],
      channels: [
        {
          id: 'direct-lan',
          type: 'builtin:direct-lan',
          label: 'Local network (LAN)',
          enabled: true,
          priority: 10,
          config: { bindMode: 'auto', bindIp: '', port: 8789 },
          status: 'online',
          endpoints: [{ id: 'direct-lan', scope: 'lan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } }],
          supportsWebRemote: false,
        },
        {
          id: 'tailscale',
          type: 'builtin:tailscale',
          label: 'Tailscale',
          enabled: true,
          priority: 20,
          config: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
          status: 'connecting',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'cf-1',
          type: 'plugin:cloudflared',
          label: 'Cloudflare Tunnel',
          enabled: true,
          priority: 30,
          config: { hostname: 'dsbot.example.com' },
          secretStatus: { token: 'vault-locked' },
          status: 'vault-locked',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'missing-plugin',
          type: 'plugin:removed-tunnel',
          label: 'Legacy Tunnel',
          enabled: true,
          priority: 40,
          config: {},
          status: 'unavailable',
          error: 'Channel provider is unavailable',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'broken-ch',
          type: 'builtin:custom-relay',
          label: 'Broken Relay',
          enabled: true,
          priority: 50,
          config: { server: 'wss://broken.example/v1/link' },
          status: 'error',
          error: 'Connection refused',
          endpoints: [],
          supportsWebRemote: true,
        },
        {
          id: 'official-relay',
          type: 'builtin:official-relay',
          label: 'Official relay',
          enabled: false,
          priority: 60,
          config: {},
          status: 'offline',
          endpoints: [],
          supportsWebRemote: true,
        },
      ],
      phones: [],
      pairing: null,
    }

    const { draw, unmount, calls } = mountPhonePage({ phone })
    try {
      const tree = draw()
      const rows = findAll(tree, n => n.props?.className === 'bt-phone-ch')
      assert.deepEqual(rows.map(r => r.props['data-channel-id']), [
        'direct-lan', 'tailscale', 'cf-1', 'missing-plugin', 'broken-ch', 'official-relay',
      ])

      // Verify every required status badge renders distinctly.
      const badges = findAll(tree, n => String(n.props?.className ?? '').includes('bt-phone-status')).map(textOf)
      assert.deepEqual(badges, [
        'Online',
        'Connecting',
        'Vault locked',
        'Plugin unavailable',
        'Error',
        'Offline',
      ])

      // First row's Move up is disabled; Move down reorders index 0 -> 1.
      const lanUp = findAll(rows[0], n => n.type === 'button' && n.props?.['aria-label'] === 'Move Local network (LAN) up')[0]
      const lanDown = findAll(rows[0], n => n.type === 'button' && n.props?.['aria-label'] === 'Move Local network (LAN) down')[0]
      assert.equal(lanUp.props.disabled, true)
      assert.equal(lanDown.props.disabled, false)
      lanDown.props.onClick()
      assert.deepEqual(calls.find(c => c[0] === 'channel-reorder'), [
        'channel-reorder',
        ['tailscale', 'direct-lan', 'cf-1', 'missing-plugin', 'broken-ch', 'official-relay'],
      ])

      // Last row's Move down is disabled; Move up moves it up one slot.
      const lastUp = findAll(rows[5], n => n.type === 'button' && n.props?.['aria-label'] === 'Move Official relay up')[0]
      const lastDown = findAll(rows[5], n => n.type === 'button' && n.props?.['aria-label'] === 'Move Official relay down')[0]
      assert.equal(lastDown.props.disabled, true)
      assert.equal(lastUp.props.disabled, false)

      // Toggle switch on Cloudflare Tunnel calls phoneChannelUpdate(id, { enabled: false }).
      const cfSwitch = findAll(rows[2], n => n.type === 'button' && n.props?.role === 'switch')[0]
      assert.equal(cfSwitch.props['aria-checked'], true)
      cfSwitch.props.onClick()
      assert.deepEqual(calls.find(c => c[0] === 'channel-update'), ['channel-update', 'cf-1', { enabled: false }])
    } finally {
      unmount()
    }
  })
})

test('PhonePage expands declarative fields (secret MaskedInput, select SelectMenu, boolean Switch, Test, Remove Dialog, vault-locked & unavailable cues)', async () => {
  await withFakeDom(async () => {
    const phone = {
      on: true,
      status: 'online',
      server: 'wss://dsbot.example.com/v1/link',
      availableProviders: [...BUILTIN_PROVIDERS, PLUGIN_PROVIDER],
      channels: [
        {
          id: 'cf-1',
          type: 'plugin:cloudflared',
          label: 'Cloudflare Tunnel',
          enabled: true,
          priority: 10,
          config: { hostname: 'dsbot.example.com', port: 8789 },
          secretStatus: { token: 'set' },
          status: 'online',
          endpoints: [{ id: 'cf-1', scope: 'wan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'wss://dsbot.example.com/v1/link' } }],
          supportsWebRemote: false,
        },
        {
          id: 'cf-locked',
          type: 'plugin:cloudflared',
          label: 'Locked Tunnel',
          enabled: true,
          priority: 20,
          config: { hostname: 'locked.example.com', port: 8789 },
          secretStatus: { token: 'vault-locked' },
          status: 'vault-locked',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'gone-plugin',
          type: 'plugin:gone',
          label: 'Gone Plugin Channel',
          enabled: true,
          priority: 30,
          config: {},
          status: 'unavailable',
          error: 'Channel provider is unavailable',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'lan-1',
          type: 'builtin:direct-lan',
          label: 'Local network (LAN)',
          enabled: true,
          priority: 40,
          config: { bindMode: 'auto', bindIp: '', port: 8789 },
          status: 'online',
          endpoints: [{ id: 'lan-1', scope: 'lan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } }],
          supportsWebRemote: false,
        },
      ],
      phones: [],
      pairing: null,
    }

    const { draw, unmount, calls } = mountPhonePage({ phone })
    try {
      let tree = draw()

      // 1. Expand Cloudflare Tunnel -> declarative text input + secret MaskedInput + Test + Save + Remove confirm dialog.
      const cfRow = findAll(tree, n => n.props?.['data-channel-id'] === 'cf-1')[0]
      findAll(cfRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()

      const expandedCf = findAll(tree, n => n.props?.['data-channel-id'] === 'cf-1')[0]
      const hostInput = findAll(expandedCf, n => n.type === 'input' && n.props?.['aria-label'] === 'Tunnel hostname')[0]
      assert.ok(hostInput)
      assert.equal(hostInput.props.value, 'dsbot.example.com')

      const secretInput = findAll(expandedCf, n => n.type === 'input' && n.props?.className === 'bt-secret-input' && n.props?.['aria-label'] === 'Tunnel token')[0]
      assert.ok(secretInput, 'secret field must render canonical MaskedInput (.bt-secret-input)')
      assert.equal(secretInput.props.value, '')
      assert.match(textOf(expandedCf), /Saved in Secrets vault/)

      // Edit hostname + token and Save -> calls phoneChannelUpdate with config & secrets separated.
      hostInput.props.onChange({ target: { value: 'edge.example.com' } })
      secretInput.props.onChange({ target: { value: 'new-secret-tok' } })
      tree = draw()
      const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
      assert.equal(saveBtn.props.disabled, false)
      saveBtn.props.onClick()
      await flush()
      assert.deepEqual(calls.find(c => c[0] === 'channel-update'), [
        'channel-update',
        'cf-1',
        { config: { hostname: 'edge.example.com', port: 8789 }, secrets: { token: 'new-secret-tok' } },
      ])

      // Per-channel Test calls phoneChannelTest and displays reachable latency.
      const testBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Test')[0]
      testBtn.props.onClick()
      await flush()
      tree = draw()
      assert.deepEqual(calls.find(c => c[0] === 'channel-test'), [
        'channel-test',
        { id: 'cf-1', config: { hostname: 'edge.example.com', port: 8789 } },
      ])
      assert.match(textOf(tree), /Reachable \(18 ms\)/)

      // Per-channel Remove opens canonical confirm Dialog warning about stored secrets before deleting.
      const removeBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Remove')[0]
      removeBtn.props.onClick()
      tree = draw()
      const confirmDialog = findAll(tree, n => n.props?.role === 'alertdialog')[0]
      assert.ok(confirmDialog, 'Remove opens confirm alertdialog')
      assert.match(textOf(confirmDialog), /Remove Cloudflare Tunnel\?/)
      assert.match(textOf(confirmDialog), /deletes its stored secrets from the Secrets vault/)
      assert.equal(calls.filter(c => c[0] === 'channel-remove').length, 0)
      findAll(confirmDialog, n => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
      await flush()
      assert.deepEqual(calls.find(c => c[0] === 'channel-remove'), ['channel-remove', 'cf-1'])

      // 2. Expand vault-locked channel -> shows Open Secrets action and disables MaskedInput.
      tree = draw()
      const lockedRow = findAll(tree, n => n.props?.['data-channel-id'] === 'cf-locked')[0]
      findAll(lockedRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expandedLocked = findAll(tree, n => n.props?.['data-channel-id'] === 'cf-locked')[0]
      const lockedSecret = findAll(expandedLocked, n => n.type === 'input' && n.props?.className === 'bt-secret-input')[0]
      assert.equal(lockedSecret.props.disabled, true)
      findAll(expandedLocked, n => n.type === 'button' && textOf(n) === 'Open Secrets')[0].props.onClick()
      assert.deepEqual(calls.at(-1), ['open-settings', 'secrets', null])

      // 3. Expand unavailable plugin channel -> shows Open Plugins action jumping to connect category and disables Test.
      const goneRow = findAll(tree, n => n.props?.['data-channel-id'] === 'gone-plugin')[0]
      findAll(goneRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expandedGone = findAll(tree, n => n.props?.['data-channel-id'] === 'gone-plugin')[0]
      assert.equal(findAll(expandedGone, n => n.type === 'button' && textOf(n) === 'Test')[0].props.disabled, true)
      findAll(expandedGone, n => n.type === 'button' && textOf(n) === 'Open Plugins')[0].props.onClick()
      assert.deepEqual(calls.at(-1), ['open-settings', 'plugins', 'connect'])

      // 4. Expand Direct LAN -> uses canonical SelectMenu (no bare <select>), hides bindIp in auto mode.
      const lanRow = findAll(tree, n => n.props?.['data-channel-id'] === 'lan-1')[0]
      findAll(lanRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expandedLan = findAll(tree, n => n.props?.['data-channel-id'] === 'lan-1')[0]
      assert.equal(findAll(expandedLan, n => n.type === 'select').length, 0)
      const selectTrigger = findAll(expandedLan, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'listbox')[0]
      assert.ok(selectTrigger)
      assert.equal(findAll(expandedLan, n => n.type === 'input' && n.props?.['aria-label'] === 'Private IP address').length, 0)
    } finally {
      unmount()
    }
  })
})

test('PhonePage + Add channel PopoverMenu adds built-in & plugin channels and navigates to connect plugins', async () => {
  await withFakeDom(async () => {
    const phone = {
      on: true,
      status: 'online',
      server: 'wss://relay.dsbot.app/v1/link',
      availableProviders: [...BUILTIN_PROVIDERS, PLUGIN_PROVIDER],
      channels: [
        {
          id: 'official-relay',
          type: 'builtin:official-relay',
          label: 'Official relay',
          enabled: true,
          priority: 50,
          config: {},
          status: 'online',
          endpoints: [{ id: 'official-relay', scope: 'wan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }],
          supportsWebRemote: true,
        },
      ],
      phones: [],
      pairing: null,
    }

    const { draw, unmount, calls } = mountPhonePage({ phone })
    try {
      let tree = draw()
      const addTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'menu' && textOf(n).includes('Add channel'))[0]
      assert.ok(addTrigger)
      addTrigger.props.onClick()
      draw()
      tree = draw()

      const menu = findAll(tree, n => n.props?.role === 'menu')[0]
      assert.ok(menu, 'PopoverMenu renders role="menu"')
      const items = findAll(menu, n => n.props?.role === 'menuitem').map(textOf)
      // Single-instance official-relay is already added so it must be omitted; direct-lan, tailscale, ssh, custom-relay, and plugin are listed.
      assert.equal(items.some(t => t.includes('Official relay')), false)
      assert.equal(items.some(t => t.includes('Local network (LAN)')), true)
      assert.equal(items.some(t => t.includes('Cloudflare Tunnel')), true)
      assert.equal(items.some(t => t.includes('Browse channel plugins…')), true)

      // Picking Local network (LAN) (no required empty fields) adds immediately.
      findAll(menu, n => n.props?.role === 'menuitem' && textOf(n).includes('Local network (LAN)'))[0].props.onClick()
      await flush()
      assert.deepEqual(calls.at(-1), ['channel-add', { type: 'builtin:direct-lan' }])

      // Re-open menu and pick Cloudflare Tunnel (required hostname + secret token) -> opens inline draft form.
      tree = draw()
      findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'menu')[0].props.onClick()
      draw()
      tree = draw()
      findAll(tree, n => n.props?.role === 'menuitem' && textOf(n).includes('Cloudflare Tunnel'))[0].props.onClick()
      tree = draw()
      const draftForm = findAll(tree, n => n.type === 'form' && n.props?.className === 'bt-phone-draft')[0]
      assert.ok(draftForm)
      findAll(draftForm, n => n.type === 'input' && n.props?.['aria-label'] === 'Tunnel hostname')[0]
        .props.onChange({ target: { value: 'home.example.com' } })
      findAll(draftForm, n => n.type === 'input' && n.props?.className === 'bt-secret-input')[0]
        .props.onChange({ target: { value: 'cf-secret-1' } })
      tree = draw()
      findAll(tree, n => n.type === 'form' && n.props?.className === 'bt-phone-draft')[0]
        .props.onSubmit({ preventDefault() {} })
      await flush()
      assert.deepEqual(calls.at(-1), ['channel-add', {
        type: 'plugin:cloudflared',
        config: { hostname: 'home.example.com', port: 8789 },
        secrets: { token: 'cf-secret-1' },
      }])

      // Re-open menu and click "Browse channel plugins…" -> navigates to Settings -> Plugins filtered to 'connect'.
      tree = draw()
      findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'menu')[0].props.onClick()
      draw()
      tree = draw()
      findAll(tree, n => n.props?.role === 'menuitem' && textOf(n).includes('Browse channel plugins…'))[0].props.onClick()
      assert.deepEqual(calls.at(-1), ['open-settings', 'plugins', 'connect'])
    } finally {
      unmount()
    }
  })
})

test('PhonePage pairing shows primary endpoint + backup count, gates Web Remote strictly on browserUri, and labels connected channel on paired devices', async () => {
  await withFakeDom(async () => {
    const baseChannels = [
      {
        id: 'direct-lan',
        type: 'builtin:direct-lan',
        label: 'Local network (LAN)',
        enabled: true,
        priority: 10,
        config: { bindMode: 'auto', bindIp: '', port: 8789 },
        status: 'online',
        endpoints: [{ id: 'direct-lan', scope: 'lan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'ws://192.168.1.42:8789/v1/link' } }],
        supportsWebRemote: false,
      },
      {
        id: 'official-relay',
        type: 'builtin:official-relay',
        label: 'Official relay',
        enabled: true,
        priority: 50,
        config: {},
        status: 'online',
        endpoints: [{ id: 'official-relay', scope: 'wan', driver: 'ws-link', dial: { driver: 'ws-link', url: 'wss://relay.dsbot.app/v1/link' } }],
        supportsWebRemote: true,
      },
    ]

    // 1. Multi-channel pairing WITH browserUri: primary + backup count, Web Remote URL uses web-remote relay server (NOT LAN!), paired device shows active channel tag.
    const phoneWithWeb = {
      on: true,
      status: 'online',
      server: 'ws://192.168.1.42:8789/v1/link',
      availableProviders: BUILTIN_PROVIDERS,
      channels: baseChannels,
      phones: [
        { id: 'p1', name: 'Pixel 9', connected: true, channelId: 'direct-lan', pairedAt: Date.now() },
        { id: 'p2', name: 'iPad', connected: false, pairedAt: Date.now() - 86_400_000 },
      ],
      pairing: {
        uri: 'dsbot://pair?v=1&server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink&alt=ws%3A%2F%2F192.168.1.42%3A8789%2Fv1%2Flink&host=h1&key=k1&code=c1',
        browserUri: 'dsbot://pair?v=1&server=wss%3A%2F%2Frelay.dsbot.app%2Fv1%2Flink&host=h1&key=k1&code=b1&device=browser',
        expiresAt: Date.now() + 180_000,
      },
    }

    const { draw, setPhone, unmount } = mountPhonePage({ phone: phoneWithWeb })
    try {
      let tree = draw()
      assert.match(textOf(tree), /relay\.dsbot\.app · \+1 backup/)
      const webLink = findAll(tree, n => n.type === 'a' && textOf(n) === 'Open in a browser')[0]
      assert.ok(webLink)
      assert.match(webLink.props.href, /^https:\/\/relay\.dsbot\.app\/web\/#pair=/, 'Web Remote link must resolve against the browserUri web-remote server, not a non-web-remote LAN server')

      // Paired devices section displays active connected channel label next to Pixel 9.
      const deviceLabels = findAll(tree, n => n.props?.className === 'bt-phone-device-label')
      assert.equal(deviceLabels.length, 1)
      assert.match(textOf(deviceLabels[0]), /Pixel 9/)
      assert.match(textOf(deviceLabels[0]), /Local network \(LAN\)/)

      // 2. Pairing WITHOUT browserUri (e.g. only LAN online): Web Remote links are strictly hidden.
      setPhone({
        ...phoneWithWeb,
        channels: [baseChannels[0]],
        pairing: {
          uri: 'dsbot://pair?v=1&server=ws%3A%2F%2F192.168.1.42%3A8789%2Fv1%2Flink&host=h1&key=k1&code=c1',
          expiresAt: Date.now() + 180_000,
        },
      })
      tree = draw()
      assert.match(textOf(tree), /192\.168\.1\.42:8789/)
      assert.doesNotMatch(textOf(tree), /\+\d+ backup/)
      assert.equal(findAll(tree, n => n.type === 'a' && textOf(n) === 'Open in a browser').length, 0)
      assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Copy browser link').length, 0)
    } finally {
      unmount()
    }
  })
})

test('PhonePage restores localPort 8789 when disabling Tailscale Serve or managed SSH from ephemeral port 0', async () => {
  await withFakeDom(async () => {
    const phone = {
      on: true,
      status: 'online',
      server: 'wss://mac.ts.net:8443/v1/link',
      availableProviders: BUILTIN_PROVIDERS,
      channels: [
        {
          id: 'tailscale',
          type: 'builtin:tailscale',
          label: 'Tailscale',
          enabled: true,
          priority: 20,
          config: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
          status: 'online',
          endpoints: [],
          supportsWebRemote: false,
        },
        {
          id: 'ssh',
          type: 'builtin:ssh',
          label: 'SSH tunnel',
          enabled: true,
          priority: 30,
          config: { managed: true, target: 'alice@vps.example', sshPort: 22, identityFile: '', remoteBind: '127.0.0.1', remotePort: 8787, localPort: 0, publicUrl: '' },
          status: 'online',
          endpoints: [],
          supportsWebRemote: false,
        },
      ],
      phones: [],
      pairing: null,
    }

    const { draw, unmount, calls } = mountPhonePage({ phone })
    try {
      let tree = draw()

      // 1. Expand Tailscale, switch off Tailscale HTTPS (Serve), and Save -> localPort restores from 0 to 8789.
      const tsRow = findAll(tree, n => n.props?.['data-channel-id'] === 'tailscale')[0]
      findAll(tsRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expandedTs = findAll(tree, n => n.props?.['data-channel-id'] === 'tailscale')[0]
      const serveSwitch = findAll(expandedTs, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Tailscale HTTPS (Serve)')[0]
      serveSwitch.props.onClick()
      tree = draw()
      findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0].props.onClick()
      await flush()
      assert.deepEqual(calls.find(c => c[0] === 'channel-update' && c[1] === 'tailscale'), [
        'channel-update',
        'tailscale',
        { config: { useServe: false, localPort: 8789, publicUrl: '' } },
      ])

      // 2. Expand SSH, switch off Managed reverse tunnel, and Save -> localPort restores from 0 to 8789.
      const sshRow = findAll(tree, n => n.props?.['data-channel-id'] === 'ssh')[0]
      findAll(sshRow, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expandedSsh = findAll(tree, n => n.props?.['data-channel-id'] === 'ssh')[0]
      const managedSwitch = findAll(expandedSsh, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Managed reverse tunnel')[0]
      managedSwitch.props.onClick()
      tree = draw()
      const sshAfterToggle = findAll(tree, n => n.props?.['data-channel-id'] === 'ssh')[0]
      findAll(sshAfterToggle, n => n.type === 'button' && textOf(n) === 'Save')[0].props.onClick()
      await flush()
      assert.deepEqual(calls.find(c => c[0] === 'channel-update' && c[1] === 'ssh'), [
        'channel-update',
        'ssh',
        { config: { managed: false, localPort: 8789, publicUrl: '' } },
      ])
    } finally {
      unmount()
    }
  })
})

test('PR #4824 review fix: Test button sends unsaved draft config to phoneChannelTest before Save', async () => {
  await withFakeDom(async () => {
    const testPayloads = []
    const phone = {
      on: true,
      status: 'online',
      channels: [
        {
          id: 'custom-relay',
          type: 'builtin:custom-relay',
          label: 'Custom relay',
          enabled: true,
          priority: 40,
          status: 'online',
          config: { server: 'wss://saved-old.example/v1/link' },
          endpoints: [],
        },
      ],
      availableProviders: BUILTIN_PROVIDERS,
      phones: [],
      pairing: null,
    }
    const { draw, unmount } = mountPhonePage({
      phone,
      actions: {
        phoneChannelTest: async (payload) => {
          testPayloads.push(payload)
          return { ok: true, message: 'OK' }
        },
      },
    })
    try {
      let tree = draw()
      const row = findAll(tree, n => n.props?.['data-channel-id'] === 'custom-relay')[0]
      findAll(row, n => n.type === 'button' && n.props?.className === 'bt-phone-ch-main')[0].props.onClick()
      tree = draw()
      const expanded = findAll(tree, n => n.props?.['data-channel-id'] === 'custom-relay')[0]
      const urlInput = findAll(expanded, n => n.type === 'input' && n.props?.value === 'wss://saved-old.example/v1/link')[0]
      urlInput.props.onChange({ target: { value: 'wss://draft-new.example/v1/link' } })
      tree = draw()
      const updated = findAll(tree, n => n.props?.['data-channel-id'] === 'custom-relay')[0]
      findAll(updated, n => n.type === 'button' && textOf(n) === 'Test')[0].props.onClick()
      await flush()
      assert.deepEqual(testPayloads, [
        { id: 'custom-relay', config: { server: 'wss://draft-new.example/v1/link' } },
      ])
    } finally {
      unmount()
    }
  })
})
