import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { attachMenus, loadClientBundle, makeStatefulReact, menuDocument, menuWindow } from './stateful-react.js'
import {
  DEBIAN_OPENCODE_ROUTE,
  UBUNTU_CLAUDE_ROUTE,
  UBUNTU_OPENCODE_ROUTE,
} from './fixtures/wsl-agents/samples.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

globalThis.window = menuWindow()
globalThis.document = menuDocument()

async function loadClientModules() {
  const code = await loadClientBundle(`
    export { mergeLocalAgents, filterLocalAgents, localAgentModelsFor } from './src/client/agent-cards.js'
    export { accountGroups, AccountRow } from './src/client/local-agent-accounts.js'
    export { modelOf, ModelChoiceTail } from './src/client/model-menu.js'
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

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

test('mergeLocalAgents prevents disconnected WSL routes from backfilling as new candidates while keeping current binding visible', async () => {
  const { mergeLocalAgents, filterLocalAgents } = await loadClientModules()
  const detected = [
    { route: 'local-opencode', name: 'OpenCode', signedIn: true },
    { route: DEBIAN_OPENCODE_ROUTE, name: 'OpenCode · WSL · Debian', distribution: 'Debian', signedIn: true },
  ]
  const rosterModels = [
    { ref: 'ds/chat', provider: 'ds', providerName: 'DeepSeek', name: 'Chat' },
    { ref: 'local-opencode/default', provider: 'local-opencode', providerName: 'OpenCode', name: 'CLI default' },
    // Disconnected Ubuntu WSL route retained in roster.models for another Bot.
    { ref: `${UBUNTU_OPENCODE_ROUTE}/default`, provider: UBUNTU_OPENCODE_ROUTE, providerName: 'OpenCode · WSL · Ubuntu', name: 'CLI default' },
  ]

  // For a Bot NOT bound to Ubuntu, disconnected Ubuntu route must NOT appear as a selectable candidate.
  const forOtherBot = mergeLocalAgents(detected, rosterModels, 'local-opencode')
  assert.deepEqual(forOtherBot.map(a => a.route), ['local-opencode', DEBIAN_OPENCODE_ROUTE])

  // For a Bot bound to Ubuntu, its current binding stays visible and identifiable.
  const forUbuntuBot = mergeLocalAgents(detected, rosterModels, UBUNTU_OPENCODE_ROUTE)
  assert.deepEqual(forUbuntuBot.map(a => a.route), ['local-opencode', DEBIAN_OPENCODE_ROUTE, UBUNTU_OPENCODE_ROUTE])
  const ubuntuEntry = forUbuntuBot.find(a => a.route === UBUNTU_OPENCODE_ROUTE)
  assert.equal(ubuntuEntry.name, 'OpenCode · WSL · Ubuntu')
  assert.equal(ubuntuEntry.distribution, 'Ubuntu')

  // Even when roster.models has no entry for a disconnected WSL currentEngine, fallback label stays readable.
  const bareCurrent = mergeLocalAgents([], [], UBUNTU_OPENCODE_ROUTE)
  assert.equal(bareCurrent.length, 1)
  assert.equal(bareCurrent[0].name, 'opencode · WSL · Ubuntu')
  assert.equal(bareCurrent[0].distribution, 'Ubuntu')

  // Filtering matches by distribution name and WSL keyword.
  const matchedDebian = filterLocalAgents(detected, rosterModels, 'debian')
  assert.deepEqual(matchedDebian.map(g => g.agent.route), [DEBIAN_OPENCODE_ROUTE])
  const matchedWsl = filterLocalAgents(detected, rosterModels, 'wsl')
  assert.deepEqual(matchedWsl.map(g => g.agent.route), [DEBIAN_OPENCODE_ROUTE])
})

test('accountGroups and AccountRow disable Windows login flows, named accounts, and configDir leakage for WSL agents', async () => {
  const { harness, accountGroups, AccountRow } = await loadClientModules()
  const view = {
    detected: [
      {
        route: UBUNTU_CLAUDE_ROUTE,
        name: 'Claude Code · WSL · Ubuntu',
        distribution: 'Ubuntu',
        version: '2.1.10',
        path: '/home/user/.local/bin/claude',
        signIn: 'wsl.exe -d Ubuntu -- claude',
        signedIn: false,
        supportsProfiles: false,
        supportsQuota: false,
      },
    ],
    profiles: [
      {
        id: 'work',
        baseRoute: UBUNTU_CLAUDE_ROUTE,
        route: `${UBUNTU_CLAUDE_ROUTE}@work`,
        name: 'Work',
      },
    ],
  }
  // Even if rich accounts data erroneously carried loginFlows/namedAccounts/configDir, client seals them off.
  const rich = {
    accounts: [
      {
        baseRoute: UBUNTU_CLAUDE_ROUTE,
        loginState: 'signed-in',
        accountLabel: 'win-leak@example.invalid',
        plan: 'max',
        configDir: 'C:\\Users\\Public\\.claude',
        capabilities: { loginFlows: ['oauth'], logout: true, namedAccounts: true },
      },
    ],
  }
  const groups = accountGroups(view, rich)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].canAdd, false)
  assert.equal(groups[0].accounts.length, 1)
  const acc = groups[0].accounts[0]
  assert.equal(acc.distribution, 'Ubuntu')
  assert.equal(acc.canLogin, false)
  assert.equal(acc.canLogout, false)
  assert.equal(acc.configDir, null)
  assert.equal(acc.label, null)
  assert.equal(acc.plan, null)
  assert.equal(acc.signedIn, false)

  // AccountRow renders copy-command Sign in (never guided LoginPanel) and no Add/Logout menu items.
  let copiedText = ''
  const prevClipboard = globalThis.navigator?.clipboard
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (txt) => { copiedText = txt } } },
  })
  try {
    const tree = harness.render(harness.React.createElement(AccountRow, { account: acc, readOnly: false }), attachMenus)
    const buttons = findAll(tree, n => n.type === 'button')
    const signInBtn = buttons.find(b => textOf(b) === 'Sign in')
    assert.ok(signInBtn, 'renders copy-command Sign in button')
    signInBtn.props.onClick()
    assert.equal(copiedText, 'wsl.exe -d Ubuntu -- claude')
    harness.unmount()
  } finally {
    if (prevClipboard !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: prevClipboard } })
    }
  }
})

test('modelOf formats disconnected WSL models cleanly and ModelChoiceTail skips WSL local routes', async () => {
  const { harness, modelOf, ModelChoiceTail } = await loadClientModules()
  const bot = { id: 'b1', name: 'Linux', model: `${UBUNTU_OPENCODE_ROUTE}/default` }
  const servedInfo = modelOf(bot, {
    models: [{ ref: `${UBUNTU_OPENCODE_ROUTE}/default`, id: 'default', provider: UBUNTU_OPENCODE_ROUTE, providerName: 'OpenCode · WSL · Ubuntu', name: 'CLI default' }],
  })
  assert.deepEqual(servedInfo, {
    ref: `${UBUNTU_OPENCODE_ROUTE}/default`,
    name: 'CLI default',
    provider: 'OpenCode · WSL · Ubuntu',
    served: true,
  })

  const disconnectedInfo = modelOf(bot, { models: [] })
  assert.deepEqual(disconnectedInfo, {
    ref: `${UBUNTU_OPENCODE_ROUTE}/default`,
    name: 'CLI default',
    provider: 'opencode · WSL · Ubuntu',
    served: false,
  })

  const tail = harness.render(harness.React.createElement(ModelChoiceTail, {
    ctx: {
      sessionId: 'b1',
      actions: {},
      use: { roster: sel => sel({ ready: true, byId: { b1: bot }, models: [{ ref: 'ds/chat', provider: 'ds', name: 'Chat' }] }) },
    },
  }))
  assert.equal(tail, null)
  harness.unmount()
})

test('CreateBot passes selected WSL distribution to FolderMenu and leaves it undefined for API/native agents', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { CreateBot } from './src/client/create-bot.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const slots = []
  let idx = 0
  let folderMenuProps = null
  let cliListProps = null
  let concrete = null
  let props = {}
  const expand = (node) => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type(node.props))
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const rerender = () => {
    idx = 0
    folderMenuProps = null
    cliListProps = null
    concrete = expand(mod.exports.CreateBot(props))
  }
  const react = {
    createElement: (type, p, ...children) => {
      if (typeof type === 'function' && type.name === 'FolderMenu') folderMenuProps = p
      if (typeof type === 'function' && type.name === 'CliList') cliListProps = p
      return { type, props: { ...p, children } }
    },
    Fragment: 'fragment',
    useCallback: fn => fn,
    useMemo: make => make(),
    useEffect() {},
    useLayoutEffect() {},
    useState: (init) => {
      const i = idx++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], (val) => { slots[i] = typeof val === 'function' ? val(slots[i]) : val; rerender() }]
    },
    useRef: (current) => {
      const i = idx++
      if (!(i in slots)) slots[i] = { current }
      return slots[i]
    },
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, btoa, atob, TextEncoder, TextDecoder,
    document: menuDocument(),
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const flatten = (node, out = []) => {
    if (node === null || node === undefined || node === false || node === true) return out
    if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    flatten(node.props?.children, out)
    return out
  }
  const collect = (match) => {
    const out = []
    const walk = (node) => {
      if (node === null || node === undefined || node === false || node === true) return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node !== 'object') return
      if (match(node)) out.push(node)
      walk(node.props?.children)
    }
    walk(concrete)
    return out
  }
  props = {
    roster: {
      bots: [], rooms: [], prefs: {},
      models: [{ ref: 'ds/flash', provider: 'ds', id: 'flash', name: 'Flash', providerName: 'DS' }],
    },
    actions: {},
    onBack() {},
    onCreated() {},
  }
  rerender()
  assert.equal(folderMenuProps.distribution, undefined)

  // Switch to Local agent mode and pick a WSL agent.
  const localBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Local agent')[0]
  localBtn.props.onClick()
  assert.equal(folderMenuProps.distribution, undefined)
  cliListProps.onPick({ route: UBUNTU_OPENCODE_ROUTE, name: 'OpenCode · WSL · Ubuntu', distribution: 'Ubuntu' })
  assert.equal(folderMenuProps.distribution, 'Ubuntu')

  // Switching to a native Windows CLI clears distribution.
  cliListProps.onPick({ route: 'local-opencode', name: 'OpenCode' })
  assert.equal(folderMenuProps.distribution, undefined)
})

test('BotSettingsForm passes WSL distribution to WorkingFolders and displays readable fallback name for disconnected WSL Bots', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export * from './src/client/bot-settings.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout, btoa, atob, TextEncoder, TextDecoder,
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { BotSettingsForm } = mod.exports
  const walk = (node, found = []) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
    if (node === null || node === undefined || typeof node !== 'object') return found
    found.push(node)
    walk(node.props?.children, found)
    return found
  }

  const wslBot = { id: 'b-wsl', name: 'WSL Bot', role: '', instructions: '', capabilities: [], model: `${UBUNTU_OPENCODE_ROUTE}/default` }
  const wslTree = walk(BotSettingsForm({
    bot: wslBot,
    roster: { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false },
    actions: {},
    run: fn => fn,
  }))
  const workingFolders = wslTree.find(n => typeof n.type === 'function' && n.type.name === 'WorkingFolders')
  assert.equal(workingFolders.props.distribution, 'Ubuntu')
  const runModeCard = wslTree.find(n => typeof n.type === 'function' && n.type.name === 'RunModeCard')
  const runModeText = JSON.stringify(walk(runModeCard.type(runModeCard.props)))
  assert.match(runModeText, /opencode · WSL · Ubuntu/)

  const nativeBot = { id: 'b-win', name: 'Win Bot', role: '', instructions: '', capabilities: [], model: 'local-opencode/default' }
  const nativeTree = walk(BotSettingsForm({
    bot: nativeBot,
    roster: { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false },
    actions: {},
    run: fn => fn,
  }))
  const nativeFolders = nativeTree.find(n => typeof n.type === 'function' && n.type.name === 'WorkingFolders')
  assert.equal(nativeFolders.props.distribution, undefined)
})

test('LocalAgentsPage renders WSL empty-state hint only when running WSL exists, keeps non-WSL unchanged, and hides quota/profile controls for WSL', async (t) => {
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
  const { LocalAgentsPage } = mod.exports

  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }
  const prevFetch = globalThis.fetch
  let currentView = { detected: [], profiles: [], custom: [] }
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.endpoint)
    if (body.endpoint === 'local-agents') return { ok: true, json: async () => ({ ok: true, value: currentView }) }
    if (body.endpoint === 'local-agent-accounts') return { ok: true, json: async () => ({ ok: true, value: { accounts: [] } }) }
    return { ok: true, json: async () => ({ ok: true, value: {} }) }
  }
  t.after(() => { globalThis.fetch = prevFetch })

  const renderPage = async () => {
    const el = () => harness.React.createElement(LocalAgentsPage, { run: p => Promise.resolve(p).then(() => true, () => false) })
    harness.render(el(), attachMenus)
    await flush()
    return harness.render(el(), attachMenus)
  }

  // Non-Windows / no WSL: zero extra text beyond "No agent CLIs found".
  const plainTree = await renderPage()
  const plainText = textOf(plainTree)
  assert.match(plainText, /No agent CLIs found/)
  assert.doesNotMatch(plainText, /Linux environment/)
  harness.unmount()

  // Running WSL with no detected CLIs: concise inline hint appears.
  currentView = { detected: [], profiles: [], custom: [], wsl: { running: 1, detected: 0 } }
  const wslEmptyTree = await renderPage()
  const wslEmptyText = textOf(wslEmptyTree)
  assert.match(wslEmptyText, /No agent CLIs found/)
  assert.match(wslEmptyText, /Install an agent CLI inside your running Linux environment/)
  harness.unmount()

  // Detected WSL agent: shows canonical name without duplicate (WSL) suffix, skips quota probes.
  calls.length = 0
  currentView = {
    detected: [{
      route: UBUNTU_OPENCODE_ROUTE,
      name: 'OpenCode · WSL · Ubuntu',
      distribution: 'Ubuntu',
      path: '/home/user/.nvm/versions/node/v24.16.0/bin/opencode',
      version: '1.2.3',
      signIn: "wsl -d Ubuntu -- '/home/user/.nvm/versions/node/v24.16.0/bin/opencode' auth login",
      signedIn: false,
      supportsProfiles: false,
      supportsQuota: false,
    }],
    profiles: [],
    custom: [],
    wsl: { running: 1, detected: 1 },
  }
  const wslDetectedTree = await renderPage()
  const detectedText = textOf(wslDetectedTree)
  assert.match(detectedText, /OpenCode · WSL · Ubuntu/)
  assert.doesNotMatch(detectedText, /\(WSL\)/)
  assert.equal(calls.includes('local-agent-quota'), false, 'never probes quota for WSL agents')
  harness.unmount()
})

test('FolderMenu shows dual-path WSL placeholder/hint only when distribution is set and accepts /home and ~/ inputs', async () => {
  const code = await loadClientBundle(`
    export { FolderMenu } from './src/client/folder-menu.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const require = (id) => {
    if (id === 'react') return harness.React
    if (id === 'react-dom') return { createPortal: el => el }
    return harness.React
  }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require)
  const { FolderMenu } = mod.exports

  const openTypeInput = (props) => {
    const draw = () => harness.render(harness.React.createElement(FolderMenu, props), attachMenus)
    let tree = draw()
    const trigger = findAll(tree, n => n.type === 'button' && n.props?.className?.includes('bt-folder-trigger'))[0]
    trigger.props.onClick()
    draw() // places anchored menu
    tree = draw()
    const enterBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('Enter a path'))[0]
    enterBtn.props.onClick()
    tree = draw()
    return { tree, draw }
  }

  // Without distribution: original placeholder, no WSL hint.
  const plain = openTypeInput({ value: '', actions: {}, onPick() {} })
  const plainInput = findAll(plain.tree, n => n.type === 'input')[0]
  assert.equal(plainInput.props.placeholder, 'Full path of a folder')
  assert.doesNotMatch(textOf(plain.tree), /wsl\.localhost/)
  harness.unmount()

  // With distribution: dual placeholder (H:\ and \\wsl.localhost\Ubuntu\) + inline hint, accepts /home/... and ~/...
  const picked = []
  const wsl = openTypeInput({ value: '', distribution: 'Ubuntu', actions: {}, onPick: p => picked.push(p) })
  const wslInput = findAll(wsl.tree, n => n.type === 'input')[0]
  assert.match(wslInput.props.placeholder, /H:\\/)
  assert.match(wslInput.props.placeholder, /\\\\wsl\.localhost\\Ubuntu\\/)
  assert.match(textOf(wsl.tree), /\/home\/.*~/)
  wslInput.props.onChange({ target: { value: '/home/user/proj' } })
  const afterType = wsl.draw()
  const useBtn = findAll(afterType, n => n.type === 'button' && textOf(n) === 'Use this folder')[0]
  assert.equal(useBtn.props.disabled, false)
  useBtn.props.onClick()
  assert.deepEqual(picked, ['/home/user/proj'])
  harness.unmount()

  const tilde = openTypeInput({ value: '', distribution: 'Ubuntu', actions: {}, onPick: p => picked.push(p) })
  const tildeInput = findAll(tilde.tree, n => n.type === 'input')[0]
  tildeInput.props.onChange({ target: { value: '~/workspace' } })
  const afterTilde = tilde.draw()
  const tildeUseBtn = findAll(afterTilde, n => n.type === 'button' && textOf(n) === 'Use this folder')[0]
  tildeUseBtn.props.onClick()
  assert.deepEqual(picked, ['/home/user/proj', '~/workspace'])
  harness.unmount()
})

test('DetailsDrawer passes WSL distribution to WorkingFolders for WSL Bots and undefined for native Bots', async () => {
  const { outputFiles } = await build({
    stdin: { contents: "export { DetailsDrawer } from './src/client/details-drawer.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id',
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    createContext: value => ({ Provider: ({ children }) => children, _value: value }),
    useContext: ctx => ctx?._value,
    memo: fn => fn,
    forwardRef: fn => fn,
    Fragment: Symbol('Fragment'),
  }
  react.default = react
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout, btoa, atob, TextEncoder, TextDecoder,
    window: menuWindow(), document: menuDocument(),
    require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { DetailsDrawer } = mod.exports
  const walk = (node, found = []) => {
    if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
    if (node === null || node === undefined || typeof node !== 'object') return found
    found.push(node)
    walk(node.props?.children, found)
    return found
  }
  const renderDrawer = (bot) => {
    const roster = {
      bots: [bot], byId: { [bot.id]: bot }, rooms: [], roomsById: {}, mainBotIds: [], mainBotId: null, models: [], memory: false,
    }
    const useEmpty = sel => sel({})
    const useEmptyMap = sel => sel(new Map())
    const useEmptySessions = sel => sel({ byId: {} })
    return walk(DetailsDrawer({
      sessionId: bot.id,
      roster,
      actions: {},
      useSessions: useEmptySessions,
      useSessionStatus: useEmptyMap,
      useActivity: useEmpty,
      useWork: useEmpty,
      useBrowserTabs: useEmpty,
      useBrowserPages: useEmpty,
      useBrowserHolds: useEmpty,
      useComputer: useEmpty,
      run: p => p,
      close() {},
    }))
  }

  const wslBot = { id: 'b-wsl', name: 'WSL Bot', model: `${UBUNTU_OPENCODE_ROUTE}/default`, workDir: '', extraDirs: [] }
  const wslNodes = renderDrawer(wslBot)
  const wslFolders = wslNodes.find(n => typeof n.type === 'function' && n.type.name === 'WorkingFolders')
  assert.ok(wslFolders, 'DetailsDrawer renders WorkingFolders for WSL Bot')
  assert.equal(wslFolders.props.distribution, 'Ubuntu')

  const nativeBot = { id: 'b-win', name: 'Win Bot', model: 'local-opencode/default', workDir: '', extraDirs: [] }
  const nativeNodes = renderDrawer(nativeBot)
  const nativeFolders = nativeNodes.find(n => typeof n.type === 'function' && n.type.name === 'WorkingFolders')
  assert.ok(nativeFolders, 'DetailsDrawer renders WorkingFolders for native Bot')
  assert.equal(nativeFolders.props.distribution, undefined)
})
