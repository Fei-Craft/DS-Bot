import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const stubs = {
  'cells.js': 'export const workPhrase = () => ""\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    export const writeClipboard = async (value) => (globalThis.__testClipboard ? globalThis.__testClipboard(value) : true)
  `,
}

const entryCode = `
  export {
    extractSchemaFields,
    formatFieldLabel,
    formatAccountBalance,
    isPositiveDecimal,
    resolveFieldLabel,
    resolveLocalizedMetaText,
    safePluginIconUri,
    isCoreDsBotEntry,
    isBannedNamespace,
    isExcludedBundle,
    AccountSettingsPage,
    WebSearchSettingsPage,
    EngineDiagnosticsSection,
    PluginsSettingsPage,
    AgentPresetsSettingsPage,
    ArchivedSessionsPage,
    DefaultPermissionPresetItem,
  } from './ui/src/engine-settings.js'
  export {
    createEngineSettingsHandlers,
    engineCaches,
  } from './ui/src/engine-settings/state.js'
  export {
    publishDesktopAccountState,
    subscribeDesktopAccountState,
    createDesktopAccountBridge,
  } from './ui/src/deepseek-account.js'
  export {
    authorizeUrlWithTheme,
  } from './ui/src/deepseek-account-open.js'
  export {
    SETTINGS_SECTION_ICON_SLOT,
    OpenDocumentAction,
    applyEngineSettingsPlugin,
    preloadEngineSettingsChunk,
    registerEngineSettingsPlugin,
    useDshSettingsBridge,
  } from './ui/src/engine-settings-bridge.js'
  export { createPluginRuntime } from './ui/src/plugin-runtime.js'
  export { createSlotRegistry, SETTINGS_SECTION_SLOT } from './ui/src/slots.js'
  export { ensureLocale, installLocale, t } from '../ds-bot/src/client/i18n.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'engine-settings-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /(src\/client\/(cells|api)|ui\/src\/primitives)\.js$|^\.\.?\/primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name, namespace: 'es-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'es-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'es-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  lazy: (loader) => {
    const LazyStub = props => ({ type: 'lazy-stub', props: { loader, ...props, children: [] } })
    LazyStub._loader = loader
    return LazyStub
  },
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState(initial) {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useMemo(make, deps) {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback: (fn, deps) => react.useMemo(() => fn, deps),
  useId: () => slot(() => ({ id: 'es-test-id' })).id,
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore(subscribe, getSnapshot) {
    const value = getSnapshot()
    effect(() => subscribe(() => {}), [subscribe])
    return value
  },
}

function loadMod(callHandler = async () => ({})) {
  const listeners = new Map()
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    setInterval: (...args) => {
      const id = setInterval(...args)
      id?.unref?.()
      return id
    },
    clearInterval,
    URL,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      location: { origin: 'http://127.0.0.1:41901' },
      addEventListener: (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name).add(fn)
      },
      removeEventListener: (name, fn) => { listeners.get(name)?.delete(fn) },
    },
    document: (() => {
      const attrs = new Map()
      return {
        body: {
          dataset: {},
          setAttribute: (k, v) => attrs.set(k, String(v)),
          removeAttribute: k => attrs.delete(k),
          hasAttribute: k => attrs.has(k),
        },
        documentElement: { dataset: {} },
      }
    })(),
    __testCall: callHandler,
    require(name) {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      throw new Error(`Unexpected require: ${name}`)
    },
    module: { exports: {} },
    exports: {},
  }
  sandbox.exports = sandbox.module.exports
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return { mod: sandbox.module.exports, listeners, sandbox }
}

function createHarness(Component, props = {}) {
  const fibers = new Map()
  const render = (nextProps = props) => {
    const effects = []
    const expand = (node, path = '0') => {
      if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
      if (typeof node.type === 'function') {
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const instance = new node.type(node.props)
          return expand(instance.render(), `${path}:cls`)
        }
        const fiber = fibers.get(path) ?? { index: 0, slots: [] }
        fibers.set(path, fiber)
        fiber.index = 0
        const prev = current
        current = { fiber, effects }
        let rendered
        try { rendered = node.type(node.props) } finally { current = prev }
        return expand(rendered, `${path}:fn`)
      }
      const children = (node.props?.children ?? []).map((child, i) => expand(child, `${path}.${i}`))
      return { ...node, props: { ...node.props, children } }
    }
    const tree = expand({ type: Component, props: nextProps })
    for (const run of effects) run()
    return tree
  }
  const unmount = () => {
    for (const fiber of fibers.values()) {
      for (const cell of fiber.slots) {
        if (cell && typeof cell.stop === 'function') {
          cell.stop()
          cell.stop = undefined
        }
      }
    }
  }
  return { render, unmount }
}

function findAll(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, predicate, out)
    return out
  }
  if (predicate(tree)) out.push(tree)
  for (const child of tree.props?.children ?? []) findAll(child, predicate, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.props?.children ?? []).map(textOf).join('')
}

function fakeLocale(initial = 'zh') {
  let active = initial
  const dicts = new Map()
  const listeners = new Set()
  const catalog = [{ id: 'zh', label: '中文', fallback: 'en' }, { id: 'en', label: 'English' }]
  const publish = () => { for (const fn of listeners) fn() }
  return {
    setActive: (next) => { active = next; publish() },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    addLanguage: (def) => { catalog.push(def); return () => {} },
    register: (ns, localeOrMap, dict) => {
      const pairs = typeof localeOrMap === 'string' ? [[localeOrMap, dict]] : Object.entries(localeOrMap ?? {})
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      const map = dicts.get(ns)
      for (const [loc, d] of pairs) map.set(loc.toLowerCase(), d)
      return () => {}
    },
    bind: ns => (key, params) => {
      const text = (active !== 'en' ? dicts.get(ns)?.get(active.toLowerCase())?.[key] : undefined) ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active, locales: catalog }),
  }
}

test('formatFieldLabel renders Sentence case and preserves uppercase technical acronyms', () => {
  const { mod } = loadMod()
  assert.equal(mod.formatFieldLabel(['maxRetryCount']), 'Max retry count')
  assert.equal(mod.formatFieldLabel(['api_key_header']), 'API key header')
  assert.equal(mod.formatFieldLabel(['baseURL']), 'Base URL')
  assert.equal(mod.formatFieldLabel(['httpProxyURL']), 'HTTP proxy URL')
  assert.equal(mod.formatFieldLabel(['mcpServerID']), 'MCP server ID')
  assert.equal(mod.formatFieldLabel(['cli_ssh_tls_ws_yaml_ui_json']), 'CLI SSH TLS WS YAML UI JSON')
  assert.equal(mod.formatFieldLabel(['nested_group', 'customApiEndpoint']), 'Nested group · Custom API endpoint')
})

test('resolveFieldLabel and extractSchemaFields localize known engine schema labels across locales', async () => {
  const { mod } = loadMod()
  assert.equal(mod.resolveFieldLabel(['maxParallelToolCalls'], 'agent-loop'), 'Max parallel tool calls')
  assert.equal(mod.resolveFieldLabel(['apiKey'], 'web-search-deepseek'), 'API key')
  assert.equal(mod.resolveFieldLabel(['apiKeyEnv'], 'web-search-deepseek'), 'API key env var')
  assert.equal(mod.resolveFieldLabel(['baseURL'], 'web-search-deepseek'), 'Base URL')
  assert.equal(mod.resolveFieldLabel(['apiVersion'], 'web-search-deepseek'), 'API version')
  assert.equal(mod.resolveFieldLabel(['maxUses'], 'web-search-deepseek'), 'Max searches per request')
  assert.equal(mod.resolveFieldLabel(['count'], 'web-deepseek-api'), 'Results per search')
  assert.equal(mod.resolveFieldLabel(['sendOriginalQuestion'], 'web-deepseek-api'), 'Send original question')
  assert.equal(mod.resolveFieldLabel(['searchProvider'], 'web'), 'Search provider')
  assert.equal(mod.resolveFieldLabel(['fetchProvider'], 'web'), 'Fetch provider')
  assert.equal(mod.resolveFieldLabel(['cwd'], 'bash-sandbox'), 'Working directory')
  assert.equal(mod.resolveFieldLabel(['timeoutMs'], 'bash-sandbox'), 'Timeout (ms)')
  assert.equal(mod.resolveFieldLabel(['maxTimeoutMs'], 'bash-sandbox'), 'Max timeout (ms)')
  assert.equal(mod.resolveFieldLabel(['maxOutputBytes'], 'bash-sandbox'), 'Max output bytes')
  assert.equal(mod.resolveFieldLabel(['maxSpillBytes'], 'bash-sandbox'), 'Max spill bytes')
  assert.equal(mod.resolveFieldLabel(['graceMs'], 'bash-sandbox'), 'Shutdown grace (ms)')

  const schema = {
    type: 'object',
    dict: {
      cwd: { type: 'string', meta: {} },
      timeoutMs: { type: 'number', meta: { default: 60000 } },
      customMcpURL: { type: 'string', meta: {} },
    },
  }

  await mod.ensureLocale('zh')
  const locale = fakeLocale('zh')
  const off = mod.installLocale(locale)
  try {
    const fields = mod.extractSchemaFields(schema, { cwd: '/tmp', timeoutMs: 60000 }, [], 'bash-sandbox')
    assert.deepEqual(Array.from(fields, f => f.label), [
      mod.t('Working directory'),
      mod.t('Timeout (ms)'),
      'Custom MCP URL',
    ])
    assert.notEqual(fields[0].label, 'Working directory')
    assert.notEqual(fields[1].label, 'Timeout (ms)')
  } finally {
    off()
  }
})

test('PluginsSettingsPage renders 3 clean sections, hides internal/banned subagent bundles, validates icons, and supports drill-down config', async () => {
  const calls = []
  const svgIcon = 'data:image/svg+xml;base64,PHN2Zy8+'
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-plugins-list') {
      return {
        available: true,
        bundles: [
          { name: '@deepseek-ai/dsh-base', official: true, installed: true, enabled: true, removable: false },
          { name: '@deepseek-ai/dsh-web-app', official: true, installed: true, enabled: true, removable: false },
          { name: '@deepseek-ai/dsh-acp-app', official: true, installed: true, enabled: false, removable: false },
          { name: '@deepseek-ai/dsh-subagent-codex', official: true, installed: true, enabled: false, removable: false },
          { name: '@deepseek-ai/dsh-subagent-claude-code', official: true, installed: true, enabled: false, removable: false },
          { name: '@deepseek-ai/dsh-experimental-agent-team-profile', official: true, installed: true, enabled: false, removable: false },
          { name: '@deepseek-ai/dsh-experimental-ralph-bundle', official: true, installed: true, enabled: false, removable: false },
          {
            name: 'ds-bot',
            version: '0.3.10',
            installed: true,
            enabled: true,
            removable: true,
            description: 'DS Bot: raw English package.json description',
            meta: { name: 'ds-bot', description: 'DS Bot: raw English package.json description' },
          },
          {
            name: 'community-weather',
            version: '1.2.0',
            official: false,
            installed: true,
            enabled: true,
            removable: true,
            meta: { title: { en: 'Weather', zh: '天气' }, description: { en: 'Forecasts', zh: '天气预报' }, icon: svgIcon },
          },
          {
            name: '@deepseek-ai/dsh-experimental-voice-input-bundle',
            version: '0.2.2',
            official: true,
            installed: true,
            enabled: false,
            removable: false,
            meta: { title: { en: 'Voice input', zh: '语音输入' }, description: { en: 'Transcribe locally', zh: '本地转写' }, icon: svgIcon },
          },
          {
            name: '@deepseek-ai/dsh-experimental-auto-review',
            version: '0.2.2',
            official: true,
            installed: true,
            enabled: true,
            removable: false,
            meta: { title: { en: 'Auto review', zh: '自动授权审查' }, description: { en: 'Review tool calls', zh: '审查工具调用' } },
          },
          {
            name: '@deepseek-ai/dsh-cua-bundle',
            version: '0.2.2',
            official: true,
            installed: true,
            enabled: false,
            removable: false,
            meta: {
              title: { en: 'Computer use', zh: 'Computer Use' },
              description: {
                en: 'Currently supports macOS; Windows support is in development. Switch to PTC mode.',
                zh: '目前仅支持 macOS，Windows 支持正在开发中。请切换到 PTC 模式来使用。',
              },
            },
          },
          {
            name: '@deepseek-ai/dsh-experimental-inspector-profile',
            version: '0.2.2',
            official: true,
            installed: true,
            enabled: false,
            removable: false,
            meta: { title: { en: 'Developer tools', zh: '开发者工具' }, description: { en: 'Troubleshoot sessions', zh: '排查会话' }, icon: 'javascript:alert(1)' },
          },
          {
            name: '@deepseek-ai/dsh-experimental-session-search',
            version: '0.2.2',
            official: true,
            installed: true,
            enabled: false,
            removable: false,
            meta: { title: { en: 'Session search', zh: '会话搜索' }, description: { en: 'Search earlier sessions', zh: '搜索历史会话' }, icon: 'javascript:alert(1)' },
          },
        ],
        plugins: [
          { id: 'raw-cordis-1', moduleName: '@deepseek-ai/dsh-internal-foo', name: 'Raw cordis plugin', enabled: true },
          { id: 'bot', moduleName: 'ds-bot', name: 'ds-bot', enabled: true },
        ],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web-search-deepseek', autoGenerate: true, revision: 1, value: { maxUses: 5 }, secrets: [], schema: { type: 'object', dict: { maxUses: { type: 'number', meta: { default: 5 } } } } },
          { ns: 'web-deepseek-api', autoGenerate: true, revision: 1, value: { count: 10 }, secrets: [], schema: { type: 'object', dict: { count: { type: 'number', meta: { default: 10 } } } } },
          { ns: 'web', autoGenerate: true, revision: 1, value: { searchProvider: 'auto' }, secrets: [], schema: { type: 'object', dict: { searchProvider: { type: 'string', meta: { default: 'auto' } } } } },
          { ns: 'bash-sandbox', autoGenerate: true, revision: 1, value: { timeoutMs: 60000 }, secrets: [], schema: { type: 'object', dict: { timeoutMs: { type: 'number', meta: { default: 60000 } } } } },
          { ns: 'agent-loop', autoGenerate: true, revision: 1, value: { maxParallelToolCalls: 10 }, secrets: [], schema: { type: 'object', dict: { maxParallelToolCalls: { type: 'number', meta: { default: 10 } } } } },
          { ns: 'subagent', autoGenerate: true, revision: 1, value: { maxDepth: 1 }, secrets: [], schema: { type: 'object', dict: { maxDepth: { type: 'number', meta: { default: 1 } } } } },
          { ns: 'subagent-model-selection-settings', autoGenerate: true, revision: 1, value: { enabled: false }, secrets: [], schema: { type: 'object', dict: { enabled: { type: 'boolean', meta: { default: false } } } } },
        ],
      }
    }
    return { ok: true }
  })

  // Validate helpers directly.
  assert.equal(mod.isCoreDsBotEntry({ name: 'ds-bot' }), true)
  assert.equal(mod.isCoreDsBotEntry({ name: '@deepseek-ai/ds-bot' }), true)
  assert.equal(mod.isCoreDsBotEntry({ pkg: 'ds-bot' }), true)
  assert.equal(mod.isCoreDsBotEntry({ id: 'web-search-auto', moduleName: 'ds-bot/web-search' }), false)
  assert.equal(mod.isBannedNamespace('subagent'), true)
  assert.equal(mod.isBannedNamespace('subagent-model-selection-settings'), true)
  assert.equal(mod.isBannedNamespace('web-search-deepseek'), false)
  assert.equal(mod.isExcludedBundle('@deepseek-ai/dsh-base'), true)
  assert.equal(mod.isExcludedBundle('@deepseek-ai/dsh-subagent-codex'), true)
  assert.equal(mod.isExcludedBundle('@deepseek-ai/dsh-experimental-agent-team-profile'), true)
  assert.equal(mod.isExcludedBundle('@deepseek-ai/dsh-experimental-voice-input-bundle'), false)
  assert.equal(mod.safePluginIconUri(svgIcon), svgIcon)
  assert.equal(mod.safePluginIconUri('javascript:alert(1)'), null)
  assert.equal(mod.resolveLocalizedMetaText({ en: 'Voice input', zh: '语音输入' }, 'zh'), '语音输入')
  assert.equal(mod.resolveLocalizedMetaText({ en: 'Voice input', zh: '语音输入' }, 'zh-TW'), '語音輸入')

  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const loaded = harness.render()
  const allText = textOf(loaded)

  // Internal/banned bundles and raw cordis plugins are completely excluded.
  for (const forbidden of ['dsh-base', 'dsh-web-app', 'dsh-acp-app', 'subagent-codex', 'subagent-claude-code', 'agent-team', 'ralph', 'Raw cordis plugin', 'Subagents']) {
    assert.equal(allText.includes(forbidden), false, `must not expose ${forbidden}`)
  }

  // Install input is hidden behind + Add plugin button until clicked.
  assert.equal(findAll(loaded, n => n.type === 'form' && n.props?.className === 'dsb-engine-install').length, 0)
  const addBtn = findAll(loaded, n => n.type === 'button' && textOf(n).includes('Add plugin'))[0]
  assert.ok(addBtn, 'Add plugin toggle exists')

  // Core ds-bot is locked with Core pill, renders DS Bot whale mark on accent tile, and shows localized DS Bot copy.
  const dsBotRow = findAll(loaded, n => n.props?.['data-plugin-bundle'] === 'ds-bot')[0]
  assert.ok(dsBotRow, 'ds-bot row rendered')
  assert.equal(findAll(dsBotRow, n => n.type === 'button').length, 0)
  assert.equal(findAll(dsBotRow, n => n.props?.['data-core-plugin'] !== undefined).length, 1)
  const coreTile = findAll(dsBotRow, n => n.props?.['data-core'] !== undefined)[0]
  assert.ok(coreTile, 'core ds-bot uses accented icon tile')
  const whaleMark = findAll(coreTile, n => n.props?.['data-shape'] === 'whale')[0]
  assert.ok(whaleMark, 'core ds-bot renders signature whale BotMark')
  assert.equal(whaleMark.props.style?.width, 20)
  assert.equal(textOf(findAll(dsBotRow, n => n.props?.className === 'dsb-plug-name')[0]), 'DS Bot')
  assert.equal(textOf(findAll(dsBotRow, n => n.props?.className === 'dsb-plug-desc')[0]), 'Multi-Bot team chat, scheduled tasks, and group collaboration.')
  assert.equal(textOf(dsBotRow).includes('raw English package.json description'), false)

  // Experimental badge appears ONLY when an experimental plugin is in Installed plugins, never in Experimental plugins.
  const installedExpRow = findAll(loaded, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-auto-review')[0]
  assert.ok(installedExpRow)
  assert.equal(findAll(installedExpRow, n => n.props?.className === 'dsb-preset-badge' && textOf(n) === 'Experimental').length, 1)
  const optionalExpRow = findAll(loaded, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-voice-input-bundle')[0]
  assert.ok(optionalExpRow)
  assert.equal(findAll(optionalExpRow, n => n.props?.className === 'dsb-preset-badge' && textOf(n) === 'Experimental').length, 0)

  // Verify ZH locale also renders localized DS Bot description (not shadowed by raw English meta.description).
  await mod.ensureLocale('zh')
  const zhLocale = fakeLocale('zh')
  const offZh = mod.installLocale(zhLocale)
  try {
    const zhLoaded = harness.render()
    const zhDsBotRow = findAll(zhLoaded, n => n.props?.['data-plugin-bundle'] === 'ds-bot')[0]
    assert.equal(textOf(findAll(zhDsBotRow, n => n.props?.className === 'dsb-plug-name')[0]), 'DS Bot')
    assert.equal(textOf(findAll(zhDsBotRow, n => n.props?.className === 'dsb-plug-desc')[0]), mod.t('Multi-Bot team chat, scheduled tasks, and group collaboration.'))
    assert.notEqual(textOf(findAll(zhDsBotRow, n => n.props?.className === 'dsb-plug-desc')[0]), 'Multi-Bot team chat, scheduled tasks, and group collaboration.')
  } finally {
    offZh()
  }

  // Community plugin shows validated SVG <img> icon and two-step danger remove confirmation.
  const weatherRow = findAll(loaded, n => n.props?.['data-plugin-bundle'] === 'community-weather')[0]
  assert.ok(weatherRow)
  const weatherImgs = findAll(weatherRow, n => n.type === 'img')
  assert.equal(weatherImgs.length, 1)
  assert.equal(weatherImgs[0].props.src, svgIcon)
  const removeBtn = findAll(weatherRow, n => n.type === 'button' && textOf(n) === 'Remove')[0]
  assert.ok(String(removeBtn.props.className).includes('bt-danger'))
  removeBtn.props.onClick()
  assert.equal(calls.some(([ep]) => ep === 'engine-plugins-remove'), false)
  const armedTree = harness.render()
  const confirmBtn = findAll(armedTree, n => n.type === 'button' && textOf(n) === 'Confirm remove')[0]
  const cancelBtn = findAll(armedTree, n => n.type === 'button' && textOf(n) === 'Cancel')[0]
  assert.ok(confirmBtn && cancelBtn)
  cancelBtn.props.onClick()
  const disarmedTree = harness.render()
  assert.equal(findAll(disarmedTree, n => n.type === 'button' && textOf(n) === 'Confirm remove').length, 0)

  // Re-arm and confirm removes community-weather.
  findAll(disarmedTree, n => n.type === 'button' && textOf(n) === 'Remove')[0].props.onClick()
  const reArmedTree = harness.render()
  findAll(reArmedTree, n => n.type === 'button' && textOf(n) === 'Confirm remove')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(
    structuredClone(calls.filter(([ep]) => ep === 'engine-plugins-remove')),
    [['engine-plugins-remove', { name: 'community-weather' }]],
  )

  // Built-in plugin settings are no longer splayed out on PluginsSettingsPage main screen.
  const builtinBtns = findAll(loaded, n => n.type === 'button' && n.props?.['data-builtin-config'])
  assert.equal(builtinBtns.length, 0, 'Built-in engine params must not clutter Engine plugins main screen')

  // Experimental plugins shows primary Voice input first, hides DSH UI-only Developer tools completely, and hides More bundle (Session search) behind More button.
  assert.equal(findAll(loaded, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-voice-input-bundle').length, 1)
  assert.equal(findAll(loaded, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-inspector-profile').length, 0)
  assert.equal(findAll(loaded, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-session-search').length, 0)
  const moreBtn = findAll(loaded, n => n.type === 'button' && n.props?.className === 'dsb-plug-more-btn')[0]
  assert.ok(moreBtn, 'More toggle button renders')
  moreBtn.props.onClick()
  const expandedTree = harness.render()
  assert.equal(findAll(expandedTree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-inspector-profile').length, 0, 'DSH UI-only inspector bundle stays hidden even after clicking More')
  const searchRow = findAll(expandedTree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-session-search')[0]
  assert.ok(searchRow, 'More engine bundle revealed after clicking More')
  assert.equal(findAll(searchRow, n => n.type === 'img').length, 0, 'unsafe javascript: icon URI falls back to SVG icon')

  // Computer use bundle uses clean override with no process/PTC jargon.
  const cuaRow = findAll(expandedTree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-cua-bundle')[0]
  assert.ok(cuaRow, 'Computer use bundle rendered under More')
  assert.equal(textOf(findAll(cuaRow, n => n.props?.className === 'dsb-plug-name')[0]), 'Computer use')
  assert.equal(textOf(cuaRow).includes('in development'), false)
  assert.equal(textOf(cuaRow).includes('PTC'), false)
  assert.equal(findAll(cuaRow, n => n.props?.className === 'dsb-preset-badge').length, 0, 'no redundant Experimental badge under Experimental plugins')

  // EngineDiagnosticsSection collapses by default and lists ONLY Shell & Agent loop (no Web search, Default model, or Subagents in Bot mode).
  const diagHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false })
  let diagTree = diagHarness.render()
  const diagToggle = findAll(diagTree, n => n.type === 'button' && n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0]
  assert.ok(diagToggle, 'Engine diagnostics collapse toggle exists')
  assert.equal(diagToggle.props['aria-expanded'], false, 'Engine diagnostics collapsed by default')
  assert.equal(findAll(diagTree, n => n.props?.['data-builtin-config']).length, 0)
  diagToggle.props.onClick()
  diagHarness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  diagTree = diagHarness.render()
  const diagItems = findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'])
  assert.deepEqual(Array.from(diagItems, b => b.props['data-builtin-config']), ['shell', 'agent-loop'])

  // WebSearchSettingsPage renders Search & Web fetch sections directly without duplicating namespace names.
  const webHarness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  webHarness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const webTree = webHarness.render()
  assert.equal(webTree.props['data-engine-section'], 'web-search')
  assert.ok(textOf(webTree).includes('Search provider'))
  assert.equal(textOf(webTree).includes('Max searches per request'), false, 'auto search provider hides unrelated legacy fields')
  const sectionHeadings = findAll(webTree, n => n.type === 'h3').map(textOf)
  assert.deepEqual(sectionHeadings, ['Search', 'Web fetch'], 'WebSearchSettingsPage uses Search and Web fetch sections')

  // Reopening PluginsSettingsPage renders cached data immediately (zero blank Loading… flash) while revalidating.
  const reopenHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false })
  const immediate = reopenHarness.render()
  assert.equal(findAll(immediate, n => n.props?.className === 'dsb-engine-loading').length, 0, 'cached Plugins reopens without Loading… flash')
  assert.equal(findAll(immediate, n => n.props?.['data-plugin-bundle'] === 'ds-bot').length, 1)
})

test('WebSearchSettingsPage loads web search namespaces directly without exposing internal namespace names', async () => {
  const { mod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web-search-deepseek', autoGenerate: true, revision: 1, value: { maxUses: 5 }, secrets: [], schema: { type: 'object', dict: { maxUses: { type: 'number', meta: { default: 5 } } } } },
        ],
      }
    }
    return {}
  })
  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const tree = harness.render({ readOnly: false })
  assert.equal(tree.props['data-engine-section'], 'web-search')
  assert.ok(textOf(tree).includes('Max searches per request'))
  assert.equal(textOf(tree).includes('web-search-deepseek'), false, 'must not expose internal namespace name')
})

test('AgentPresetsSettingsPage omits verbose intro, supports whole-card 0ms optimistic switching, and rolls back on failure', async () => {
  let resolveMutate
  let failNext = false
  const calls = []
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-presets-list') {
      return {
        available: true,
        writable: true,
        revision: 3,
        presets: [
          { id: 'standard', isDefault: true },
          { id: 'ptc', isDefault: false },
        ],
      }
    }
    if (endpoint === 'engine-presets-default') {
      return await new Promise((resolve, reject) => {
        resolveMutate = () => {
          if (failNext) reject(new Error('disk write failed'))
          else resolve({
            available: true,
            writable: true,
            revision: 4,
            presets: [
              { id: 'standard', isDefault: payload.id === 'standard' },
              { id: 'ptc', isDefault: payload.id === 'ptc' },
            ],
          })
        }
      })
    }
    if (endpoint === 'engine-presets-read') return { id: payload.id, content: 'mode: ptc\n' }
    return {}
  })

  const harness = createHarness(mod.AgentPresetsSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const loaded = harness.render()

  // No verbose intro paragraph, no redundant Built-in/Custom badges or raw preset.id pills on cards.
  assert.equal(findAll(loaded, n => n.props?.className === 'dsb-presets-intro').length, 0)
  assert.equal(findAll(loaded, n => n.props?.className === 'dsb-preset-id').length, 0, 'raw preset.id hidden on cards')
  assert.equal(findAll(loaded, n => n.props?.className === 'dsb-preset-badge').length, 0, 'no redundant Built-in/Custom badges on healthy cards')

  const ptcCard = findAll(loaded, n => n.props?.['data-preset-id'] === 'ptc')[0]
  assert.ok(ptcCard)
  assert.equal(ptcCard.props['data-selectable'], '')
  assert.equal(ptcCard.props['data-active'], undefined)

  // Clicking View configuration stops propagation, opens YAML modal WITH doc.id, and does NOT trigger selectDefault.
  let stopped = false
  const viewBtn = findAll(ptcCard, n => n.type === 'button' && String(n.props?.className).includes('dsb-preset-view'))[0]
  viewBtn.props.onClick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.equal(calls.some(([ep]) => ep === 'engine-presets-default'), false)
  await new Promise(resolve => setTimeout(resolve, 15))
  const modalTree = harness.render()
  const modalId = findAll(modalTree, n => n.props?.className === 'dsb-preset-id')[0]
  assert.ok(modalId && textOf(modalId) === 'ptc', 'preset id stays visible inside View configuration modal')
  const closeModalBtn = findAll(modalTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0]
  closeModalBtn.props.onClick()
  harness.render()

  // Clicking the card flips data-active in 0ms synchronously BEFORE RPC settles.
  ptcCard.props.onClick()
  const optimistic = harness.render()
  const ptcOpt = findAll(optimistic, n => n.props?.['data-preset-id'] === 'ptc')[0]
  const stdOpt = findAll(optimistic, n => n.props?.['data-preset-id'] === 'standard')[0]
  assert.equal(ptcOpt.props['data-active'], '', 'PTC becomes active synchronously in 0ms')
  assert.equal(stdOpt.props['data-active'], undefined, 'Standard loses active synchronously in 0ms')

  // Failure rolls back cleanly to previous active preset + shows error alert.
  failNext = true
  resolveMutate()
  await new Promise(resolve => setTimeout(resolve, 15))
  const rolledBack = harness.render()
  assert.equal(findAll(rolledBack, n => n.props?.['data-preset-id'] === 'standard')[0].props['data-active'], '')
  assert.equal(findAll(rolledBack, n => n.props?.['data-preset-id'] === 'ptc')[0].props['data-active'], undefined)
  assert.equal(findAll(rolledBack, n => n.props?.role === 'alert').length, 1)

  // Clicking footer "Set as new task default" button also switches in 0ms and persists cleanly.
  failNext = false
  const ptcCard2 = findAll(rolledBack, n => n.props?.['data-preset-id'] === 'ptc')[0]
  const footBtn = findAll(ptcCard2, n => n.type === 'button' && String(n.props?.className).includes('dsb-preset-state-btn'))[0]
  assert.ok(footBtn)
  footBtn.props.onClick({ stopPropagation: () => {} })
  const optimistic2 = harness.render()
  assert.equal(findAll(optimistic2, n => n.props?.['data-preset-id'] === 'ptc')[0].props['data-active'], '')
  resolveMutate()
  await new Promise(resolve => setTimeout(resolve, 15))
  const settled = harness.render()
  assert.equal(findAll(settled, n => n.props?.['data-preset-id'] === 'ptc')[0].props['data-active'], '')

  // Reopening AgentPresetsSettingsPage renders cached presets immediately without Loading… flash.
  const reopenHarness = createHarness(mod.AgentPresetsSettingsPage, { readOnly: false })
  const immediate = reopenHarness.render()
  assert.equal(findAll(immediate, n => n.props?.className === 'dsb-engine-loading').length, 0, 'cached Presets reopens without Loading… flash')
  assert.equal(findAll(immediate, n => n.props?.['data-preset-id'] === 'ptc')[0].props['data-active'], '')
})

test('ArchivedSessionsPage previews inactive Classic sessions and opens candidates without archiving', async () => {
  let days = null
  const calls = []
  const opened = []
  const { mod } = loadMod(async (endpoint, body) => {
    calls.push([endpoint, body?.days])
    if (endpoint === 'engine-archived-list') return { sessions: [{ id: 'archived', title: 'Already archived' }] }
    if (endpoint === 'engine-inactive-sessions-set') {
      days = body.days
      return { enabled: days !== null, days }
    }
    assert.equal(endpoint, 'engine-inactive-sessions')
    return {
      enabled: days !== null,
      days,
      sessions: days === 7 ? [{ id: 'classic', title: 'Classic notes', inactiveDays: 14 }] : [],
    }
  })
  const harness = createHarness(mod.ArchivedSessionsPage, {
    onOpenClassicSession: id => opened.push(id),
    close: () => opened.push('closed'),
  })
  const render = async () => {
    await new Promise(resolve => setImmediate(resolve))
    return harness.render()
  }
  const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0]
  harness.render()
  const off = await render()
  assert.equal(button(off, 'Off').props['aria-pressed'], true)
  assert.ok(button(off, '90 days'))
  assert.match(textOf(off), /Nothing is archived automatically\./)
  assert.doesNotMatch(textOf(off), /Classic notes/)

  button(off, '7 days').props.onClick()
  const enabled = await render()
  assert.equal(button(enabled, '7 days').props['aria-pressed'], true)
  const candidate = button(enabled, 'Classic notesInactive for 14 days')
  assert.ok(candidate)
  candidate.props.onClick()
  assert.deepEqual(opened, ['classic', 'closed'])
  assert.match(textOf(enabled), /Already archived/)
  assert.equal(findAll(enabled, n => n.type === 'button' && textOf(n) === 'Restore').length, 1)

  button(enabled, '30 days').props.onClick()
  const empty = await render()
  assert.equal(button(empty, '30 days').props['aria-pressed'], true)
  assert.match(textOf(empty), /No inactive Classic sessions\./)

  button(empty, 'Off').props.onClick()
  const disabled = await render()
  assert.equal(button(disabled, 'Off').props['aria-pressed'], true)
  assert.doesNotMatch(textOf(disabled), /No inactive Classic sessions\./)
  assert.deepEqual(calls.filter(([endpoint]) => endpoint !== 'engine-archived-list'), [
    ['engine-inactive-sessions', undefined],
    ['engine-inactive-sessions-set', 7],
    ['engine-inactive-sessions', undefined],
    ['engine-inactive-sessions-set', 30],
    ['engine-inactive-sessions', undefined],
    ['engine-inactive-sessions-set', null],
  ])
})

test('ArchivedSessionsPage clears stale candidates on timeout and retries without writing', async () => {
  let days = 7
  let timedOut = false
  const writes = []
  const { mod } = loadMod(async (endpoint, body) => {
    if (endpoint === 'engine-archived-list') return { sessions: [] }
    if (endpoint === 'engine-inactive-sessions-set') {
      writes.push(body.days)
      days = body.days
      return { enabled: true, days }
    }
    assert.equal(endpoint, 'engine-inactive-sessions')
    if (timedOut) throw new Error('Classic inactivity preview timed out')
    return { enabled: true, days, sessions: [{ id: 'old', title: 'Old notes', inactiveDays: 45 }] }
  })
  const harness = createHarness(mod.ArchivedSessionsPage)
  const render = async () => {
    await new Promise(resolve => setImmediate(resolve))
    return harness.render()
  }
  const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0]
  harness.render()
  const loaded = await render()
  assert.ok(button(loaded, 'Old notesInactive for 45 days'))

  timedOut = true
  button(loaded, '30 days').props.onClick()
  const failed = await render()
  assert.equal(button(failed, '30 days').props['aria-pressed'], true)
  assert.equal(button(failed, 'Old notesInactive for 45 days'), undefined)
  assert.doesNotMatch(textOf(failed), /No inactive Classic sessions\./)
  assert.equal(textOf(findAll(failed, n => n.props?.role === 'alert')[0]), 'Classic inactivity preview timed out')

  timedOut = false
  button(failed, 'Retry').props.onClick()
  const recovered = await render()
  assert.ok(button(recovered, 'Old notesInactive for 45 days'))
  assert.equal(findAll(recovered, n => n.props?.role === 'alert').length, 0)
  assert.deepEqual(writes, [30])
})

test('ArchivedSessionsPage lets writers turn preview Off when the first scan times out', async () => {
  const calls = []
  const { mod } = loadMod(async (endpoint, body) => {
    if (endpoint === 'engine-archived-list') return { sessions: [] }
    calls.push([endpoint, body?.days])
    if (endpoint === 'engine-inactive-sessions') throw new Error('Classic inactivity preview timed out')
    assert.equal(endpoint, 'engine-inactive-sessions-set')
    return { enabled: false, days: null }
  })
  const harness = createHarness(mod.ArchivedSessionsPage)
  const off = tree => findAll(tree, n => n.type === 'button' && textOf(n) === 'Off')[0]
  assert.equal(off(harness.render()).props.disabled, true)
  await new Promise(resolve => setImmediate(resolve))
  const failed = harness.render()
  assert.match(textOf(failed), /Classic inactivity preview timed out/)
  assert.equal(off(failed).props.disabled, false)
  assert.equal(off(failed).props['aria-pressed'], false)
  off(failed).props.onClick()

  await new Promise(resolve => setImmediate(resolve))
  const disabled = harness.render()
  assert.equal(off(disabled).props['aria-pressed'], true)
  assert.doesNotMatch(textOf(disabled), /timed out|No inactive Classic sessions\./)
  assert.deepEqual(calls, [
    ['engine-inactive-sessions', undefined],
    ['engine-inactive-sessions-set', null],
  ])
})

test('ArchivedSessionsPage lets read-only windows open candidates but not change the preview', async () => {
  const calls = []
  const opened = []
  const { mod } = loadMod(async endpoint => {
    calls.push(endpoint)
    if (endpoint === 'engine-archived-list') return { sessions: [] }
    assert.equal(endpoint, 'engine-inactive-sessions')
    return { enabled: true, days: 90, sessions: [{ id: 'old', title: 'Old notes', inactiveDays: 100 }] }
  })
  const harness = createHarness(mod.ArchivedSessionsPage, { readOnly: true, onOpenClassicSession: id => opened.push(id) })
  harness.render()
  await new Promise(resolve => setImmediate(resolve))
  const tree = harness.render()
  const control = findAll(tree, n => n.props?.['aria-label'] === 'Preview after')[0]
  const options = findAll(control, n => n.type === 'button')
  assert.equal(options.length, 4)
  assert.ok(options.every(n => n.props.disabled))
  assert.equal(options.find(n => textOf(n) === '90 days').props['aria-pressed'], true)
  options[0].props.onClick()
  findAll(tree, n => n.type === 'button' && textOf(n) === 'Old notesInactive for 100 days')[0].props.onClick()
  assert.deepEqual(opened, ['old'])
  assert.deepEqual(calls.sort(), ['engine-archived-list', 'engine-inactive-sessions'])
})

test('registerEngineSettingsPlugin registers web-search and engine-diagnostics slots and forwards props', () => {
  const { mod } = loadMod()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  mod.registerEngineSettingsPlugin(runtime)

  const sectionIds = Array.from(slots.list(mod.SETTINGS_SECTION_SLOT), entry => entry.id)
  assert.deepEqual(sectionIds, ['account', 'web-search', 'plugins', 'engine-diagnostics', 'agent-presets', 'archived-sessions'])
  assert.equal(slots.list(mod.SETTINGS_SECTION_ICON_SLOT).some(entry => entry.id === 'engine-config'), false)

  const Probe = () => {
    const bridge = mod.useDshSettingsBridge(slots, { surfaceMode: 'bot' })
    return [
      bridge.renderSlot(mod.SETTINGS_SECTION_SLOT, {}, { only: 'web-search' }),
      bridge.renderSlot(mod.SETTINGS_SECTION_SLOT, { subTarget: 'shell', openToken: 2 }, { only: 'engine-diagnostics' }),
    ]
  }
  const rendered = createHarness(Probe).render()
  const lazyNodes = findAll(rendered, n => n.type === 'lazy-stub')
  assert.equal(lazyNodes.length, 2)
  assert.equal(lazyNodes[1].props.subTarget, 'shell')
  assert.equal(lazyNodes[1].props.openToken, 2)

  const onOpenClassicSession = () => {}
  const ArchivedProbe = () => {
    const bridge = mod.useDshSettingsBridge(slots, { surfaceMode: 'agent', readOnly: true, onOpenClassicSession })
    return bridge.renderSlot(mod.SETTINGS_SECTION_SLOT, {}, { only: 'archived-sessions' })
  }
  const [archived] = findAll(createHarness(ArchivedProbe).render(), n => n.type === 'lazy-stub')
  assert.equal(archived.props.onOpenClassicSession, onOpenClassicSession)
  assert.equal(archived.props.readOnly, true)
})

test('AccountSettingsPage opens view.attempt.authorizeUrl on sign-in and supports cancel and sign-out', async () => {
  const openedUrls = []
  let view = {
    status: 'signed-out',
    links: { usageUrl: '', topUpUrl: '' },
    attempt: null,
  }
  const calls = []
  const { mod, sandbox } = loadMod(async (ep, body) => {
    calls.push([ep, body])
    if (ep === 'engine-account-state') return { available: true, view }
    if (ep === 'engine-account-signin') {
      view = {
        status: 'signing-in',
        links: { usageUrl: '', topUpUrl: '' },
        attempt: { id: 'att-1', phase: 'waiting-browser', authorizeUrl: 'https://auth.deepseek.com/oauth/start?state=abc' },
      }
      return { available: true, view }
    }
    if (ep === 'engine-account-cancel') {
      view = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
      return { available: true, view }
    }
    if (ep === 'engine-account-signout') {
      view = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
      return { available: true, view }
    }
    return {}
  })
  sandbox.window.open = (url, target, features) => { openedUrls.push([url, target, features]) }
  sandbox.window.location = { origin: 'http://127.0.0.1:4173' }

  const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const initial = harness.render()
  const signInBtn = findAll(initial, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0]
  assert.ok(signInBtn, 'Sign in button renders when signed out')

  await signInBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.deepEqual(openedUrls, [['https://auth.deepseek.com/oauth/start?state=abc&theme=light', '_blank', 'noopener,noreferrer']])

  const waiting = harness.render()
  assert.ok(findAll(waiting, n => n.type === 'button' && n.props?.['data-copy-signin-link'] !== undefined).length === 1, 'Copy sign-in link renders while waiting')
  const cancelBtn = findAll(waiting, n => n.type === 'button' && /Cancel/i.test(textOf(n)))[0]
  assert.ok(cancelBtn, 'Cancel button renders while attempt is active')
  await cancelBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  harness.render()
  assert.equal(calls.some(([ep, b]) => ep === 'engine-account-cancel' && b?.attemptId === 'att-1'), true)

  // Signed-in state exposes Sign out with confirmation step (matches DSH view.status === 'credential-stored' contract).
  view = { status: 'credential-stored', links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' }, attempt: null }
  const signedHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  signedHarness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  const signedTree = signedHarness.render()
  const signOutBtn = findAll(signedTree, n => n.type === 'button' && /Sign out/i.test(textOf(n)))[0]
  assert.ok(signOutBtn)
  await signOutBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  const confirmTree = signedHarness.render()
  const confirmBtn = findAll(confirmTree, n => n.type === 'button' && n.props?.['data-confirm-signout'] !== undefined)[0]
  assert.ok(confirmBtn, 'Sign out requires confirmation step')
  await confirmBtn.props.onClick()
  assert.equal(calls.some(([ep]) => ep === 'engine-account-signout'), true)
})

test('Agent loop and Shell settings use explicit Save/Discard/Reset with validation instead of committing on blur', async () => {
  const calls = []
  let maxTurns = 30
  let maxTurnsUserSet = true
  let rev = 2
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [{
          ns: 'agent-loop',
          autoGenerate: true,
          revision: rev,
          value: { maxParallelToolCalls: maxTurns },
          base: { maxParallelToolCalls: 10 },
          user: maxTurnsUserSet ? { maxParallelToolCalls: maxTurns } : {},
          secrets: [],
          schema: {
            type: 'object',
            dict: { maxParallelToolCalls: { type: 'number', meta: { default: 10, min: 1, max: 100 } } },
          },
        }],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      rev += 1
      for (const op of payload.ops) {
        if (op.op === 'set' && op.path[0] === 'maxParallelToolCalls') {
          maxTurns = op.value
          maxTurnsUserSet = true
        } else if (op.op === 'unset' && op.path[0] === 'maxParallelToolCalls') {
          maxTurns = 10
          maxTurnsUserSet = false
        }
      }
      return {
        ns: 'agent-loop',
        autoGenerate: true,
        revision: rev,
        value: { maxParallelToolCalls: maxTurns },
        base: { maxParallelToolCalls: 10 },
        user: maxTurnsUserSet ? { maxParallelToolCalls: maxTurns } : {},
        secrets: [],
        schema: {
          type: 'object',
          dict: { maxParallelToolCalls: { type: 'number', meta: { default: 10, min: 1, max: 100 } } },
        },
      }
    }
    return {}
  })

  const harness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false, subTarget: 'agent-loop', openToken: 1 })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  let tree = harness.render({ readOnly: false, subTarget: 'agent-loop', openToken: 1 })

  const input = () => findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Max parallel tool calls')[0]
  const saveBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  const discardBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Discard')[0]
  const resetBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Reset')[0]

  assert.equal(saveBtn().props.disabled, true, 'Save disabled when clean')
  assert.equal(discardBtn().props.disabled, true, 'Discard disabled when clean')

  // Editing value stages draft without committing immediately.
  input().props.onChange({ target: { value: '45' } })
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.equal(calls.some(([ep]) => ep === 'engine-settings-mutate'), false, 'editing must not commit on change/blur')
  assert.equal(saveBtn().props.disabled, false)
  assert.equal(discardBtn().props.disabled, false)

  // Invalid number shows alert and disables Save while keeping Discard enabled.
  input().props.onChange({ target: { value: '500' } })
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.equal(saveBtn().props.disabled, true)
  assert.equal(discardBtn().props.disabled, false)
  assert.ok(findAll(tree, n => n.props?.role === 'alert' && /at most 100/.test(textOf(n))).length >= 1)

  // Discard restores original value cleanly.
  discardBtn().props.onClick()
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.equal(input().props.value, '30')
  assert.equal(saveBtn().props.disabled, true)

  // Edit valid value and click Save -> commits batch.
  input().props.onChange({ target: { value: '42' } })
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  saveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.deepEqual(
    structuredClone(calls.filter(([ep]) => ep === 'engine-settings-mutate')),
    [['engine-settings-mutate', { ns: 'agent-loop', ops: [{ op: 'set', path: ['maxParallelToolCalls'], value: 42 }], expectedRevision: 2 }]],
  )
  assert.ok(textOf(tree).includes('Saved'))

  // Reset stages unset op and commits on Save.
  assert.ok(resetBtn(), 'Reset button visible for user-overridden field')
  resetBtn().props.onClick()
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.equal(input().props.value, '10')
  saveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  tree = harness.render({ readOnly: false, subTarget: 'agent-loop' })
  assert.deepEqual(
    structuredClone(calls.filter(([ep]) => ep === 'engine-settings-mutate').at(-1)),
    ['engine-settings-mutate', { ns: 'agent-loop', ops: [{ op: 'unset', path: ['maxParallelToolCalls'] }], expectedRevision: 3 }],
  )
})

test('WebSearchDetailForm loads registered providers and saves provider config before web selection', async () => {
  const mutated = []
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-web-providers') {
      return {
        available: true,
        search: [
          { id: 'deepseek-search-api', title: 'DeepSeek Search API', kind: 'search', available: true },
          { id: 'deepseek-official', title: 'DeepSeek Messages', kind: 'search', available: true },
        ],
        fetch: [
          { id: 'http', title: 'Direct HTTP', kind: 'fetch', available: true },
          { id: 'deepseek-fetch-api', title: 'DeepSeek Fetch API', kind: 'fetch', available: true },
        ],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web', autoGenerate: true, revision: 1, value: { searchProvider: '', fetchProvider: '' }, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-deepseek-api', autoGenerate: true, revision: 2, value: { count: 10, searchBilling: 'auto', fetchBilling: 'auto' }, base: { count: 10 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-search-deepseek', autoGenerate: true, revision: 3, value: { maxUses: 5, baseURL: '' }, base: { maxUses: 5 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      return { ns: payload.ns, revision: payload.expectedRevision + 1, value: {}, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } }
    }
    return {}
  })

  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false })

  // Open Search provider SelectMenu and choose DeepSeek Search API.
  const searchTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Search provider')[0]
  assert.ok(searchTrigger)
  if (searchTrigger.props.ref) {
    searchTrigger.props.ref.current = {
      getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }),
      focus() {},
    }
  }
  searchTrigger.props.onClick({ detail: 1 })
  tree = harness.render({ readOnly: false })
  tree = harness.render({ readOnly: false })
  const opt = findAll(tree, n => n.props?.role === 'option' && textOf(n) === 'DeepSeek Search API')[0]
  assert.ok(opt, 'registered DeepSeek Search API appears in provider picker')
  opt.props.onClick()
  tree = harness.render({ readOnly: false })

  // Legacy-only field disappears when deepseek-search-api is selected, while Results per search remains.
  assert.equal(textOf(tree).includes('Max searches per request'), false)
  const countInput = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Results per search')[0]
  assert.ok(countInput)
  countInput.props.onChange({ target: { value: '20' } })
  tree = harness.render({ readOnly: false })

  // Save commits provider config (`web-deepseek-api`) BEFORE `web` provider selection!
  const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  saveBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(Array.from(mutated, m => m.ns), ['web-deepseek-api', 'web'])
  assert.deepEqual(structuredClone(mutated[0].ops), [{ op: 'set', path: ['count'], value: 20 }])
  assert.deepEqual(structuredClone(mutated[1].ops), [{ op: 'set', path: ['searchProvider'], value: 'deepseek-search-api' }])
})

test('Classic mode shows Subagents settings with model allowlist while Bot mode keeps subagents banned', async () => {
  const mutated = []
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-model-catalog') {
      return {
        available: true,
        partial: false,
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }] }],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'subagent', autoGenerate: true, revision: 1, value: { maxDepth: 1, maxActiveSubagents: 4 }, base: { maxDepth: 1, maxActiveSubagents: 4 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'subagent-model-selection-settings', autoGenerate: true, revision: 1, value: { enabled: false, allowedModels: [] }, base: { enabled: false, allowedModels: [] }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      return { ns: payload.ns, revision: payload.expectedRevision + 1, value: {}, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } }
    }
    return {}
  })

  assert.equal(mod.isBannedNamespace('subagent', 'bot'), true)
  assert.equal(mod.isBannedNamespace('subagent', 'agent'), false)
  assert.equal(mod.isBannedNamespace('subagent-model-selection-settings', 'bot'), true)
  assert.equal(mod.isBannedNamespace('subagent-model-selection-settings', 'agent'), false)

  // Bot mode: Subagents hidden even if subTarget='subagent'.
  const botHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false, surfaceMode: 'bot', subTarget: 'subagent', openToken: 1 })
  botHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const botTree = botHarness.render({ readOnly: false, surfaceMode: 'bot', subTarget: 'subagent', openToken: 1 })
  assert.equal(findAll(botTree, n => n.props?.['data-builtin-config'] === 'subagent').length, 0)

  // Classic mode: Subagents accordion appears inside expanded Engine diagnostics and opens limits + model allowlist.
  const classicHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false, surfaceMode: 'agent', openToken: 1 })
  classicHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = classicHarness.render({ readOnly: false, surfaceMode: 'agent', openToken: 1 })
  const subBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'subagent')[0]
  assert.ok(subBtn, 'Subagents config button renders in Classic mode Engine diagnostics')
  subBtn.props.onClick()
  tree = classicHarness.render({ readOnly: false, surfaceMode: 'agent', openToken: 1 })
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'subagent')[0].props['aria-expanded'], true)

  // Enable model selection -> loads catalog, warns until a model is picked, then saves both namespaces.
  const toggle = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'Allow agents to choose models for subagents')[0]
  assert.ok(toggle)
  toggle.props.onClick()
  tree = classicHarness.render({ readOnly: false, surfaceMode: 'agent', openToken: 1 })
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = classicHarness.render({ readOnly: false, surfaceMode: 'agent', openToken: 1 })
  assert.ok(textOf(tree).includes('Select at least one model'))
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0].props.disabled, true)

  const checkbox = findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox')[0]
  assert.ok(checkbox, 'catalog model checkbox rendered')
  checkbox.props.onChange()
  const depthInput = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Max depth')[0]
  depthInput.props.onChange({ target: { value: '2' } })
  tree = classicHarness.render({ readOnly: false, surfaceMode: 'agent', openToken: 1 })

  const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  assert.equal(saveBtn.props.disabled, false)
  saveBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(Array.from(mutated, m => m.ns), ['subagent', 'subagent-model-selection-settings'])
  assert.deepEqual(structuredClone(mutated[0].ops), [{ op: 'set', path: ['maxDepth'], value: 2 }])
  assert.deepEqual(structuredClone(mutated[1].ops), [
    { op: 'set', path: ['enabled'], value: true },
    { op: 'set', path: ['allowedModels'], value: [{ provider: 'deepseek', model: 'deepseek-chat' }] },
  ])
})

test('Subagent model selection shows provider routes, keeps unchecked unavailable routes during draft, toggles per provider, and detects revision conflicts', async () => {
  const mutated = []
  let modelRevision = 3
  let rejectStale = false
  const storedModels = [
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'legacy', model: 'retired-1' },
  ]
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-model-catalog') {
      return {
        available: true,
        partial: true,
        groups: [
          { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5', name: 'GPT-5' }, { id: 'gpt-4o', name: 'GPT-4o' }] },
          { id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude-4', name: 'Claude 4' }] },
        ],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'subagent', autoGenerate: true, revision: 2, value: { maxDepth: 2, maxActiveSubagents: 8 }, base: { maxDepth: 2, maxActiveSubagents: 8 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'subagent-model-selection-settings', autoGenerate: true, revision: modelRevision, value: { enabled: true, allowedModels: storedModels }, base: { enabled: false, allowedModels: [] }, user: { enabled: true, allowedModels: storedModels }, secrets: [], schema: { type: 'object', dict: {} } },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      if (rejectStale) {
        const err = new Error('stale revision')
        err.code = 'bot/stale'
        modelRevision += 1
        throw err
      }
      modelRevision += 1
      return { ns: payload.ns, revision: modelRevision, value: { enabled: true, allowedModels: storedModels }, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } }
    }
    return {}
  })

  const diagProps = { readOnly: false, surfaceMode: 'agent', subTarget: 'subagent', openToken: 1 }
  const harness = createHarness(mod.EngineDiagnosticsSection, diagProps)
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  let tree = harness.render(diagProps)
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(diagProps)

  // 1. Shows exact route subtitle `${providerName} · ${provider}/${model}` and Saved-but-unavailable group
  const fullText = textOf(tree)
  assert.ok(fullText.includes('OpenAI · openai/gpt-5'), 'shows providerName · provider/model route')
  assert.ok(fullText.includes('Saved but currently unavailable'), 'shows Unavailable group heading')
  assert.ok(fullText.includes('legacy/retired-1'), 'shows unavailable route id')

  // 2. Per-provider Select all selects every model in Anthropic group
  const selectAllBtns = findAll(tree, n => n.type === 'button' && n.props?.['data-subagent-provider-toggle'] === 'anthropic')
  assert.equal(selectAllBtns.length, 1, 'per-provider toggle button exists')
  selectAllBtns[0].props.onClick()
  tree = harness.render(diagProps)

  // 3. Unchecking an unavailable route keeps it rendered (unchecked) during the draft
  const unavailCheckbox = findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox' && n.props?.['data-route-key'] === 'legacy/retired-1')[0]
  assert.ok(unavailCheckbox, 'unavailable route checkbox exists')
  assert.equal(unavailCheckbox.props.checked, true)
  unavailCheckbox.props.onChange()
  tree = harness.render(diagProps)
  const unavailAfter = findAll(tree, n => n.type === 'input' && n.props?.type === 'checkbox' && n.props?.['data-route-key'] === 'legacy/retired-1')[0]
  assert.ok(unavailAfter, 'unchecked unavailable route remains visible in draft')
  assert.equal(unavailAfter.props.checked, false)

  // 4. Stale save conflict sets conflicted banner, passes captured draftRevision, and disables Save until Discard
  rejectStale = true
  const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  assert.equal(saveBtn.props.disabled, false)
  saveBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(diagProps)
  assert.equal(mutated[0].expectedRevision, 3, 'sends captured draft revision')
  assert.ok(textOf(tree).includes('Settings changed elsewhere'), 'shows revision conflict banner')
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0].props.disabled, true, 'Save disabled while conflicted')
})

test('PluginsSettingsPage surfaces failed UI plugins with Retry button and EngineDiagnosticsSection re-expands on repeated openToken jumps', async () => {
  const { mod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'bash-sandbox', autoGenerate: true, revision: 1, value: { timeoutMs: 60000 }, secrets: [], schema: { type: 'object', dict: { timeoutMs: { type: 'number', meta: { default: 60000 } } } } },
        ],
      }
    }
    return {}
  })

  // Failed UI plugin shows up in Settings -> Plugins with live Retry button.
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  let shouldFail = true
  runtime.use({ id: 'ext.ui-broken', name: 'Broken panel' }, () => {
    if (shouldFail) throw new Error('init crashed')
  })
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.ui-broken').status, 'error')

  const plugHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false, runtime })
  plugHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let plugTree = plugHarness.render({ readOnly: false, runtime })
  const brokenRow = findAll(plugTree, n => n.props?.['data-ui-plugin'] === 'ext.ui-broken')[0]
  assert.ok(brokenRow, 'failed UI plugin row appears in Settings -> Plugins')
  assert.ok(textOf(brokenRow).includes('init crashed'))
  const retryBtn = findAll(brokenRow, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn)
  shouldFail = false
  retryBtn.props.onClick()
  plugTree = plugHarness.render({ readOnly: false, runtime })
  assert.equal(runtime.getSnapshot().find(p => p.id === 'ext.ui-broken').status, 'active')
  assert.equal(findAll(plugTree, n => n.props?.['data-ui-plugin'] === 'ext.ui-broken').length, 0)

  // EngineDiagnosticsSection starts collapsed, opens when openToken bumps, can be collapsed manually, and re-opens on next jump.
  const diagHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false, subTarget: null, openToken: 0 })
  let diagTree = diagHarness.render({ readOnly: false, subTarget: null, openToken: 0 })
  assert.equal(findAll(diagTree, n => n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0].props['aria-expanded'], false)

  diagHarness.render({ readOnly: false, subTarget: 'shell', openToken: 1 })
  await new Promise(resolve => setTimeout(resolve, 20))
  diagTree = diagHarness.render({ readOnly: false, subTarget: 'shell', openToken: 1 })
  assert.equal(findAll(diagTree, n => n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0].props['aria-expanded'], true)
  assert.equal(findAll(diagTree, n => n.props?.['data-builtin-config'] === 'shell')[0].props['aria-expanded'], true)

  findAll(diagTree, n => n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0].props.onClick()
  diagTree = diagHarness.render({ readOnly: false, subTarget: 'shell', openToken: 1 })
  assert.equal(findAll(diagTree, n => n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0].props['aria-expanded'], false)

  diagHarness.render({ readOnly: false, subTarget: 'shell', openToken: 2 })
  diagTree = diagHarness.render({ readOnly: false, subTarget: 'shell', openToken: 2 })
  assert.equal(findAll(diagTree, n => n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0].props['aria-expanded'], true)
})

test('Engine settings staged forms preserve unsaved drafts across revalidation, secret saves, partial multi-namespace failures, and hidden provider switches', async () => {
  let failWebNs = true
  let apiRev = 2
  let legacyRev = 3
  let webRev = 1
  const mutated = []
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-web-providers') {
      return {
        available: true,
        search: [
          { id: 'deepseek-search-api', title: 'DeepSeek Search API', kind: 'search', available: true },
          { id: 'deepseek-official', title: 'DeepSeek Messages', kind: 'search', available: true },
        ],
        fetch: [{ id: 'http', title: 'Direct HTTP', kind: 'fetch', available: true }],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web', autoGenerate: true, revision: webRev, value: { searchProvider: '', fetchProvider: '' }, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-deepseek-api', autoGenerate: true, revision: apiRev, value: { count: 10, searchBilling: 'auto', fetchBilling: 'auto' }, base: { count: 10 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          {
            ns: 'web-search-deepseek',
            autoGenerate: true,
            revision: legacyRev,
            value: { maxUses: 5, baseURL: '' },
            base: { maxUses: 5 },
            user: {},
            secrets: [{ path: ['apiKey'], set: false }],
            schema: { type: 'object', dict: { apiKey: { type: 'string', meta: { role: 'secret' } } } },
          },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      if (payload.ns === 'web-search-deepseek') {
        legacyRev += 1
        return {
          ns: 'web-search-deepseek',
          autoGenerate: true,
          revision: legacyRev,
          value: { maxUses: 5, baseURL: '' },
          base: { maxUses: 5 },
          user: {},
          secrets: [{ path: ['apiKey'], set: true }],
          schema: { type: 'object', dict: { apiKey: { type: 'string', meta: { role: 'secret' } } } },
        }
      }
      if (payload.ns === 'web-deepseek-api') {
        apiRev += 1
        return {
          ns: 'web-deepseek-api',
          autoGenerate: true,
          revision: apiRev,
          value: { count: 25, searchBilling: 'auto', fetchBilling: 'auto' },
          base: { count: 10 },
          user: { count: 25 },
          secrets: [],
          schema: { type: 'object', dict: {} },
        }
      }
      if (payload.ns === 'web' && failWebNs) {
        throw new Error('web write failed')
      }
      webRev += 1
      return { ns: 'web', autoGenerate: true, revision: webRev, value: { searchProvider: 'deepseek-search-api', fetchProvider: '' }, base: {}, user: { searchProvider: 'deepseek-search-api' }, secrets: [], schema: { type: 'object', dict: {} } }
    }
    return {}
  })

  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false })

  const pickSearchProvider = (label) => {
    const trigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Search provider')[0]
    if (trigger.props.ref) {
      trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }), focus() {} }
    }
    trigger.props.onClick({ detail: 1 })
    tree = harness.render({ readOnly: false })
    tree = harness.render({ readOnly: false })
    const opt = findAll(tree, n => n.props?.role === 'option' && textOf(n) === label)[0]
    assert.ok(opt, `option ${label} exists`)
    opt.props.onClick()
    tree = harness.render({ readOnly: false })
  }

  // 1. Switch to DeepSeek Messages search, edit Base URL, then save secret API key -> revision bumps, unsaved Base URL draft MUST survive!
  pickSearchProvider('DeepSeek Messages search')
  const baseUrlInput = () => findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Base URL')[0]
  baseUrlInput().props.onChange({ target: { value: 'https://custom.example' } })
  tree = harness.render({ readOnly: false })
  const secretInput = findAll(tree, n => n.type === 'input' && n.props?.type === 'password')[0]
  secretInput.props.onChange({ target: { value: 'sk-secret-123' } })
  tree = harness.render({ readOnly: false })
  // First Save button belongs to SchemaSecretField inline control.
  const secretSaveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  secretSaveBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.equal(baseUrlInput().props.value, 'https://custom.example', 'secret save must NOT wipe unsaved Base URL draft')

  // 2. Switch to DeepSeek Search API, enter invalid Results per search ('999'), then switch back to DeepSeek Messages -> hidden invalid count must NOT block Save!
  pickSearchProvider('DeepSeek Search API')
  const countInput = () => findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Results per search')[0]
  countInput().props.onChange({ target: { value: '999' } })
  tree = harness.render({ readOnly: false })
  const formSaveBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Save').at(-1)
  assert.equal(formSaveBtn().props.disabled, true, 'visible invalid count disables Save')

  pickSearchProvider('DeepSeek Messages search')
  assert.equal(formSaveBtn().props.disabled, false, 'switching away from provider hides its error and unblocks Save')

  // 3. Switch to DeepSeek Search API with valid count=25; save -> web-deepseek-api succeeds, web fails -> web draft MUST stay unsaved!
  pickSearchProvider('DeepSeek Search API')
  countInput().props.onChange({ target: { value: '25' } })
  tree = harness.render({ readOnly: false })
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.ok(textOf(tree).includes('web write failed'))
  // Search provider selection (in failed 'web' ns) MUST still be preserved and Save still enabled to retry!
  const searchTriggerAfterFail = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Search provider')[0]
  assert.ok(textOf(searchTriggerAfterFail).includes('DeepSeek Search API'), 'failed namespace draft must survive partial multi-namespace save')
  assert.equal(formSaveBtn().props.disabled, false, 'Save stays enabled to retry failed namespace')

  // Retry Save now succeeds for 'web' only (web-deepseek-api already saved and cleared!).
  failWebNs = false
  mutated.length = 0
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.deepEqual(Array.from(mutated, m => m.ns), ['web'], 'retry commits only the previously failed namespace')
  assert.equal(formSaveBtn().props.disabled, true)
})

test('WebSearchDetailForm preserves unsaved hidden provider edits across full and partial saves', async () => {
  let failWebNs = false
  let apiState = { count: 10, searchBilling: 'auto', fetchBilling: 'auto' }
  let webState = { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' }
  let apiRev = 1
  let webRev = 1
  const mutated = []

  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-web-providers') {
      return {
        available: true,
        search: [
          { id: 'deepseek-search-api', title: 'DeepSeek Search API', kind: 'search', available: true },
          { id: 'deepseek-official', title: 'DeepSeek Messages', kind: 'search', available: true },
        ],
        fetch: [
          { id: 'http', title: 'Direct HTTP', kind: 'fetch', available: true },
          { id: 'deepseek-fetch-api', title: 'DeepSeek Fetch API', kind: 'fetch', available: true },
        ],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web', autoGenerate: true, revision: webRev, value: { ...webState }, base: {}, user: { ...webState }, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-deepseek-api', autoGenerate: true, revision: apiRev, value: { ...apiState }, base: { count: 10, searchBilling: 'auto', fetchBilling: 'auto' }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-search-deepseek', autoGenerate: true, revision: 1, value: { maxUses: 5, baseURL: '' }, base: { maxUses: 5 }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      if (payload.ns === 'web-deepseek-api') {
        apiRev += 1
        for (const op of payload.ops) {
          if (op.op === 'set') apiState[op.path[0]] = op.value
        }
        return { ns: 'web-deepseek-api', autoGenerate: true, revision: apiRev, value: { ...apiState }, base: { count: 10, searchBilling: 'auto', fetchBilling: 'auto' }, user: { ...apiState }, secrets: [], schema: { type: 'object', dict: {} } }
      }
      if (payload.ns === 'web') {
        if (failWebNs) throw new Error('web save rejected')
        webRev += 1
        for (const op of payload.ops) {
          if (op.op === 'set') webState[op.path[0]] = op.value
        }
        return { ns: 'web', autoGenerate: true, revision: webRev, value: { ...webState }, base: {}, user: { ...webState }, secrets: [], schema: { type: 'object', dict: {} } }
      }
    }
    return {}
  })

  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false })

  const pickMenu = (ariaLabel, optionText) => {
    const trigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === ariaLabel)[0]
    assert.ok(trigger, `trigger ${ariaLabel} exists`)
    if (trigger.props.ref) {
      trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }), focus() {} }
    }
    trigger.props.onClick({ detail: 1 })
    tree = harness.render({ readOnly: false })
    tree = harness.render({ readOnly: false })
    const opt = findAll(tree, n => n.props?.role === 'option' && textOf(n) === optionText)[0]
    assert.ok(opt, `option ${optionText} exists`)
    opt.props.onClick()
    tree = harness.render({ readOnly: false })
  }

  // 1. Edit Results per search (count=18) under DeepSeek Search API, then switch Search provider to DeepSeek Messages
  //    AND edit Fetch billing (same `web-deepseek-api` namespace!).
  const countInput = () => findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Results per search')[0]
  countInput().props.onChange({ target: { value: '18' } })
  tree = harness.render({ readOnly: false })
  pickMenu('Search provider', 'DeepSeek Messages search')
  pickMenu('Fetch billing', 'API key')

  // 2. Partial save: `web-deepseek-api` saves ONLY `fetchBilling`, `web` fails.
  //    Hidden `web-deepseek-api:count` draft MUST NOT be wiped even though its namespace partially succeeded!
  failWebNs = true
  const formSaveBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Save').at(-1)
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.deepEqual(
    structuredClone(mutated.find(m => m.ns === 'web-deepseek-api').ops),
    [{ op: 'set', path: ['fetchBilling'], value: 'api-key' }],
    'hidden count must not be submitted',
  )

  // 3. Retry Save (full success `ok === true`) while DeepSeek Messages is active.
  //    Hidden `count=18` draft MUST STILL survive full save!
  failWebNs = false
  mutated.length = 0
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.deepEqual(Array.from(mutated, m => m.ns), ['web'])
  assert.equal(formSaveBtn().props.disabled, true, 'Save disabled after visible changes saved')

  // 4. Switch back to DeepSeek Search API -> hidden draft `18` is still intact and ready to save!
  pickMenu('Search provider', 'DeepSeek Search API')
  assert.equal(countInput().props.value, '18', 'hidden Results per search draft survives both partial and full saves')
  assert.equal(formSaveBtn().props.disabled, false)
})

test('WebSearchDetailForm labels registered auto fetch provider as Automatic without duplicates', async () => {
  const { mod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-web-providers') {
      return {
        available: true,
        search: [{ id: 'auto', kind: 'search', available: true }],
        fetch: [
          { id: 'auto', kind: 'fetch', available: true },
          { id: 'http', kind: 'fetch', available: true },
          { id: 'deepseek-fetch-api', kind: 'fetch', available: true },
        ],
      }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        namespaces: [
          { ns: 'web', autoGenerate: true, revision: 1, value: { searchProvider: 'auto', fetchProvider: 'auto' }, base: { searchProvider: 'auto', fetchProvider: 'auto' }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
        ],
      }
    }
    return {}
  })
  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false })
  const fetchTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Fetch provider')[0]
  assert.ok(fetchTrigger)
  if (fetchTrigger.props.ref) {
    fetchTrigger.props.ref.current = {
      getBoundingClientRect: () => ({ left: 400, right: 620, top: 240, bottom: 272, width: 220, height: 32 }),
      focus() {},
    }
  }
  fetchTrigger.props.onClick({ detail: 1 })
  tree = harness.render({ readOnly: false })
  const labels = findAll(tree, n => n.props?.role === 'option').map(n => textOf(n))
  assert.deepEqual(labels, ['Automatic', 'Direct HTTP', 'DeepSeek Fetch API'])
})

test('extractSchemaFields preserves array/dict/tuple/union/any fields as config-file entries and renders Edit in config file action', async () => {
  const calls = []
  const complexSchema = {
    type: 'object',
    dict: {
      timeoutMs: { type: 'number', meta: { default: 30000 } },
      allowedHosts: { type: 'array', inner: { type: 'string' }, meta: {} },
      extraHeaders: { type: 'dict', inner: { type: 'string' }, meta: {} },
      bounds: { type: 'tuple', list: [{ type: 'number' }, { type: 'number' }], meta: {} },
      auth: { type: 'union', list: [{ type: 'string' }, { type: 'object', dict: { token: { type: 'string' } } }], meta: {} },
      rawOptions: { type: 'any', meta: {} },
      fixedTag: { type: 'const', value: 'v1', meta: {} },
      hiddenArray: { type: 'array', inner: { type: 'string' }, meta: { hidden: true } },
    },
  }
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        documentPath: '/tmp/profile/cordis.patch.yml',
        namespaces: [{
          ns: 'custom-plugin',
          autoGenerate: true,
          revision: 1,
          value: { timeoutMs: 30000, allowedHosts: ['example.com'], extraHeaders: { 'x-a': '1' } },
          base: { timeoutMs: 30000 },
          user: {},
          secrets: [],
          schema: complexSchema,
        }],
      }
    }
    if (endpoint === 'engine-settings-open-file') {
      return { ok: true, path: '/tmp/profile/cordis.patch.yml' }
    }
    return {}
  })

  const fields = mod.extractSchemaFields(complexSchema, { timeoutMs: 30000 }, [], 'custom-plugin')
  assert.deepEqual(
    Array.from(fields, f => [Array.from(f.path).join('.'), f.kind]),
    [
      ['timeoutMs', 'number'],
      ['allowedHosts', 'config-file'],
      ['extraHeaders', 'config-file'],
      ['bounds', 'config-file'],
      ['auth', 'config-file'],
      ['rawOptions', 'config-file'],
    ],
  )

  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false, subTarget: 'custom-plugin' })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false, subTarget: 'custom-plugin' })
  const editBtns = findAll(tree, n => n.type === 'button' && textOf(n) === 'Edit in config file')
  assert.equal(editBtns.length, 5, 'each complex field renders an Edit in config file button')
  assert.equal(editBtns[0].props.disabled, false)
  // Form stays clean (Save disabled) because config-file fields are not staged.
  const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  assert.equal(saveBtn.props.disabled, true)

  editBtns[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.some(([ep]) => ep === 'engine-settings-open-file'), true, 'clicking Edit in config file calls engine-settings-open-file')

  // Read-only window disables the Edit in config file button.
  const roHarness = createHarness(mod.PluginsSettingsPage, { readOnly: true, subTarget: 'custom-plugin' })
  roHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const roTree = roHarness.render({ readOnly: true, subTarget: 'custom-plugin' })
  const roEditBtns = findAll(roTree, n => n.type === 'button' && textOf(n) === 'Edit in config file')
  assert.equal(roEditBtns.length, 5)
  assert.equal(roEditBtns.every(btn => btn.props.disabled === true), true, 'read-only window disables Edit in config file')
})

test('extractSchemaFields emits config-file fallback for root non-object schemas and conditional intersect+union branches, and config-file-only groups hide Save/Discard bar', async () => {
  const rootDictSchema = { type: 'dict', inner: { type: 'string' }, meta: {} }
  const rootEmptyObjSchema = { type: 'object', dict: {}, meta: {} }
  const conditionalIntersectSchema = {
    type: 'intersect',
    list: [
      { type: 'object', dict: { mode: { type: 'union', list: [{ type: 'const', value: 'http' }, { type: 'const', value: 'stdio' }] } } },
      {
        type: 'union',
        list: [
          { type: 'object', dict: { mode: { type: 'const', value: 'http' }, url: { type: 'string' } } },
          { type: 'object', dict: { mode: { type: 'const', value: 'stdio' }, command: { type: 'string' } } },
        ],
      },
    ],
  }

  const { mod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: false,
        documentPath: '/tmp/profile/cordis.patch.yml',
        namespaces: [{
          ns: 'mcp-manager',
          autoGenerate: true,
          revision: 1,
          value: { servers: {} },
          base: {},
          user: {},
          secrets: [],
          schema: { type: 'object', dict: { servers: { type: 'dict', inner: { type: 'any' } } } },
        }],
      }
    }
    return {}
  })

  // Empty root object stays empty (plugin has no settings).
  assert.deepEqual(Array.from(mod.extractSchemaFields(rootEmptyObjSchema, {}, [], 'empty-plugin')), [])

  // Root-level non-object schema emits a single config-file fallback entry.
  const dictFields = mod.extractSchemaFields(rootDictSchema, { a: '1' }, [], 'env-map')
  assert.deepEqual(Array.from(dictFields, f => [f.key, f.kind, f.schemaType]), [['__root__', 'config-file', 'dict']])

  // Root intersect with a conditional union branch preserves inline fields AND emits a config-file fallback for the union branch.
  const condFields = mod.extractSchemaFields(conditionalIntersectSchema, { mode: 'http' }, [], 'transport')
  assert.deepEqual(Array.from(condFields, f => [f.key, f.kind]), [['mode', 'select'], ['__root__', 'config-file']])

  // Depth-4 non-empty object collapses into one config-file row instead of expanding into per-child rows,
  // while a depth-4 primitive stays inline.
  const depth4Schema = {
    type: 'object',
    dict: {
      l1: {
        type: 'object',
        dict: {
          l2: {
            type: 'object',
            dict: {
              l3: {
                type: 'object',
                dict: {
                  flag: { type: 'boolean', meta: { default: false } },
                  deepObj: {
                    type: 'object',
                    dict: {
                      a: { type: 'string' },
                      b: { type: 'number' },
                      c: { type: 'boolean' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  }
  const depth4Fields = mod.extractSchemaFields(depth4Schema, {}, [], 'deep-plugin')
  assert.deepEqual(
    Array.from(depth4Fields, f => [Array.from(f.path).join('.'), f.kind]),
    [
      ['l1.l2.l3.flag', 'boolean'],
      ['l1.l2.l3.deepObj', 'config-file'],
    ],
  )

  // Group containing ONLY config-file fields hides the Save/Discard bar, and read-only profile disables Edit in config file.
  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false, subTarget: 'mcp-manager' })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const tree = harness.render({ readOnly: false, subTarget: 'mcp-manager' })
  const editBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Edit in config file')[0]
  assert.ok(editBtn, 'config-file-only group renders Edit in config file')
  assert.equal(editBtn.props.disabled, true, 'read-only profile (writable: false) disables Edit in config file')
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Save').length, 0, 'config-file-only group hides Save button')
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === 'Discard').length, 0, 'config-file-only group hides Discard button')
})

test('Desktop PluginsSettingsPage hides disabled desktop-unsupported bundles while surfacing already-enabled ones under Installed plugins so users can disable them', async () => {
  const desktopUnsupported = [
    '@deepseek-ai/dsh-experimental-inspector-profile',
    '@deepseek-ai/dsh-experimental-cot-translation-bundle',
    '@deepseek-ai/dsh-experimental-plugin-market-bundle',
    '@deepseek-ai/dsh-experimental-liveshare',
    '@deepseek-ai/dsh-experimental-forge-bundle',
    '@deepseek-ai/dsh-personalized-recommendations',
    '@deepseek-ai/dsh-deepseek-chat-import',
  ]
  const toggled = []
  let liveshareEnabled = true
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-settings-list') return { available: true, writable: true, namespaces: [] }
    if (endpoint === 'engine-plugins-toggle-bundle') {
      toggled.push(payload)
      if (payload.name === '@deepseek-ai/dsh-experimental-liveshare') liveshareEnabled = payload.enabled
      return { changed: true, application: 'applied' }
    }
    if (endpoint === 'engine-plugins-list') {
      return {
        available: true,
        bundles: [
          {
            name: '@deepseek-ai/dsh-experimental-liveshare',
            official: true,
            availability: 'builtin',
            installed: true,
            enabled: liveshareEnabled,
            removable: false,
            meta: { title: 'Live share', description: 'Share live session' },
            rows: [],
          },
          {
            name: '@deepseek-ai/dsh-experimental-inspector-profile',
            official: true,
            availability: 'builtin',
            installed: true,
            enabled: false,
            removable: false,
            meta: { title: 'Inspector', description: 'Web inspector' },
            rows: [],
          },
          {
            name: '@deepseek-ai/dsh-base',
            official: true,
            availability: 'builtin',
            installed: true,
            enabled: true,
            removable: false,
            rows: [],
          },
        ],
        plugins: [],
      }
    }
    return {}
  })

  for (const name of desktopUnsupported) {
    assert.equal(mod.isExcludedBundle(name), true, `${name} must be hidden when disabled`)
    assert.equal(mod.isExcludedBundle({ name, enabled: false }), true, `${name} must be hidden when enabled=false`)
    assert.equal(mod.isExcludedBundle({ name, installed: false, enabled: false, error: { code: 'unsupported-platform' } }), true, `${name} must stay hidden when not installed even if errored`)
    assert.equal(mod.isExcludedBundle({ name, installed: true, enabled: false, error: { code: 'incompatible-version' } }), false, `${name} must stay visible when installed and errored`)
    assert.equal(mod.isExcludedBundle({ name, enabled: true }), false, `${name} must remain visible when already enabled`)
  }
  // Internal / banned bundles stay hidden even when enabled.
  assert.equal(mod.isExcludedBundle({ name: '@deepseek-ai/dsh-base', enabled: true }), true)
  assert.equal(mod.isExcludedBundle({ name: '@deepseek-ai/dsh-subagent-codex', enabled: true }), true)
  for (const keep of [
    '@deepseek-ai/dsh-experimental-voice-input-bundle',
    '@deepseek-ai/dsh-experimental-auto-review',
    '@deepseek-ai/dsh-cua-bundle',
    '@deepseek-ai/dsh-experimental-session-search',
    '@deepseek-ai/dsh-experimental-session-titles-bundle',
    '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  ]) {
    assert.equal(mod.isExcludedBundle(keep), false, `${keep} must stay available on desktop`)
  }

  // Already-enabled liveshare renders under Installed plugins with a working Switch; disabled inspector stays hidden;
  // once liveshare is toggled off, it disappears from Installed and optional lists.
  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render()
  const liveshareRow = findAll(tree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-liveshare')[0]
  assert.ok(liveshareRow, 'already-enabled desktop-unsupported bundle stays visible under Installed plugins')
  assert.equal(findAll(tree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-inspector-profile').length, 0, 'disabled desktop-unsupported bundle stays hidden')
  assert.equal(findAll(tree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-base').length, 0, 'internal dsh-base stays hidden even when enabled')

  const liveshareSwitch = findAll(liveshareRow, n => n.type === 'button' && n.props?.role === 'switch')[0]
  assert.ok(liveshareSwitch)
  assert.equal(liveshareSwitch.props['aria-checked'], true)
  liveshareSwitch.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render()
  assert.deepEqual(Array.from(toggled, item => [item.name, item.enabled]), [['@deepseek-ai/dsh-experimental-liveshare', false]])
  assert.equal(findAll(tree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-experimental-liveshare').length, 0, 'once disabled, desktop-unsupported bundle disappears')
})

test('PluginsSettingsPage surfaces custom profile plugins, DSH Web UI-only labels, incompatible exemptions, and external window plugins', async () => {
  const calls = []
  let customEnabled = true
  let exemptDone = false
  const { mod, sandbox } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-settings-list') {
      return { available: true, writable: true, documentPath: '/tmp/profiles/ds-bot/cordis.patch.yml', namespaces: [] }
    }
    if (endpoint === 'engine-plugins-list') {
      return {
        available: true,
        uiPluginsDir: '/tmp/dsh-home/ui-plugins',
        patchPath: '/tmp/profiles/ds-bot/cordis.patch.yml',
        bundles: [
          {
            name: 'my-dsh-skin',
            official: false,
            availability: 'profile',
            version: '1.2.0',
            installed: true,
            enabled: true,
            removable: true,
            clientSurface: 'dsh-web-only',
            rows: [],
          },
          {
            name: 'old-tool-bundle',
            official: false,
            availability: 'profile',
            version: '0.9.0',
            installed: true,
            enabled: exemptDone,
            removable: true,
            clientSurface: 'host',
            ...(exemptDone
              ? {}
              : {
                // Real DSH incompatible-version error shape (no `diagnostic` field).
                error: {
                  code: 'incompatible-version',
                  incompatible: [{ name: 'old-tool-bundle', version: '0.9.0', runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '0.2.2-rc.1' } }],
                },
              }),
            rows: [],
          },
        ],
        plugins: [
          {
            id: 'entry-custom-1',
            patchId: 'my-local-tool',
            moduleName: '/tmp/my-local-tool/index.js',
            name: 'My Local Tool',
            enabled: customEnabled,
            status: customEnabled ? 'active' : 'disabled',
            custom: true,
            clientSurface: 'host',
          },
        ],
      }
    }
    if (endpoint === 'engine-plugins-toggle-plugin') {
      customEnabled = payload.enabled
      return { application: 'applied' }
    }
    if (endpoint === 'engine-plugins-exempt-version') {
      exemptDone = true
      return { application: 'restart-required' }
    }
    if (endpoint === 'engine-plugins-open-ui-dir') {
      return { ok: true, path: '/tmp/dsh-home/ui-plugins' }
    }
    return {}
  })

  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })
  runtime.use({
    id: 'local:ocean-skin',
    name: 'Ocean Skin',
    source: 'local',
    kind: 'theme',
    external: true,
  }, () => {})
  runtime.use({
    id: 'local:broken-widget',
    name: 'Broken Widget',
    source: 'local',
    kind: 'esm',
    external: true,
    initialError: 'Broken manifest entry',
  })

  // Mock fetch for Window plugins Retry & Reload error surfacing.
  let manifestShouldFail = true
  sandbox.fetch = async (url) => {
    if (String(url).includes('/api/ui-plugins/manifest')) {
      if (manifestShouldFail) return { ok: false, status: 500, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ uiPluginsDir: '/tmp/dsh-home/ui-plugins', plugins: [] }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }

  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false, runtime })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render()

  // Window plugins section displays external local theme plugin + Open folder button.
  const uiRow = findAll(tree, n => n.props?.['data-ui-plugin'] === 'local:ocean-skin')[0]
  assert.ok(uiRow, 'external local theme plugin is listed under Window plugins')
  assert.match(textOf(uiRow), /Ocean Skin/)
  assert.match(textOf(uiRow), /Theme/)
  const openFolderBtn = findAll(tree, n => n.type === 'button' && /Open folder/.test(textOf(n)))[0]
  const reloadBtn = findAll(tree, n => n.type === 'button' && /Reload/.test(textOf(n)))[0]
  assert.ok(openFolderBtn, 'Open folder button is rendered')
  assert.ok(reloadBtn, 'Reload button is rendered')
  assert.equal(reloadBtn.props.className, openFolderBtn.props.className, 'Open folder and Reload share the same section-action button carrier')
  assert.equal(openFolderBtn.props.className, 'bt-soft bt-soft-sm bt-with-icon')
  openFolderBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.ok(calls.some(([ep]) => ep === 'engine-plugins-open-ui-dir'))

  // Clicking Retry on a broken external plugin surfaces reload HTTP error in the alert without unmounting Ocean Skin.
  const brokenRow = findAll(tree, n => n.props?.['data-ui-plugin'] === 'local:broken-widget')[0]
  assert.ok(brokenRow, 'broken external plugin is listed under Window plugins')
  const retryBtn = findAll(brokenRow, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn, 'Retry button renders for failed external plugin')
  retryBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render()
  assert.match(textOf(tree), /HTTP 500/, 'manifest HTTP failure surfaces in PluginsSettingsPage alert')
  assert.equal(runtime.getSnapshot().find(p => p.id === 'local:ocean-skin')?.status, 'active', 'healthy Ocean Skin stays active on targeted retry')
  manifestShouldFail = false

  // Custom profile plugins section renders standalone cordis.patch.yml plugin with working Switch and Open config file.
  const customRow = findAll(tree, n => n.props?.['data-custom-plugin'] === 'my-local-tool')[0]
  assert.ok(customRow, 'custom profile plugin is rendered')
  assert.match(textOf(customRow), /My Local Tool/)
  assert.equal(findAll(tree, n => n.type === 'button' && /Open config file/.test(textOf(n))).length, 1, 'Open config file button renders when settingsData.writable is true')
  const customSwitch = findAll(customRow, n => n.type === 'button' && n.props?.role === 'switch')[0]
  assert.ok(customSwitch)
  customSwitch.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render()
  assert.ok(calls.some(([ep, p]) => ep === 'engine-plugins-toggle-plugin' && p?.id === 'entry-custom-1' && p?.enabled === false))

  // DSH Web UI-only bundle displays explicit notice badge.
  const dshSkinRow = findAll(tree, n => n.props?.['data-plugin-bundle'] === 'my-dsh-skin')[0]
  assert.ok(dshSkinRow)
  assert.match(textOf(dshSkinRow), /DSH Web UI only/)

  // Incompatible bundle stays visible and supports two-step version exemption.
  const incompatRow = findAll(tree, n => n.props?.['data-plugin-bundle'] === 'old-tool-bundle')[0]
  assert.ok(incompatRow, 'incompatible bundle stays visible')
  assert.match(textOf(incompatRow), /Incompatible/)
  const allowBtn = findAll(incompatRow, n => n.type === 'button' && /Allow for this version/.test(textOf(n)))[0]
  assert.ok(allowBtn)
  allowBtn.props.onClick()
  tree = harness.render()
  const confirmBtn = findAll(tree, n => n.type === 'button' && /Confirm allow/.test(textOf(n)))[0]
  assert.ok(confirmBtn, 'two-step confirmation button appears before exempting')
  confirmBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(calls.some(([ep, p]) => ep === 'engine-plugins-exempt-version' && p?.target === 'old-tool-bundle@0.9.0' && p?.acceptRisk === true))

  // When engine-settings-list reports writable: false, Open config file is hidden even if readOnly is false.
  const { mod: roMod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-settings-list') return { available: true, writable: false, documentPath: '/tmp/profiles/ds-bot/cordis.patch.yml', namespaces: [] }
    if (endpoint === 'engine-plugins-list') {
      return {
        available: true,
        patchPath: '/tmp/profiles/ds-bot/cordis.patch.yml',
        bundles: [],
        plugins: [{ id: 'entry-custom-1', patchId: 'my-local-tool', moduleName: '/tmp/my-local-tool/index.js', name: 'My Local Tool', enabled: true, status: 'active', custom: true, clientSurface: 'host' }],
      }
    }
    return {}
  })
  const roHarness = createHarness(roMod.PluginsSettingsPage, { readOnly: false })
  roHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const roTree = roHarness.render()
  assert.equal(findAll(roTree, n => n.type === 'button' && /Open config file/.test(textOf(n))).length, 0, 'Open config file button is hidden when settingsData.writable is false')

  // Window plugins empty state renders inside a standard `.bt-set-row` with Folder label and path hint.
  const { mod: emptyMod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-settings-list') return { available: true, writable: true, namespaces: [] }
    if (endpoint === 'engine-plugins-list') return { available: true, uiPluginsDir: '/tmp/dsh-home/ui-plugins', bundles: [], plugins: [] }
    return {}
  })
  const emptyHarness = createHarness(emptyMod.PluginsSettingsPage, { readOnly: false })
  emptyHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const emptyTree = emptyHarness.render()
  const folderRows = findAll(emptyTree, n => n.props?.className === 'bt-set-row' && /Folder/.test(textOf(n)) && /\/tmp\/dsh-home\/ui-plugins/.test(textOf(n)))
  assert.equal(folderRows.length, 1, 'empty Window plugins card uses standard padded bt-set-row with Folder label')
})

test('WebSearchSettingsPage gates provider-specific fields cleanly, supports custom credential refs & Managed in Models, and excludes duplicate agent-default-model from diagnostics', async () => {
  const credCalls = []
  let credViews = {
    DEEPSEEK_API_KEY: { configured: true, writable: false, source: 'file', managedBy: 'models' },
    CUSTOM_WEB_KEY: { configured: false, writable: true, source: '' },
  }
  let legacyApiKeyEnv = 'DEEPSEEK_API_KEY'
  let legacyRev = 1
  let webState = { searchProvider: 'auto', fetchProvider: 'auto' }
  let webRev = 1
  const mutated = []
  let profileWritable = true
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-web-providers') {
      return {
        available: true,
        search: [{ id: 'auto' }, { id: 'deepseek-search-api' }, { id: 'deepseek-official' }],
        fetch: [{ id: 'auto' }, { id: 'http' }, { id: 'deepseek-fetch-api' }],
      }
    }
    if (endpoint === 'engine-credentials-describe') {
      credCalls.push([endpoint, payload])
      const views = {}
      for (const ref of payload.refs ?? []) views[ref] = { ...(credViews[ref] ?? { configured: false, writable: true, source: '' }) }
      return { available: true, views }
    }
    if (endpoint === 'engine-credentials-set') {
      credCalls.push([endpoint, payload])
      credViews[payload.ref] = { configured: true, writable: true, source: 'file' }
      return { ref: payload.ref, ...credViews[payload.ref] }
    }
    if (endpoint === 'engine-credentials-unset') {
      credCalls.push([endpoint, payload])
      credViews[payload.ref] = { configured: false, writable: true, source: '' }
      return { ref: payload.ref, ...credViews[payload.ref] }
    }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: profileWritable,
        namespaces: [
          { ns: 'web', autoGenerate: true, revision: webRev, value: { ...webState }, base: { searchProvider: 'auto', fetchProvider: 'auto' }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-deepseek-api', autoGenerate: true, revision: 1, value: { count: 10, searchRequestsPerSecond: 5, sendOriginalQuestion: true, searchBilling: 'auto', fetchBilling: 'auto', searchBaseURL: 'https://override.example' }, base: { count: 10, searchRequestsPerSecond: 5, sendOriginalQuestion: true, searchBilling: 'auto', fetchBilling: 'auto' }, user: {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'web-search-deepseek', autoGenerate: true, revision: legacyRev, value: { apiKeyEnv: legacyApiKeyEnv, model: 'deepseek-v4-flash', apiVersion: '2023-06-01', maxTokens: 4096, maxUses: 5 }, base: { apiKeyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-v4-flash', apiVersion: '2023-06-01', maxTokens: 4096, maxUses: 5 }, user: legacyApiKeyEnv !== 'DEEPSEEK_API_KEY' ? { apiKeyEnv: legacyApiKeyEnv } : {}, secrets: [], schema: { type: 'object', dict: {} } },
          { ns: 'agent-default-model', autoGenerate: true, revision: 1, value: { provider: 'anthropic', model: 'claude-sonnet' }, base: { provider: 'deepseek-official', model: 'deepseek-flash' }, user: {}, secrets: [], schema: { type: 'object', dict: { provider: { type: 'string' }, model: { type: 'string' } } } },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      mutated.push(payload)
      if (payload.ns === 'web-search-deepseek') {
        legacyRev += 1
        for (const op of payload.ops ?? []) {
          if (op.op === 'set' && op.path[0] === 'apiKeyEnv') legacyApiKeyEnv = op.value
          if (op.op === 'unset' && op.path[0] === 'apiKeyEnv') legacyApiKeyEnv = 'DEEPSEEK_API_KEY'
        }
        return { ns: 'web-search-deepseek', autoGenerate: true, revision: legacyRev, value: { apiKeyEnv: legacyApiKeyEnv, model: 'deepseek-v4-flash', apiVersion: '2023-06-01', maxTokens: 4096, maxUses: 5 }, base: { apiKeyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-v4-flash', apiVersion: '2023-06-01', maxTokens: 4096, maxUses: 5 }, user: legacyApiKeyEnv !== 'DEEPSEEK_API_KEY' ? { apiKeyEnv: legacyApiKeyEnv } : {}, secrets: [], schema: { type: 'object', dict: {} } }
      }
      if (payload.ns === 'web') {
        webRev += 1
        for (const op of payload.ops ?? []) {
          if (op.op === 'set') webState[op.path[0]] = op.value
          if (op.op === 'unset') webState[op.path[0]] = 'auto'
        }
        return { ns: 'web', autoGenerate: true, revision: webRev, value: { ...webState }, base: { searchProvider: 'auto', fetchProvider: 'auto' }, user: { ...webState }, secrets: [], schema: { type: 'object', dict: {} } }
      }
      return { ns: payload.ns, autoGenerate: true, revision: (payload.expectedRevision ?? 1) + 1, value: {}, base: {}, user: {}, secrets: [], schema: { type: 'object', dict: {} } }
    }
    return {}
  })

  const harness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  let tree = harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })

  // 1. Under DS Bot's default `auto`, ONLY Search provider and Fetch provider render — no unrelated provider fields or raw namespace names!
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Results per search').length, 0, 'Results per search hidden under auto')
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Max searches per request').length, 0, 'Legacy fields hidden under auto')
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Max response bytes').length, 0, 'Non-volatile web-fetch-http removed')

  const pickMenu = (ariaLabel, optionLabel) => {
    const trigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === ariaLabel)[0]
    assert.ok(trigger, `${ariaLabel} trigger exists`)
    if (trigger.props.ref) {
      trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }), focus() {} }
    }
    trigger.props.onClick({ detail: 1 })
    tree = harness.render({ readOnly: false })
    tree = harness.render({ readOnly: false })
    const opt = findAll(tree, n => n.props?.role === 'option' && textOf(n) === optionLabel)[0]
    assert.ok(opt, `option ${optionLabel} exists`)
    opt.props.onClick()
    tree = harness.render({ readOnly: false })
  }

  // 2. Switching Search provider to DeepSeek Search API exposes Results per search, Search RPS, clean Custom endpoint pill (no raw searchBaseURL!), and Reset all!
  pickMenu('Search provider', 'DeepSeek Search API')
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Results per search').length, 1)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Search requests per second').length, 1)
  assert.match(textOf(tree), /Custom endpoint/)
  assert.equal(textOf(tree).includes('searchBaseURL'), false, 'raw schema field name must not leak to UI')
  const resetAllBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Reset all')[0]
  assert.ok(resetAllBtn, 'WebSearchDetailForm wires Reset all in EngineFormBar')

  // 3. Switching to DeepSeek Messages search shows model-shared DEEPSEEK_API_KEY as Managed in Models with 0 inputs/buttons.
  pickMenu('Search provider', 'DeepSeek Messages search')
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })
  const modelCredRow = findAll(tree, n => n.props?.['data-credential-ref'] === 'DEEPSEEK_API_KEY')[0]
  assert.ok(modelCredRow, 'DEEPSEEK_API_KEY credential row rendered on DeepSeek Messages search')
  assert.equal(modelCredRow.props['data-managed-by'], 'models')
  assert.match(textOf(modelCredRow), /Managed in Models/)
  assert.equal(findAll(modelCredRow, n => n.type === 'input').length, 0, 'model-managed credential hides password input')
  assert.equal(findAll(modelCredRow, n => n.type === 'button').length, 0, 'model-managed credential hides Save/Clear buttons')

  // 4. Setting an invalid Credential name blocks Save; setting CUSTOM_WEB_KEY & saving exposes editable key Save & Clear!
  const credNameInput = () => findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Credential name')[0]
  const formSaveBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Save').at(-1)
  credNameInput().props.onChange({ target: { value: 'bad name!' } })
  tree = harness.render({ readOnly: false })
  assert.equal(formSaveBtn().props.disabled, true, 'invalid credential name disables Save')
  assert.match(textOf(tree), /Enter letters, numbers, and underscores only/)

  credNameInput().props.onChange({ target: { value: 'CUSTOM_WEB_KEY' } })
  tree = harness.render({ readOnly: false })
  assert.equal(formSaveBtn().props.disabled, false)
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })

  const customRow = findAll(tree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0]
  assert.ok(customRow, 'custom credential row binds to saved CUSTOM_WEB_KEY')
  assert.match(textOf(customRow), /Not set/)
  const credInput = findAll(customRow, n => n.type === 'input' && n.props?.type === 'password')[0]
  credInput.props.onChange({ target: { value: 'sk-custom-web' } })
  tree = harness.render({ readOnly: false })
  const credSave = findAll(findAll(tree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0], n => n.type === 'button' && textOf(n) === 'Save')[0]
  credSave.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.ok(credCalls.some(([ep, p]) => ep === 'engine-credentials-set' && p?.ref === 'CUSTOM_WEB_KEY' && p?.value === 'sk-custom-web'))
  const configuredRow = findAll(tree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0]
  assert.match(textOf(configuredRow), /Configured/)
  const clearBtn = findAll(configuredRow, n => n.type === 'button' && textOf(n) === 'Clear')[0]
  assert.ok(clearBtn, 'file-backed custom credential shows Clear')
  clearBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = harness.render({ readOnly: false })
  assert.ok(credCalls.some(([ep, p]) => ep === 'engine-credentials-unset' && p?.ref === 'CUSTOM_WEB_KEY'))
  assert.match(textOf(findAll(tree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0]), /Not set/)

  // 5. Read-only profile (writable: false) shows read-only banner and disables inputs!
  profileWritable = false
  const roHarness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  roHarness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  const roTree = roHarness.render({ readOnly: false })
  assert.match(textOf(roTree), /Engine settings are read-only in this profile/)
  profileWritable = true

  // 6. agent-default-model is NOT duplicated under EngineDiagnosticsSection.
  const diagHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false, openToken: 1 })
  diagHarness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  const diagTree = diagHarness.render({ readOnly: false, openToken: 1 })
  assert.equal(findAll(diagTree, n => n.props?.['data-builtin-config'] === 'default-model').length, 0)
  assert.equal(findAll(diagTree, n => n.props?.['data-builtin-config'] === 'agent-default-model').length, 0)
  assert.equal(textOf(diagTree).includes('Default model'), false, 'Default model is not duplicated in Engine diagnostics')
})

test('PluginInventorySection is folded under EngineDiagnosticsSection (collapsed by default), absent from PluginsSettingsPage main screen, and supports scopes, search, cross-preset jump, details, and Retry', async () => {
  let failOnce = true
  let inventoryCalls = 0
  const { mod } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') return { available: true, writable: true, namespaces: [] }
    if (endpoint === 'engine-plugins-inventory') {
      inventoryCalls += 1
      if (failOnce) {
        failOnce = false
        throw new Error('inventory offline')
      }
      return {
        available: true,
        entries: [
          { entryId: 'g-ok', moduleName: '@deepseek-ai/dsh-alpha', enabled: false, fiberPhase: null, meta: { title: { en: 'Alpha Helper' } } },
          { entryId: 'g-cond', moduleName: '@deepseek-ai/dsh-cond', enabled: false, fiberPhase: 'loading', meta: { title: { en: 'Cond Tool' } } },
          { entryId: 'g-bad', moduleName: '@deepseek-ai/dsh-zeta', enabled: true, fiberPhase: 'failed', diagnostic: 'crash on boot', meta: { title: { en: 'Zeta Broken' }, error: 'bad manifest' } },
        ],
        agentPresets: [
          {
            id: 'standard',
            isDefault: true,
            rows: [
              { entryId: 'p-alpha', moduleName: '@deepseek-ai/dsh-alpha', enabled: true, fiberPhase: 'loading', meta: { title: { en: 'Alpha Helper' } } },
              { entryId: 'p-cond', moduleName: '@deepseek-ai/dsh-cond', enabled: 'conditional', condition: 'platform == darwin', fiberPhase: 'loading', meta: { title: { en: 'Cond Tool' } } },
            ],
          },
          {
            id: 'ptc',
            isDefault: false,
            broken: 'invalid yaml',
            rows: [
              { entryId: 'p-batch', moduleName: '@deepseek-ai/dsh-batch', enabled: true, fiberPhase: 'active', meta: { title: { en: 'Batch Runner' } } },
            ],
          },
        ],
      }
    }
    return {}
  })

  // PluginsSettingsPage main view must NOT splay PluginInventorySection open.
  const plugHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false })
  plugHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const plugTree = plugHarness.render({ readOnly: false })
  assert.equal(findAll(plugTree, n => n.props?.['data-plugin-inventory'] !== undefined).length, 0, 'PluginsSettingsPage must not expose runtime Plugin list directly')
  assert.equal(inventoryCalls, 0, 'opening PluginsSettingsPage must not fetch runtime inventory')

  // EngineDiagnosticsSection starts collapsed (zero inventory calls until expanded).
  const harness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false })
  let tree = harness.render({ readOnly: false })
  const toggleBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0]
  assert.equal(toggleBtn.props['aria-expanded'], false, 'Engine diagnostics collapsed by default')
  assert.equal(inventoryCalls, 0, 'collapsed Engine diagnostics must not fetch inventory')

  // Expanding Engine diagnostics triggers inventory load (first load fails -> Retry button shown).
  toggleBtn.props.onClick()
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  harness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })

  // First load failed -> shows error alert with Retry button.
  assert.match(textOf(tree), /inventory offline/)
  const retryBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn, 'Retry button shown when plugin inventory fails')
  retryBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render({ readOnly: false })
  tree = harness.render({ readOnly: false })

  // Global section auto-opened due to failed entry and sorted failed entry first; Alpha Helper gets Via presets tag,
  // while conditional-only Cond Tool is NOT counted as Via presets and does NOT show a live dot when disabled.
  const globalScope = findAll(tree, n => n.props?.['data-plugin-scope'] === 'global')[0]
  assert.ok(globalScope, 'Global plugins scope rendered')
  const globalEntries = findAll(globalScope, n => Boolean(n.props?.['data-inventory-entry']))
  assert.equal(globalEntries.length, 3)
  assert.equal(globalEntries[0].props['data-inventory-entry'], '@deepseek-ai/dsh-zeta', 'failed global plugin sorted first')
  assert.match(textOf(globalEntries[0]), /crash on boot/)
  assert.match(textOf(globalEntries[0]), /Metadata error: bad manifest/, 'surfaces meta.error on global entry')
  assert.match(textOf(globalEntries[1]), /Via presets/)
  const globalCondEntry = globalEntries.find(e => e.props['data-inventory-entry'] === '@deepseek-ai/dsh-cond')
  assert.equal(/Via presets/.test(textOf(globalCondEntry)), false, 'conditional preset row excluded from Via presets')
  assert.equal(findAll(globalCondEntry, n => n.props?.className === 'dsb-inv-live-dot').length, 0, 'disabled entry hides live phase dot')

  // Preset switcher SelectMenu receives aria-label and localized preset display name (Standard mode (default)).
  const presetScope = findAll(tree, n => n.props?.['data-plugin-scope'] === 'preset')[0]
  const presetSelect = findAll(presetScope, n => n.type === 'button' && n.props?.['aria-label'] === 'Choose the agent preset to inspect')[0]
  assert.ok(presetSelect, 'SelectMenu renders with aria-label')
  assert.match(textOf(presetSelect), /Standard mode \(default\)/, 'built-in preset uses presetDisplayCopy')

  // Live phase dot renders ONLY on enabled === true (Alpha Helper), NOT on enabled === conditional (Cond Tool).
  const presetAlphaItem = findAll(presetScope, n => n.props?.['data-inventory-entry'] === '@deepseek-ai/dsh-alpha')[0]
  const presetCondItem = findAll(presetScope, n => n.props?.['data-inventory-entry'] === '@deepseek-ai/dsh-cond')[0]
  assert.equal(findAll(presetAlphaItem, n => n.props?.className === 'dsb-inv-live-dot').length, 1, 'enabled transitional entry shows live dot')
  assert.equal(findAll(presetCondItem, n => n.props?.className === 'dsb-inv-live-dot').length, 0, 'conditional entry hides live dot')

  // Expand a preset row to verify detail facts (Module, Entry ID, From = preset display name, Disabled when, Status).
  const condRowBtn = findAll(presetScope, n => n.type === 'button' && /Cond Tool/.test(textOf(n)))[0]
  assert.ok(condRowBtn)
  condRowBtn.props.onClick()
  tree = harness.render({ readOnly: false })
  const condFacts = findAll(tree, n => n.type === 'dl' && n.props?.className === 'dsb-inv-facts')[0]
  assert.ok(condFacts)
  assert.match(textOf(condFacts), /Entry IDp-cond/, 'entryId labeled as Entry ID')
  assert.match(textOf(condFacts), /FromStandard mode/, 'From shows owning preset display name')
  assert.match(textOf(condFacts), /platform == darwin/)
  assert.match(textOf(condFacts), /Loading/)

  // Expand a global row -> Entry ID shown, From omitted, Enabled in uses localized preset name.
  const globalAlphaBtn = findAll(globalScope, n => n.type === 'button' && /Alpha Helper/.test(textOf(n)))[0]
  globalAlphaBtn.props.onClick()
  tree = harness.render({ readOnly: false })
  const globalFacts = findAll(tree, n => n.type === 'dl' && n.props?.className === 'dsb-inv-facts').at(-1)
  assert.match(textOf(globalFacts), /Entry IDg-ok/)
  assert.equal(/From/.test(textOf(globalFacts)), false, 'global row omits From')
  assert.match(textOf(globalFacts), /Enabled inStandard mode/)

  // Search for a plugin in another preset ("batch") -> shows localized cross-preset jump chip (PTC mode) and switches preset on click.
  const searchInput = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === 'Search plugins')[0]
  assert.ok(searchInput)
  searchInput.props.onChange({ target: { value: 'batch' } })
  tree = harness.render({ readOnly: false })
  const jumpBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-jump-preset'] === 'ptc')[0]
  assert.ok(jumpBtn, 'cross-preset match jump button shown for PTC')
  assert.equal(textOf(jumpBtn), 'PTC mode (1)', 'cross-preset jump chip uses localized preset display name')
  jumpBtn.props.onClick()
  tree = harness.render({ readOnly: false })
  const ptcScope = findAll(tree, n => n.props?.['data-plugin-scope'] === 'preset')[0]
  assert.match(textOf(ptcScope), /invalid yaml/, 'broken preset warning shown')
  assert.match(textOf(ptcScope), /Batch Runner/, 'switched to PTC preset rows')
})

test('AccountSettingsPage honors DSH AccountView/Profile/Balance contracts, exact balance formatting, copy link, API keys, and sign-out guard', async () => {
  let stateReply = {
    available: true,
    view: {
      status: 'credential-stored',
      links: {
        usageUrl: 'https://platform.deepseek.com/usage',
        topUpUrl: 'https://platform.deepseek.com/top_up',
      },
      attempt: null,
    },
    profile: {
      status: 'ready',
      value: {
        id: 'u_1',
        name: 'Alice',
        contact: 'a***@example.com',
        avatarUrl: 'https://cdn.deepseek.com/avatar.png',
      },
    },
    balance: {
      status: 'ready',
      value: [{ currency: 'CNY', balance: '1234.569' }],
      bonusWallets: [{ currency: 'CNY', balance: '0.004' }, { currency: 'USD', balance: '0.00' }],
    },
  }
  let runningReply = { available: true, running: true }
  const copied = []
  let openedModels = 0

  const { mod, sandbox } = loadMod(async (endpoint) => {
    if (endpoint === 'engine-account-state') return stateReply
    if (endpoint === 'engine-account-running-tasks') return runningReply
    if (endpoint === 'engine-account-signout') {
      stateReply = { available: true, view: { status: 'signed-out', links: stateReply.view.links, attempt: null }, profile: null, balance: null }
      return stateReply
    }
    return {}
  })
  sandbox.__testClipboard = async (v) => { copied.push(v); return true }

  // Exact decimal balance formatting matches DSH formatBalance.ts rules (including non-canonical big.js inputs).
  assert.equal(mod.formatAccountBalance('0', '¥'), '¥0.00')
  assert.equal(mod.formatAccountBalance('-0.00', '¥'), '¥0.00')
  assert.equal(mod.formatAccountBalance('0.004', '¥'), '<¥0.01')
  assert.equal(mod.formatAccountBalance('1234567.899', '¥'), '¥1,234,567.89')
  assert.equal(mod.formatAccountBalance('-0.004', '¥'), '-¥0.01')
  assert.equal(mod.formatAccountBalance('-12.345', '$'), '-$12.35')
  assert.equal(mod.formatAccountBalance('-12.344', '$'), '-$12.34')
  assert.equal(mod.formatAccountBalance('-1234.995', '$'), '-$1,235.00')
  assert.equal(mod.formatAccountBalance('+12.34', '¥'), '¥12.34')
  assert.equal(mod.formatAccountBalance('.5', '$'), '$0.50')
  assert.equal(mod.formatAccountBalance('-.5', '$'), '-$0.50')
  assert.equal(mod.formatAccountBalance('12.', '¥'), '¥12.00')
  assert.equal(mod.formatAccountBalance('1e-5', '¥'), '<¥0.01')
  assert.equal(mod.formatAccountBalance('-1e-5', '¥'), '-¥0.01')
  assert.equal(mod.formatAccountBalance('1.5e5', '¥'), '¥150,000.00')
  assert.equal(mod.formatAccountBalance('not-a-number', '¥'), null)
  assert.equal(mod.formatAccountBalance('1e99999', '¥'), null)

  // Signed-in state with balance + sub-cent positive bonus + avatar + API keys links.
  const harness = createHarness(mod.AccountSettingsPage, { readOnly: false, openModels: () => { openedModels += 1 } })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = harness.render({ readOnly: false, openModels: () => { openedModels += 1 } })
  assert.equal(textOf(findAll(tree, n => n.props?.['data-account-balance'] !== undefined)[0]), '¥1,234.56')
  assert.equal(textOf(findAll(tree, n => n.props?.['data-account-bonus'] !== undefined)[0]), '<¥0.01')
  assert.equal(findAll(tree, n => n.type === 'a' && n.props?.['data-account-info-link'] !== undefined)[0]?.props.href, 'https://platform.deepseek.com/')
  assert.equal(findAll(tree, n => n.type === 'a' && n.props?.['data-platform-api-keys'] !== undefined)[0]?.props.href, 'https://platform.deepseek.com/api_keys')
  const localBtn = findAll(tree, n => n.type === 'button' && n.props?.['data-open-local-providers'] !== undefined)[0]
  assert.ok(localBtn)
  localBtn.props.onClick()
  assert.equal(openedModels, 1)

  // Sign out checks running tasks and warns before confirming.
  const signOutBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Sign out')[0]
  await signOutBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  tree = harness.render({ readOnly: false })
  assert.match(textOf(tree), /Some Bots are still working/)

  // Cross-surface { details: false } broadcast while signed in MUST preserve profile/balance (no Loading… flash).
  mod.publishDesktopAccountState({
    available: true,
    view: stateReply.view,
    profile: null,
    balance: null,
  }, { source: 'bridge' })
  tree = harness.render({ readOnly: false })
  assert.equal(textOf(findAll(tree, n => n.props?.['data-account-balance'] !== undefined)[0]), '¥1,234.56', 'broadcast without details preserves balance')
  assert.match(textOf(tree), /Alice/, 'broadcast without details preserves profile')

  // Cross-surface signed-out broadcast clears profile/balance AND resets stale signOutPrompt (and hides Billing section).
  const signedOutBroadcast = {
    available: true,
    view: { status: 'signed-out', links: stateReply.view.links, attempt: null },
    profile: null,
    balance: null,
  }
  mod.publishDesktopAccountState(signedOutBroadcast, { source: 'bridge' })
  tree = harness.render({ readOnly: false })
  assert.equal(textOf(tree).includes('Billing'), false, 'Billing section hidden when signed out')
  assert.equal(textOf(tree).includes('Some Bots are still working'), false, 'signOutPrompt cleared on sign-out')
  // Re-entering signed-in state must NOT resurrect stale signOutPrompt.
  mod.publishDesktopAccountState(stateReply, { source: 'bridge' })
  tree = harness.render({ readOnly: false })
  assert.equal(textOf(tree).includes('Some Bots are still working'), false, 'stale signOutPrompt stays cleared after re-sign-in')
  assert.equal(textOf(tree).includes('Billing'), true, 'Billing section visible when signed in')

  // Failed balance falls back to clickable View on Platform link; zero bonus hides Granted balance row when ready.
  stateReply = {
    ...stateReply,
    balance: { status: 'failed' },
  }
  const failHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  failHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const failTree = failHarness.render({ readOnly: false })
  const platformLink = findAll(failTree, n => n.type === 'a' && n.props?.['data-balance-platform-link'] !== undefined)[0]
  assert.equal(platformLink?.props.href, 'https://platform.deepseek.com/usage')

  stateReply = {
    ...stateReply,
    balance: { status: 'ready', value: [{ currency: 'CNY', balance: '50.00' }], bonusWallets: [{ currency: 'CNY', balance: '0.00' }] },
  }
  const noBonusHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  noBonusHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const noBonusTree = noBonusHarness.render({ readOnly: false })
  assert.equal(textOf(noBonusTree).includes('Granted balance'), false, 'zero bonus hides Granted balance row')

  // Waiting-browser state copies themed link with dark theme; committing disables Cancel; readOnly shows banner.
  sandbox.document.body.setAttribute('data-ds-dark-theme', '')
  stateReply = {
    available: true,
    view: {
      status: 'signed-out',
      links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: 'https://platform.deepseek.com/top_up' },
      attempt: { id: 'att-dark', phase: 'waiting-browser', authorizeUrl: 'https://auth.deepseek.com/oauth?state=xyz' },
    },
    profile: null,
    balance: null,
  }
  const waitHarness = createHarness(mod.AccountSettingsPage, { readOnly: true })
  waitHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let waitTree = waitHarness.render({ readOnly: true })
  assert.match(textOf(waitTree), /read-only/i)
  const copyBtn = findAll(waitTree, n => n.type === 'button' && n.props?.['data-copy-signin-link'] !== undefined)[0]
  assert.ok(copyBtn)
  copyBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 15))
  waitTree = waitHarness.render({ readOnly: true })
  assert.deepEqual(copied, ['https://auth.deepseek.com/oauth?state=xyz&theme=dark'])
  assert.match(textOf(waitTree), /Link copied/)

  // Malformed external URLs are rejected by safeExternalUrl (no broken links rendered).
  stateReply = {
    available: true,
    view: {
      status: 'credential-stored',
      links: { usageUrl: 'https://[invalid-host', topUpUrl: 'javascript:alert(1)' },
      attempt: null,
    },
    profile: { status: 'ready', value: { name: 'Bob', avatarUrl: 'https://[invalid' } },
    balance: { status: 'ready', value: [{ currency: 'CNY', balance: '10' }], bonusWallets: [] },
  }
  const badUrlHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  badUrlHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const badUrlTree = badUrlHarness.render({ readOnly: false })
  assert.equal(findAll(badUrlTree, n => n.type === 'a').length, 0, 'malformed and non-http links rejected')
  assert.equal(findAll(badUrlTree, n => n.type === 'img').length, 0, 'malformed avatar URL rejected')
})

test('DesktopDeepSeekSignInModal dismiss cancels an active sign-in attempt', async () => {
  const calls = []
  const { mod, sandbox } = loadMod(async (ep, body) => {
    calls.push([ep, body])
    if (ep === 'engine-account-state') {
      return {
        available: true,
        view: {
          status: 'signed-out',
          attempt: { id: 'att-modal-1', phase: 'waiting-browser', authorizeUrl: 'https://auth.deepseek.com/oauth?s=1' },
        },
        profile: null,
        balance: null,
      }
    }
    if (ep === 'engine-account-cancel') {
      return { available: true, view: { status: 'signed-out', attempt: null }, profile: null, balance: null }
    }
    return {}
  })
  const bridge = mod.createDesktopAccountBridge({
    call: (ep, body) => sandbox.__testCall(ep, body),
    after: p => p,
  })
  const entry = bridge.signInEntry()
  assert.ok(entry)
  const injected = entry.inject()
  const Modal = entry.component
  let completed = 0
  const modalProps = {
    useAccount: sel => sel(injected.hooks.account.getSnapshot()),
    refresh: injected.refresh,
    startSignIn: injected.startSignIn,
    cancelSignIn: injected.cancelSignIn,
    complete: () => { completed += 1 },
  }
  const harness = createHarness(Modal, modalProps)
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  const tree = harness.render(modalProps)
  const closeBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0]
  assert.ok(closeBtn, 'Close button renders in sign-in modal')
  closeBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(completed, 1, 'dismiss completes modal')
  assert.equal(calls.some(([ep, b]) => ep === 'engine-account-cancel' && b?.attemptId === 'att-modal-1'), true, 'dismiss cancels active sign-in attempt')
})

test('AccountSettingsPage and DesktopDeepSeekSignInModal open authorizeUrl once when initializing transitions to waiting-browser (#3518)', async () => {
  // 1. AccountSettingsPage: engine-account-signin returns initializing (no authorizeUrl),
  //    then polling receives waiting-browser with authorizeUrl -> opens browser exactly once.
  const openedUrls = []
  let pollCount = 0
  let stateCalls = 0
  const pollTimers = []
  let view = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
  const { mod, sandbox } = loadMod(async (ep) => {
    if (ep === 'engine-account-signin') {
      pollCount = 0
      view = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-async-1', phase: 'initializing' } }
      return { available: true, view }
    }
    if (ep === 'engine-account-state') {
      stateCalls += 1
      if (view.attempt?.id === 'att-async-1') {
        pollCount += 1
        if (pollCount >= 1) {
          view = {
            status: 'no-credential',
            links: { usageUrl: '', topUpUrl: '' },
            attempt: { id: 'att-async-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=delayed' },
          }
        }
      }
      return { available: true, view }
    }
    if (ep === 'engine-account-cancel') {
      view = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-async-cancel', phase: 'cancelled' } }
      return { available: true, view }
    }
    return {}
  })
  sandbox.window.open = (url, target, features) => { openedUrls.push([url, target, features]) }
  sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
  const origSetInterval = sandbox.setInterval
  sandbox.setInterval = (fn, ms, ...args) => {
    const id = origSetInterval(fn, ms, ...args)
    pollTimers.push({ id, fn, ms })
    return id
  }

  const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  let tree = harness.render({ readOnly: false })
  const signInBtn = findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0]
  assert.ok(signInBtn)

  signInBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(openedUrls, [], 'initializing response has no authorizeUrl yet')
  // Render puts the initializing phase + fast 300ms poller in place.
  tree = harness.render({ readOnly: false })
  assert.match(textOf(tree), /Starting sign in/i)

  await new Promise(resolve => setTimeout(resolve, 380))
  tree = harness.render({ readOnly: false })
  assert.deepEqual(openedUrls, [['https://platform.deepseek.com/dsh/authorize?s=delayed&theme=light', '_blank', 'noopener,noreferrer']])
  assert.equal(findAll(tree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=delayed&theme=light').length, 1)

  // Trigger a real subsequent waiting-browser engine-account-state poll before asserting dedupe.
  const callsBeforeFollowUp = stateCalls
  const waitingPoll = pollTimers.filter(t => t.ms === 2500).at(-1)
  assert.ok(waitingPoll, 'waiting-browser 2500ms poll interval is registered')
  waitingPoll.fn()
  await new Promise(resolve => setTimeout(resolve, 25))
  harness.render({ readOnly: false })
  assert.ok(stateCalls > callsBeforeFollowUp, 'follow-up engine-account-state poll actually executed')
  assert.equal(openedUrls.length, 1, 'must not reopen authorizeUrl for the same attempt')
  harness.unmount()

  // 2. Cancelling while initializing suppresses any late authorizeUrl auto-open.
  const cancelOpened = []
  let cancelView = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
  const cancelEnv = loadMod(async (ep) => {
    if (ep === 'engine-account-signin') {
      cancelView = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-cancel-1', phase: 'initializing' } }
      return { available: true, view: cancelView }
    }
    if (ep === 'engine-account-cancel') {
      cancelView = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-cancel-1', phase: 'cancelled' } }
      return { available: true, view: cancelView }
    }
    if (ep === 'engine-account-state') return { available: true, view: cancelView }
    return {}
  })
  cancelEnv.sandbox.window.open = (url) => { cancelOpened.push(url) }
  cancelEnv.sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
  const cancelHarness = createHarness(cancelEnv.mod.AccountSettingsPage, { readOnly: false })
  cancelHarness.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  let cancelTree = cancelHarness.render({ readOnly: false })
  findAll(cancelTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  cancelTree = cancelHarness.render({ readOnly: false })
  const cancelBtn = findAll(cancelTree, n => n.type === 'button' && /Cancel/i.test(textOf(n)))[0]
  assert.ok(cancelBtn)
  cancelBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  cancelHarness.render({ readOnly: false })
  // Even if an external broadcast delivers a late waiting-browser snapshot for the cancelled attempt, it must not open.
  cancelEnv.mod.publishDesktopAccountState({
    available: true,
    view: { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-cancel-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=late' } },
  }, { source: 'other' })
  cancelHarness.render({ readOnly: false })
  assert.deepEqual(cancelOpened, [], 'cancelled initializing attempt must not auto-open')

  // 3. DesktopDeepSeekSignInModal: initializing -> waiting-browser opens authorizeUrl once and never on pre-existing mount.
  const modalOpened = []
  let modalView = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
  let modalStateCalls = 0
  const modalEnv = loadMod(async (ep) => {
    if (ep === 'engine-account-signin') {
      modalStateCalls = 0
      modalView = { status: 'no-credential', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-modal-async', phase: 'initializing' } }
      return { available: true, view: modalView }
    }
    if (ep === 'engine-account-state') {
      if (modalView.attempt?.id === 'att-modal-async') {
        modalStateCalls += 1
        if (modalStateCalls >= 1) {
          modalView = {
            status: 'no-credential',
            links: { usageUrl: '', topUpUrl: '' },
            attempt: { id: 'att-modal-async', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=modal' },
          }
        }
      }
      return { available: true, view: modalView }
    }
    return {}
  })
  modalEnv.sandbox.window.open = (url, target, features) => { modalOpened.push([url, target, features]) }
  modalEnv.sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
  const bridge = modalEnv.mod.createDesktopAccountBridge({
    call: (ep, body) => modalEnv.sandbox.__testCall(ep, body),
    after: p => p,
  })
  const entry = bridge.signInEntry()
  const injected = entry.inject()
  const Modal = entry.component
  const modalProps = {
    useAccount: sel => sel(injected.hooks.account.getSnapshot()),
    refresh: injected.refresh,
    startSignIn: injected.startSignIn,
    cancelSignIn: injected.cancelSignIn,
    complete: () => {},
  }
  const modalHarness = createHarness(Modal, modalProps)
  modalHarness.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  let modalTree = modalHarness.render(modalProps)
  const modalSignInBtn = findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0]
  assert.ok(modalSignInBtn)
  modalSignInBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(modalOpened, [], 'modal initializing response has no authorizeUrl yet')
  modalTree = modalHarness.render(modalProps)
  assert.match(textOf(modalTree), /Starting sign in/i)

  await new Promise(resolve => setTimeout(resolve, 380))
  modalTree = modalHarness.render(modalProps)
  assert.deepEqual(modalOpened, [['https://platform.deepseek.com/dsh/authorize?s=modal&theme=light', '_blank', 'noopener,noreferrer']])
  await injected.refresh()
  modalHarness.render(modalProps)
  assert.equal(modalOpened.length, 1, 'modal must not reopen authorizeUrl on subsequent refreshes')
})

test('Sign-in desktop surfaces reconcile obsolete replies, deduplicate concurrent starts atomically, and preserve manual Refresh ownership (#3518)', async () => {
  // 1. Cancellation broadcast before an older start reply keeps cancelled state visible and opens zero URLs.
  {
    const opened = []
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        return { available: true, view: { status: 'no-credential', links: {}, attempt: null } }
      }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveStart = resolve })
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    harness.render()
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = harness.render({ readOnly: false })
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Authoritative cancellation broadcast arrives before the older start reply.
    mod.publishDesktopAccountState({
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: 'att-obs-cancel', phase: 'cancelled' } },
    }, { source: 'modal', mutation: true })
    resolveStart({
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: 'att-obs-cancel', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=stale' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    tree = harness.render({ readOnly: false })
    assert.deepEqual(opened, [], 'obsolete start reply after cancel broadcast must not open browser')
    assert.equal(findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n))).length, 1, 'terminal cancelled state stays visible')
  }

  // 2. Sign-out broadcast before an older bridge start reply keeps signed-out state and opens zero URLs.
  {
    const opened = []
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        return { available: true, view: { status: 'no-credential', links: {}, attempt: null } }
      }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveStart = resolve })
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({
      call: (ep, body) => sandbox.__testCall(ep, body),
      after: p => p,
    })
    const stopSub = bridge.subscribeExternal()
    const startPromise = bridge.signInEntry().inject().startSignIn()
    await new Promise(resolve => setTimeout(resolve, 10))
    mod.publishDesktopAccountState({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: null },
    }, { source: 'settings', mutation: true })
    resolveStart({
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: 'att-obs-signout', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=signout' } },
    })
    const reply = await startPromise
    assert.equal(reply.stale, true)
    assert.equal(bridge.account.getSnapshot().view?.status, 'signed-out')
    assert.equal(bridge.account.getSnapshot().view?.attempt, null)
    assert.deepEqual(opened, [])
    stopSub()
  }

  // 3. Modal start reply arriving during its 160ms exit animation (leaving=true) or after unmount
  //    must not open browser, mutate bridge snapshot, or publish to accountBus.
  for (const mode of ['leaving', 'unmount']) {
    const opened = []
    const published = []
    const cancelledIds = []
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStart = resolve })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const baseProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
      leaving: false,
    }
    const modalHarness = createHarness(Modal, baseProps)
    modalHarness.render(baseProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const tree = modalHarness.render(baseProps)
    const stopBusWatch = mod.subscribeDesktopAccountState((reply) => { published.push(reply) })
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    if (mode === 'leaving') {
      modalHarness.render({ ...baseProps, leaving: true })
    } else {
      modalHarness.unmount()
    }
    resolveStart({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: `att-${mode}-1`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${mode}` } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    if (mode === 'leaving') modalHarness.render({ ...baseProps, leaving: true })
    assert.deepEqual(opened, [], `reply arriving during modal ${mode} must not open browser`)
    assert.equal(bridge.account.getSnapshot().view?.attempt, null, `bridge snapshot must stay idle when modal is ${mode}`)
    assert.deepEqual(published, [], `accountBus must receive zero publications when modal is ${mode}`)
    assert.deepEqual(cancelledIds, [`att-${mode}-1`], `orphan host attempt must be cancelled in background when modal is ${mode}`)
    stopBusWatch()
  }

  // 4. Two concurrent desktop surfaces joining the same DSH attempt open the URL once; fresh attempt opens again.
  {
    const opened = []
    const pendingStarts = []
    let currentAttemptId = 'att-shared-1'
    let currentUrl = 'https://platform.deepseek.com/dsh/authorize?s=shared'
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'no-credential', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { pendingStarts.push(resolve) })
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 20))
    const settingsTree = settingsHarness.render({ readOnly: false })
    const modalTree = modalHarness.render(modalProps)
    findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2)
    const sharedReply = {
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: currentAttemptId, phase: 'waiting-browser', authorizeUrl: currentUrl } },
    }
    // Settings resolves first (broadcasting to Modal), then Modal resolves with the same ID.
    pendingStarts[0](sharedReply)
    await new Promise(resolve => setTimeout(resolve, 15))
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    pendingStarts[1](sharedReply)
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsAfter = settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=shared&theme=light'], 'concurrent starts for same attempt ID open browser once')
    assert.equal(findAll(settingsAfter, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=shared&theme=light').length, 1, 'explicit Open sign-in link stays available')

    // After cancellation, a brand-new attempt ID can auto-open again.
    mod.publishDesktopAccountState({
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: currentAttemptId, phase: 'cancelled' } },
    }, { source: 'other', mutation: true })
    const resetTree = settingsHarness.render({ readOnly: false })
    currentAttemptId = 'att-fresh-2'
    currentUrl = 'https://platform.deepseek.com/dsh/authorize?s=fresh'
    findAll(resetTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    pendingStarts[2]({
      available: true,
      view: { status: 'no-credential', links: {}, attempt: { id: currentAttemptId, phase: 'waiting-browser', authorizeUrl: currentUrl } },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    settingsHarness.render({ readOnly: false })
    assert.deepEqual(opened, [
      'https://platform.deepseek.com/dsh/authorize?s=shared&theme=light',
      'https://platform.deepseek.com/dsh/authorize?s=fresh&theme=light',
    ], 'fresh attempt ID can open again')
    stopSub()
  }

  // 5. External signed-in details update clears manual Refresh busy state; overlapping refreshes preserve newer busy state.
  {
    const stateResolvers = []
    const signedInBase = {
      available: true,
      view: { status: 'credential-stored', links: { usageUrl: 'https://platform.deepseek.com/usage', topUpUrl: '' }, attempt: null },
      profile: { status: 'ready', value: { id: 'u1', name: 'Alice', contact: 'a***@example.com' } },
      balance: { status: 'ready', value: [{ currency: 'CNY', balance: '10.00' }], bonusWallets: [] },
    }
    let holdState = false
    const { mod } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        if (!holdState) return signedInBase
        return new Promise((resolve) => { stateResolvers.push(resolve) })
      }
      return {}
    })
    const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    harness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = harness.render({ readOnly: false })
    holdState = true
    const refreshBtn = () => findAll(tree, n => n.type === 'button' && /^(Refresh|Loading…)$/i.test(textOf(n)))[0]
    assert.equal(refreshBtn().props.disabled, false)
    refreshBtn().props.onClick()
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, true, 'manual refresh disables Refresh button')

    // External signed-in broadcast with details overtakes the pending manual refresh.
    mod.publishDesktopAccountState({
      ...signedInBase,
      balance: { status: 'ready', value: [{ currency: 'CNY', balance: '25.00' }], bonusWallets: [] },
    }, { source: 'bridge' })
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, false, 'external details update clears superseded Refresh busy state')
    stateResolvers.shift()(signedInBase)
    await new Promise(resolve => setTimeout(resolve, 15))
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, false)

    // Two overlapping manual refreshes: older settlement preserves newer busy state until newer finishes.
    const firstClick = refreshBtn().props.onClick
    firstClick()
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, true)
    // Simulate a second overlapping manual refresh invocation.
    firstClick()
    tree = harness.render({ readOnly: false })
    assert.equal(stateResolvers.length, 2)
    stateResolvers[0](signedInBase)
    await new Promise(resolve => setTimeout(resolve, 15))
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, true, 'older refresh settling must preserve newer refresh busy state')
    stateResolvers[1](signedInBase)
    await new Promise(resolve => setTimeout(resolve, 15))
    tree = harness.render({ readOnly: false })
    assert.equal(refreshBtn().props.disabled, false, 'newer refresh settling re-enables Refresh button')
  }

  // 6. Routine state reads (pinned DSH `signed-out` idle repeat, unchanged prior failure, or
  //    matching initializing attempt observed first in a read) must NOT discard a valid start reply;
  //    credential-stored replies carrying an attempt URL must never auto-open.
  for (const [label, seedView, interveningReadView, startAttempt] of [
    [
      'pending mount refresh repeating signed-out idle',
      { status: 'signed-out', links: {}, attempt: null },
      { status: 'signed-out', links: {}, attempt: null },
      { id: 'att-read-idle-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=idle' },
    ],
    [
      'retry after unchanged previous failed attempt',
      { status: 'signed-out', links: {}, attempt: { id: 'att-prev-fail', phase: 'failed', errorCode: 'no-response' } },
      { status: 'signed-out', links: {}, attempt: { id: 'att-prev-fail', phase: 'failed', errorCode: 'no-response' } },
      { id: 'att-retry-new', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=retry' },
    ],
    [
      'matching new attempt first observed as initializing in a read',
      { status: 'signed-out', links: {}, attempt: { id: 'att-old-fail', phase: 'failed', errorCode: 'protocol' } },
      { status: 'signed-out', links: {}, attempt: { id: 'att-match-1', phase: 'initializing' } },
      { id: 'att-match-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=match' },
    ],
  ]) {
    const opened = []
    let resolveMountState
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        return new Promise((resolve) => { resolveMountState = resolve })
      }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveStart = resolve })
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    // Seed cached signed-out state before mounting Settings (matching real cached mount + refresh).
    mod.publishDesktopAccountState({ available: true, view: seedView }, { source: 'seed' })
    const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    let tree = harness.render({ readOnly: false })
    const signInBtn = findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0]
    assert.ok(signInBtn, `${label}: Sign in button renders from cached state`)
    signInBtn.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Intervening routine state read resolves while startSignIn is still in flight.
    resolveMountState({ available: true, view: interveningReadView })
    await new Promise(resolve => setTimeout(resolve, 10))
    resolveStart({ available: true, view: { status: 'signed-out', links: {}, attempt: startAttempt } })
    await new Promise(resolve => setTimeout(resolve, 20))
    tree = harness.render({ readOnly: false })
    const expectedUrl = `${startAttempt.authorizeUrl}&theme=light`
    assert.deepEqual(opened, [expectedUrl], `${label}: valid start reply opens browser once`)
    assert.equal(findAll(tree, n => n.type === 'a' && n.props?.href === expectedUrl).length, 1, `${label}: manual Open sign-in link remains visible`)
    harness.unmount()
  }

  // Bridge also preserves a valid start after an identical idle signed-out broadcast,
  // and neither surface auto-opens when a reply reports credential-stored (with or without a URL).
  {
    const opened = []
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStart = resolve })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    await bridge.refresh()
    const startPromise = bridge.signInEntry().inject().startSignIn()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Identical idle broadcast from another surface does not invalidate the valid start.
    mod.publishDesktopAccountState({ available: true, view: { status: 'signed-out', links: {}, attempt: null } }, { source: 'settings' })
    resolveStart({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-bridge-ok', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=ok' } },
    })
    const okReply = await startPromise
    assert.equal(okReply.stale, undefined)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-bridge-ok')

    // Credential-stored start reply carrying a stray attempt URL must never open a browser.
    const credSettings = createHarness(mod.AccountSettingsPage, { readOnly: false })
    credSettings.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    mod.publishDesktopAccountState({ available: true, view: { status: 'signed-out', links: {}, attempt: null } }, { source: 'other', mutation: true })
    const credTree = credSettings.render({ readOnly: false })
    findAll(credTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    resolveStart({
      available: true,
      view: { status: 'credential-stored', links: {}, attempt: { id: 'att-cred-stray', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=stray' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    credSettings.render({ readOnly: false })
    assert.deepEqual(opened, [], 'credential-stored view must never trigger automatic browser open')
    credSettings.unmount()
    stopSub()
  }

  // 7. A late idle state read from an unmounted Settings page must not write cache, publish to
  //    accountBus, suppress the modal's live attempt, or stop the modal from polling to waiting-browser.
  {
    const opened = []
    let resolveAbandonedSettingsRead
    let modalSignInStarted = false
    let hostPhase = 'idle'
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        if (!modalSignInStarted && !resolveAbandonedSettingsRead) {
          return new Promise((resolve) => { resolveAbandonedSettingsRead = resolve })
        }
        if (hostPhase === 'initializing') {
          return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: 'att-modal-live', phase: 'initializing' } } }
        }
        if (hostPhase === 'waiting-browser') {
          return {
            available: true,
            view: {
              status: 'signed-out',
              links: {},
              attempt: { id: 'att-modal-live', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=live' },
            },
          }
        }
        return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      }
      if (ep === 'engine-account-signin') {
        modalSignInStarted = true
        hostPhase = 'initializing'
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: 'att-modal-live', phase: 'initializing' } } }
      }
      return {}
    })
    sandbox.window.open = (url, target, features) => { opened.push([url, target, features]) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }

    // Mount Settings (starts an idle state read) and then unmount Settings while that read is still pending.
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    assert.ok(resolveAbandonedSettingsRead, 'Settings mount initiated state read')
    settingsHarness.unmount()

    // Open the modal and start a new sign-in attempt that initially returns initializing.
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-modal-live')
    assert.match(textOf(modalTree), /Starting sign in/i)

    // Deliver the abandoned idle read from the closed Settings page before the host reaches waiting-browser.
    resolveAbandonedSettingsRead({ available: true, view: { status: 'signed-out', links: {}, attempt: null } })
    await new Promise(resolve => setTimeout(resolve, 20))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-modal-live', 'abandoned Settings read must not clear live modal attempt')
    assert.match(textOf(modalTree), /Starting sign in/i, 'modal stays in initializing and keeps polling')

    // Host now transitions to waiting-browser; fast 300ms polling picks it up, opens once, and renders manual link.
    hostPhase = 'waiting-browser'
    await new Promise(resolve => setTimeout(resolve, 380))
    modalTree = modalHarness.render(modalProps)
    assert.deepEqual(opened, [['https://platform.deepseek.com/dsh/authorize?s=live&theme=light', '_blank', 'noopener,noreferrer']])
    assert.equal(findAll(modalTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=live&theme=light').length, 1)
    modalHarness.unmount()
    stopSub()
  }

  // 8. Sidebar sign-out held behind after() roster refresh must not clear or suppress a newer
  //    attempt B started in Settings while the roster refresh is pending.
  {
    const opened = []
    let releaseRosterRefresh
    let hostView = { status: 'credential-stored', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-signout') {
        hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-signin') {
        hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-after-signout-B', phase: 'initializing' } }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-state') {
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url, target, features) => { opened.push([url, target, features]) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({
      call: (ep, body) => sandbox.__testCall(ep, body),
      after: promise => promise.then(async (value) => {
        await new Promise((resolve) => { releaseRosterRefresh = resolve })
        return value
      }),
    })
    const stopSub = bridge.subscribeExternal()
    await bridge.refresh()
    assert.equal(bridge.account.getSnapshot().view?.status, 'credential-stored')

    // Start sidebar sign-out; sign-out RPC completes, while after() roster refresh stays held.
    const signOutPromise = bridge.signInEntry().inject().signOut()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(releaseRosterRefresh, 'roster refresh inside after() is pending')
    assert.equal(bridge.account.getSnapshot().view?.status, 'signed-out', 'sign-out state applies before roster refresh finishes')

    // Settings mounts on the signed-out host and starts attempt B (initializing).
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    let settingsTree = settingsHarness.render({ readOnly: false })
    findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    settingsTree = settingsHarness.render({ readOnly: false })
    assert.match(textOf(settingsTree), /Starting sign in/i)

    // Release the held roster refresh; attempt B must survive, keep polling, open once, and show manual link.
    releaseRosterRefresh()
    await signOutPromise
    await new Promise(resolve => setTimeout(resolve, 15))
    settingsTree = settingsHarness.render({ readOnly: false })
    assert.match(textOf(settingsTree), /Starting sign in/i, 'releasing after() must not clear attempt B')

    hostView = {
      status: 'signed-out',
      links: { usageUrl: '', topUpUrl: '' },
      attempt: { id: 'att-after-signout-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=B-signout' },
    }
    await new Promise(resolve => setTimeout(resolve, 380))
    settingsTree = settingsHarness.render({ readOnly: false })
    assert.deepEqual(opened, [['https://platform.deepseek.com/dsh/authorize?s=B-signout&theme=light', '_blank', 'noopener,noreferrer']])
    assert.equal(findAll(settingsTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=B-signout&theme=light').length, 1)
    settingsHarness.unmount()
    stopSub()
  }

  // 9. Delayed Settings cancel reply for A arriving after Settings closed and modal started B
  //    must not clear or suppress B.
  {
    const opened = []
    let resolveCancelA
    let hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-old-A', phase: 'initializing' } }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-cancel') {
        return new Promise((resolve) => { resolveCancelA = resolve })
      }
      if (ep === 'engine-account-signin') {
        hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-new-B', phase: 'initializing' } }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-state') {
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url, target, features) => { opened.push([url, target, features]) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }

    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsTree = settingsHarness.render({ readOnly: false })
    findAll(settingsTree, n => n.type === 'button' && /Cancel/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveCancelA, 'Settings cancel for A is in flight')
    settingsHarness.unmount()

    // Modal opens and starts fresh attempt B while Settings' cancel reply for A is still in flight.
    hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: null }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-new-B')

    // Delayed cancel reply for A arrives; attempt B must remain intact and poll to waiting-browser.
    resolveCancelA({ available: true, view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-old-A', phase: 'cancelled' } } })
    await new Promise(resolve => setTimeout(resolve, 20))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-new-B', 'delayed cancel reply for A must not overwrite B')

    hostView = {
      status: 'signed-out',
      links: { usageUrl: '', topUpUrl: '' },
      attempt: { id: 'att-new-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=B-cancel' },
    }
    await new Promise(resolve => setTimeout(resolve, 380))
    modalTree = modalHarness.render(modalProps)
    assert.deepEqual(opened, [['https://platform.deepseek.com/dsh/authorize?s=B-cancel&theme=light', '_blank', 'noopener,noreferrer']])
    assert.equal(findAll(modalTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=B-cancel&theme=light').length, 1)
    modalHarness.unmount()
    stopSub()
  }

  // 10. A late cancellation completion for A arriving AFTER the user clicks Sign in for B but
  //     BEFORE B's first reply must NOT invalidate B (tested in both Settings->Modal and Bridge->Settings).
  {
    // Direction 1: Settings cancels A (held), host shows cancelled A, Modal clicks Sign in for B (held),
    // Settings cancel reply resolves, then B's waiting-browser reply resolves -> opens once & shows link.
    const opened = []
    let resolveCancelA
    let resolveStartB
    let hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir1-A', phase: 'initializing' } }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-cancel') return new Promise((resolve) => { resolveCancelA = resolve })
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStartB = resolve })
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      return {}
    })
    sandbox.window.open = (url, target, features) => { opened.push([url, target, features]) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsTree = settingsHarness.render({ readOnly: false })
    findAll(settingsTree, n => n.type === 'button' && /Cancel/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveCancelA)
    settingsHarness.unmount()

    hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir1-A', phase: 'cancelled' } }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveStartB, 'Modal start for B is in flight')

    // Deliver A's cancel completion BEFORE B's first reply arrives.
    resolveCancelA({ available: true, view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir1-A', phase: 'cancelled' } } })
    await new Promise(resolve => setTimeout(resolve, 15))
    // Now deliver B's waiting-browser reply.
    resolveStartB({
      available: true,
      view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir1-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=dir1-B' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    modalTree = modalHarness.render(modalProps)
    assert.deepEqual(opened, [['https://platform.deepseek.com/dsh/authorize?s=dir1-B&theme=light', '_blank', 'noopener,noreferrer']], 'Settings cancel completion for A must not invalidate Modal pending start B')
    assert.equal(findAll(modalTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=dir1-B&theme=light').length, 1)
    modalHarness.unmount()
    stopSub()
  }

  {
    // Direction 2: Bridge cancels A (held), host shows cancelled A, Settings clicks Sign in for B (held),
    // Bridge cancel reply resolves, then B's waiting-browser reply resolves -> opens once & shows link.
    const opened = []
    let resolveCancelA
    let resolveStartB
    let hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir2-A', phase: 'initializing' } }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-cancel') return new Promise((resolve) => { resolveCancelA = resolve })
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStartB = resolve })
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      return {}
    })
    sandbox.window.open = (url, target, features) => { opened.push([url, target, features]) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    await bridge.refresh()
    const cancelPromise = bridge.signInEntry().inject().cancelSignIn('att-dir2-A')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveCancelA)

    hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir2-A', phase: 'cancelled' } }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    let settingsTree = settingsHarness.render({ readOnly: false })
    findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveStartB, 'Settings start for B is in flight')

    // Deliver Bridge's cancel completion for A BEFORE B's first reply arrives.
    resolveCancelA({ available: true, view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir2-A', phase: 'cancelled' } } })
    await cancelPromise
    await new Promise(resolve => setTimeout(resolve, 15))
    // Now deliver B's waiting-browser reply.
    resolveStartB({
      available: true,
      view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-dir2-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=dir2-B' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    settingsTree = settingsHarness.render({ readOnly: false })
    assert.deepEqual(opened, [['https://platform.deepseek.com/dsh/authorize?s=dir2-B&theme=light', '_blank', 'noopener,noreferrer']], 'Bridge cancel completion for A must not invalidate Settings pending start B')
    assert.equal(findAll(settingsTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=dir2-B&theme=light').length, 1)
    settingsHarness.unmount()
    stopSub()
  }

  // 11. A late cancellation reply for A arriving AFTER the modal already displays a terminal
  //     failed/expired attempt B must preserve B and its error feedback in bus, bridge, and modal.
  for (const [label, terminalB, expectedErrorRe] of [
    ['failed network attempt B', { id: 'att-term-fail-B', phase: 'failed', errorCode: 'no-response' }, /check your network connection/i],
    ['expired attempt B', { id: 'att-term-exp-B', phase: 'expired' }, /expired/i],
  ]) {
    let resolveCancelA
    let hostView = {
      status: 'signed-out',
      links: { usageUrl: '', topUpUrl: '' },
      attempt: { id: 'att-term-A', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=termA' },
    }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-cancel') return new Promise((resolve) => { resolveCancelA = resolve })
      if (ep === 'engine-account-signin') {
        hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: terminalB }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      return {}
    })
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }

    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsTree = settingsHarness.render({ readOnly: false })
    findAll(settingsTree, n => n.type === 'button' && /Cancel/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveCancelA, `${label}: Settings cancel for A is held`)
    settingsHarness.unmount()

    hostView = { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-term-A', phase: 'cancelled' } }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, terminalB.id)
    assert.match(textOf(modalTree), expectedErrorRe, `${label}: modal displays B feedback before late cancel`)

    // Release the held cancellation response for A; B and its feedback must remain intact.
    resolveCancelA({ available: true, view: { status: 'signed-out', links: { usageUrl: '', topUpUrl: '' }, attempt: { id: 'att-term-A', phase: 'cancelled' } } })
    await new Promise(resolve => setTimeout(resolve, 20))
    modalTree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, terminalB.id, `${label}: bridge retains terminal B`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.phase, terminalB.phase)
    assert.match(textOf(modalTree), expectedErrorRe, `${label}: modal retains B error feedback after late cancel for A`)
    modalHarness.unmount()
    stopSub()
  }

  // 12. Cross-surface concurrent sign-in starts producing distinct attempt IDs arriving out of
  //     order (Settings→Modal and Modal→Settings) must keep the newer attempt B live and open
  //     only B once, without letting delayed A overwrite B or pop a second browser window.
  for (const firstSurface of ['settings', 'modal']) {
    const opened = []
    const pendingStarts = []
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsTree = settingsHarness.render({ readOnly: false })
    const modalTree = modalHarness.render(modalProps)
    const clickSettings = () => findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    const clickModal = () => findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    if (firstSurface === 'settings') {
      clickSettings()
      clickModal()
    } else {
      clickModal()
      clickSettings()
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2, `${firstSurface}: both concurrent starts are in flight`)
    const attA = { id: `att-race-${firstSurface}-A`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${firstSurface}A` }
    const attB = { id: `att-race-${firstSurface}-B`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${firstSurface}B` }
    // Newer start B arrives first; host view is now B.
    hostView = { status: 'signed-out', links: {}, attempt: attB }
    pendingStarts[1]({ available: true, view: hostView })
    await new Promise(resolve => setTimeout(resolve, 20))
    // Older start A arrives late with superseded: false (in-transit when B started).
    pendingStarts[0]({ available: true, view: { status: 'signed-out', links: {}, attempt: attA } })
    await new Promise(resolve => setTimeout(resolve, 25))
    const settingsAfter = settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    const expectedBUrl = `https://platform.deepseek.com/dsh/authorize?s=${firstSurface}B&theme=light`
    assert.deepEqual(opened, [expectedBUrl], `${firstSurface}: only newer attempt B opens once; stale A must not open`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, attB.id, `${firstSurface}: bridge keeps newer attempt B`)
    assert.equal(findAll(settingsAfter, n => n.type === 'a' && n.props?.href === expectedBUrl).length, 1, `${firstSurface}: Settings retains manual link for B`)
    settingsHarness.unmount()
    modalHarness.unmount()
    stopSub()
  }

  // 13. While DesktopDeepSeekSignInModal awaits engine-account-signin, Close/Cancel/API-key
  //     controls remain responsive; dismissing or switching to API key cancels an orphan host
  //     attempt on resolution, unless another surface has already started a newer attempt.
  {
    const opened = []
    const cancelledIds = []
    const pendingStarts = []
    let completed = 0
    let apiKeyClicks = 0
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => { completed += 1 },
      useApiKey: () => { apiKeyClicks += 1 },
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = modalHarness.render(modalProps)
    const closeBtn = findAll(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0]
    const cancelBtn = findAll(tree, n => n.type === 'button' && /^Cancel$/i.test(textOf(n)))[0]
    const apiKeyBtn = findAll(tree, n => n.type === 'button' && /Enter a DeepSeek API key/i.test(textOf(n)))[0]
    const signInBtn = findAll(tree, n => n.type === 'button' && /Waiting for sign-in/i.test(textOf(n)))[0]
    assert.equal(closeBtn.props.disabled, false, 'Close button stays enabled while waiting for sign-in init')
    assert.equal(cancelBtn.props.disabled, false, 'Cancel button stays enabled while waiting for sign-in init')
    assert.equal(apiKeyBtn.props.disabled, false, 'Enter API key button stays enabled while waiting for sign-in init')
    assert.equal(signInBtn.props.disabled, true, 'Sign in button disables to prevent duplicate clicks')

    // Click Cancel while startSignIn is still pending; modal closes immediately and cancels orphan.
    cancelBtn.props.onClick()
    assert.equal(completed, 1, 'Cancel closes modal immediately without waiting for 4s host timeout')
    pendingStarts[0]({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-modal-orphan-1', phase: 'initializing' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, ['att-modal-orphan-1'], 'dismissing during wait cancels orphan initializing attempt')
    assert.deepEqual(opened, [], 'dismissed modal never opens browser')

    // Switching to API key during wait invokes useApiKey immediately and cancels orphan unless superseded.
    tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Enter a DeepSeek API key/i.test(textOf(n)))[0].props.onClick()
    assert.equal(apiKeyClicks, 1)
    pendingStarts[1]({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-modal-orphan-2', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=orphan2' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, ['att-modal-orphan-1', 'att-modal-orphan-2'])

    // If Settings starts a newer attempt before dismissed modal's start resolves, modal must NOT cancel.
    tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /^Cancel$/i.test(textOf(n)))[0].props.onClick()
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const sTree = settingsHarness.render({ readOnly: false })
    findAll(sTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    pendingStarts[2]({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-modal-superseded', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=sup' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, ['att-modal-orphan-1', 'att-modal-orphan-2'], 'dismissed modal does not cancel after a newer Settings start')
    pendingStarts[3]({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-settings-winner', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=win' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=win&theme=light'])
    settingsHarness.unmount()
    modalHarness.unmount()
    stopSub()
  }

  // 14. Unmounting AccountSettingsPage during engine-account-signin or during initializing
  //     polling still publishes to accountBus and opens the browser once when ready (including
  //     after returning to Settings or opening the sign-in modal).
  {
    const opened = []
    let resolveBgStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveBgStart = resolve })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const tree = settingsHarness.render({ readOnly: false })
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Switch Settings tab / close Settings while RPC is still in flight.
    settingsHarness.unmount()
    resolveBgStart({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-settings-bg-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=bg1' } },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-settings-bg-1', 'unmounted Settings still broadcasts valid start reply to accountBus/bridge')
    assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=bg1&theme=light'], 'unmounted Settings still opens authorizeUrl once')
    stopSub()
  }
  for (const resumeSurface of ['settings', 'modal']) {
    const opened = []
    let pollCount = 0
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-signin') {
        hostView = { status: 'signed-out', links: {}, attempt: { id: `att-resume-${resumeSurface}`, phase: 'initializing' } }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-state') {
        if (hostView.attempt?.phase === 'initializing') {
          pollCount += 1
          if (pollCount >= 2) {
            hostView = {
              status: 'signed-out',
              links: {},
              attempt: {
                id: `att-resume-${resumeSurface}`,
                phase: 'waiting-browser',
                authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=resume-${resumeSurface}`,
              },
            }
          }
        }
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const tree = settingsHarness.render({ readOnly: false })
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    // Unmount Settings while attempt is still initializing.
    settingsHarness.unmount()

    let resumeHarness
    if (resumeSurface === 'settings') {
      resumeHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
      resumeHarness.render({ readOnly: false })
    } else {
      const entry = bridge.signInEntry()
      const injected = entry.inject()
      const Modal = entry.component
      const modalProps = {
        useAccount: sel => sel(injected.hooks.account.getSnapshot()),
        refresh: injected.refresh,
        startSignIn: injected.startSignIn,
        cancelSignIn: injected.cancelSignIn,
        complete: () => {},
      }
      resumeHarness = createHarness(Modal, modalProps)
      resumeHarness.render(modalProps)
    }
    const deadline = Date.now() + 2000
    while (opened.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 80))
      if (resumeSurface === 'settings') {
        resumeHarness.render({ readOnly: false })
      } else {
        const entry = bridge.signInEntry()
        const injected = entry.inject()
        resumeHarness.render({
          useAccount: sel => sel(injected.hooks.account.getSnapshot()),
          refresh: injected.refresh,
          startSignIn: injected.startSignIn,
          cancelSignIn: injected.cancelSignIn,
          complete: () => {},
        })
      }
    }
    assert.deepEqual(
      opened,
      [`https://platform.deepseek.com/dsh/authorize?s=resume-${resumeSurface}&theme=light`],
      `returning via ${resumeSurface} after Settings unmount preserves pending auto-open once`,
    )
    resumeHarness.unmount()
    stopSub()
  }

  // 15. authorizeUrlWithTheme fails closed to null on syntactically invalid http(s) strings.
  {
    const { mod } = loadMod(async () => ({}))
    assert.equal(mod.authorizeUrlWithTheme('https://'), null)
    assert.equal(mod.authorizeUrlWithTheme('http://[::1'), null)
    assert.equal(mod.authorizeUrlWithTheme('http://invalid host/auth'), null)
    assert.equal(mod.authorizeUrlWithTheme('javascript:alert(1)'), null)
    assert.equal(
      mod.authorizeUrlWithTheme('https://platform.deepseek.com/dsh/authorize?s=ok', 'dark'),
      'https://platform.deepseek.com/dsh/authorize?s=ok&theme=dark',
    )
  }

  // 16. Modal abandonment cancels known active attempts exactly once (Cancel after state read
  //     during start RPC, API-key switch after initializing, unmount after initializing) while
  //     preserving newer attempts and same-ID attempts taken over by a newer start.
  {
    // (a) Bottom Cancel after a state refresh exposes the attempt ID while start RPC is pending.
    const opened = []
    const cancelledIds = []
    let resolveStart
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    let completed = 0
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStart = resolve })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        hostView = { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } }
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => { completed += 1 },
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    // State refresh exposes the attempt ID in initializing before the start RPC resolves.
    hostView = { status: 'signed-out', links: {}, attempt: { id: 'att-cancel-mid-1', phase: 'initializing' } }
    await bridge.refresh()
    tree = modalHarness.render(modalProps)
    const cancelBtn = findAll(tree, n => n.type === 'button' && /^Cancel$/i.test(textOf(n)))[0]
    assert.ok(cancelBtn && cancelBtn.props.disabled === false)
    cancelBtn.props.onClick()
    assert.equal(completed, 1, 'bottom Cancel closes immediately while start RPC is pending')
    resolveStart({
      available: true,
      view: {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-cancel-mid-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=mid1' },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(cancelledIds, ['att-cancel-mid-1'], 'Cancel after state read during start RPC issues exactly one cancel')
    assert.deepEqual(opened, [], 'cancelled attempt never opens browser')
    modalHarness.unmount()
  }
  for (const abandonMode of ['api-key', 'unmount']) {
    const opened = []
    const cancelledIds = []
    let apiKeyClicks = 0
    const attId = `att-settled-${abandonMode}`
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') {
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: attId, phase: 'initializing' } } }
      }
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
      useApiKey: () => { apiKeyClicks += 1 },
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    tree = modalHarness.render(modalProps)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, attId)
    if (abandonMode === 'api-key') {
      findAll(tree, n => n.type === 'button' && /Enter a DeepSeek API key/i.test(textOf(n)))[0].props.onClick()
      assert.equal(apiKeyClicks, 1)
    }
    modalHarness.unmount()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, [attId], `${abandonMode} after initializing cancels owned attempt exactly once`)
    assert.deepEqual(opened, [], `${abandonMode} abandonment opens zero browsers`)
  }
  for (const takeoverId of ['att-takeover-new', 'att-takeover-same']) {
    // Modal starts initializing attempt, then Settings starts a newer sign-in (new ID or same ID);
    // Modal switching to API key and unmounting must NOT cancel or suppress Settings' attempt.
    const opened = []
    const cancelledIds = []
    let startCount = 0
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const initialId = takeoverId === 'att-takeover-same' ? 'att-takeover-same' : 'att-takeover-orig'
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') {
        startCount += 1
        const id = startCount === 1 ? initialId : takeoverId
        hostView = { status: 'signed-out', links: {}, attempt: { id, phase: 'initializing' } }
        return { available: true, view: hostView }
      }
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
      useApiKey: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    modalHarness.render(modalProps)
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    let modalTree = modalHarness.render(modalProps)
    const sTree = settingsHarness.render({ readOnly: false })
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    // Settings starts a newer attempt (distinct ID or same-ID takeover) advancing startSeq.
    findAll(sTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    // Modal now switches to API key and unmounts; must preserve Settings' attempt.
    modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Enter a DeepSeek API key/i.test(textOf(n)))[0].props.onClick()
    modalHarness.unmount()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, [], `${takeoverId}: modal abandonment must not cancel attempt taken over by newer start`)
    hostView = {
      status: 'signed-out',
      links: {},
      attempt: { id: takeoverId, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${takeoverId}` },
    }
    const deadline = Date.now() + 1500
    while (opened.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 80))
      settingsHarness.render({ readOnly: false })
    }
    assert.deepEqual(opened, [`https://platform.deepseek.com/dsh/authorize?s=${takeoverId}&theme=light`], `${takeoverId}: newer Settings start still opens browser once`)
    settingsHarness.unmount()
    stopSub()
  }

  // 17. Returning to Settings BEFORE the first instance's startSignIn settles must invalidate
  //     the remount's held idle read so the initializing attempt survives, polls to waiting-browser,
  //     opens the browser once, and exposes the manual link.
  {
    const opened = []
    let resolveStart1
    let resolveRemountIdleRead
    let stateCalls = 0
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveStart1 = resolve })
      }
      if (ep === 'engine-account-state') {
        stateCalls += 1
        if (stateCalls === 1) return { available: true, view: hostView }
        if (stateCalls === 2) return new Promise((resolve) => { resolveRemountIdleRead = resolve })
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }

    const firstHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    firstHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    const firstTree = firstHarness.render({ readOnly: false })
    findAll(firstTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveStart1, 'first Settings instance started sign-in RPC')
    firstHarness.unmount()

    // Remount a second Settings instance while the first start RPC is still pending.
    const secondHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    secondHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(resolveRemountIdleRead, 'second Settings instance initiated mount state read')

    // First instance's start settles as initializing, then second instance's stale idle read arrives.
    hostView = { status: 'signed-out', links: {}, attempt: { id: 'att-remount-handoff', phase: 'initializing' } }
    resolveStart1({ available: true, view: hostView })
    await new Promise(resolve => setTimeout(resolve, 15))
    secondHarness.render({ readOnly: false })
    resolveRemountIdleRead({ available: true, view: { status: 'signed-out', links: {}, attempt: null } })
    await new Promise(resolve => setTimeout(resolve, 15))
    secondHarness.render({ readOnly: false })

    // Host advances to waiting-browser; second instance must poll, open once, and show manual link.
    hostView = {
      status: 'signed-out',
      links: {},
      attempt: {
        id: 'att-remount-handoff',
        phase: 'waiting-browser',
        authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=remount-handoff',
      },
    }
    const deadline = Date.now() + 2000
    while (opened.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 80))
      secondHarness.render({ readOnly: false })
    }
    const finalTree = secondHarness.render({ readOnly: false })
    assert.deepEqual(
      opened,
      ['https://platform.deepseek.com/dsh/authorize?s=remount-handoff&theme=light'],
      'remounted Settings preserves handoff across stale mount read and opens once',
    )
    assert.equal(
      findAll(finalTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=remount-handoff&theme=light').length,
      1,
      'remounted Settings renders manual Open sign-in link',
    )
    secondHarness.unmount()
  }

  // 18. Closing the older modal with X (or dialog Escape/scrim onClose) after Settings starts
  //     a newer sign-in (both same-ID and distinct-ID takeover, even while both start RPCs are
  //     pending and a refresh exposes the attempt) must issue zero cancellations and let Settings
  //     open the browser once and render the manual link.
  for (const mode of ['same-id', 'distinct-id']) {
    const opened = []
    const cancelledIds = []
    const pendingStarts = []
    let completed = 0
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const modalId = mode === 'same-id' ? 'att-close-shared' : 'att-close-modal-old'
    const settingsId = mode === 'same-id' ? 'att-close-shared' : 'att-close-settings-new'
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        hostView = { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } }
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => { completed += 1 },
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    let settingsTree = settingsHarness.render({ readOnly: false })
    let modalTree = modalHarness.render(modalProps)

    // Modal starts first, then Settings starts before either start RPC resolves.
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2, `${mode}: both start RPCs pending`)

    // A normal state refresh exposes the initializing attempt in the modal before either RPC resolves.
    hostView = { status: 'signed-out', links: {}, attempt: { id: settingsId, phase: 'initializing' } }
    await bridge.refresh()
    modalTree = modalHarness.render(modalProps)

    // Click Close (X) on the older modal.
    const closeBtn = findAll(modalTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0]
    assert.ok(closeBtn && closeBtn.props.disabled === false)
    closeBtn.props.onClick()
    assert.equal(completed, 1, `${mode}: older modal closes immediately`)
    modalHarness.unmount()

    // Now resolve the older modal start and the newer Settings URL-bearing start.
    const expectedUrl = `https://platform.deepseek.com/dsh/authorize?s=close-${mode}`
    hostView = { status: 'signed-out', links: {}, attempt: { id: settingsId, phase: 'waiting-browser', authorizeUrl: expectedUrl } }
    pendingStarts[0]({ available: true, view: { status: 'signed-out', links: {}, attempt: { id: modalId, phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=stale-modal' } } })
    pendingStarts[1]({ available: true, view: hostView })
    await new Promise(resolve => setTimeout(resolve, 25))
    settingsTree = settingsHarness.render({ readOnly: false })

    assert.deepEqual(cancelledIds, [], `${mode}: closing older modal must issue zero cancellations`)
    assert.deepEqual(opened, [`${expectedUrl}&theme=light`], `${mode}: Settings start opens browser once`)
    assert.equal(
      findAll(settingsTree, n => n.type === 'a' && n.props?.href === `${expectedUrl}&theme=light`).length,
      1,
      `${mode}: Settings renders manual Open sign-in link`,
    )
    settingsHarness.unmount()
    stopSub()
  }

  // 19. A failing cold lazy import of reconciliation helpers must not discard a successful
  //     host sign-out or leave stale signed-in state, while genuine RPC failures still reject.
  {
    let signOutCalls = 0
    let resolveSignOut
    let rejectLoader
    let refreshModelsCalls = 0
    let afterCalls = 0
    const busUpdates = []
    let hostView = { status: 'credential-stored', links: {}, attempt: null }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signout') {
        signOutCalls += 1
        return new Promise((resolve) => { resolveSignOut = resolve })
      }
      return {}
    })
    const bridge = mod.createDesktopAccountBridge({
      call: (ep, body) => sandbox.__testCall(ep, body),
      after: async (p) => { afterCalls += 1; return p },
      refreshModels: async () => { refreshModelsCalls += 1 },
      loadOpen: () => new Promise((_, reject) => { rejectLoader = reject }),
    })
    const stopWatch = mod.subscribeDesktopAccountState(reply => busUpdates.push(reply))
    await bridge.refresh()
    assert.equal(bridge.account.getSnapshot().view?.status, 'credential-stored')
    busUpdates.length = 0
    refreshModelsCalls = 0

    const signOutPromise = bridge.signInEntry().inject().signOut()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(rejectLoader && resolveSignOut, 'signOut dispatched both RPC and cold helper loader')
    // Reject the cold helper chunk BEFORE the host RPC settles.
    rejectLoader(new Error('synthetic chunk load failure'))
    await new Promise(resolve => setTimeout(resolve, 10))
    hostView = { status: 'signed-out', links: {}, attempt: null }
    resolveSignOut({ available: true, view: hostView })

    const signOutReply = await signOutPromise
    assert.equal(signOutReply.view?.status, 'signed-out')
    assert.equal(signOutCalls, 1, 'sign-out RPC must not be resent on helper chunk failure')
    assert.equal(bridge.account.getSnapshot().view?.status, 'signed-out', 'account source reflects signed-out')
    assert.equal(busUpdates.at(-1)?.view?.status, 'signed-out', 'accountBus broadcasts signed-out')
    assert.equal(refreshModelsCalls, 1, 'sign-out still triggers model refresh')
    assert.equal(afterCalls, 1, 'sign-out still invokes after callback')
    stopWatch()

    // Genuine host RPC rejection must still reject to the caller.
    const failingBridge = mod.createDesktopAccountBridge({
      call: async (ep) => {
        if (ep === 'engine-account-signout') throw new Error('host signout failed')
        return { available: true, view: { status: 'credential-stored', links: {}, attempt: null } }
      },
      after: p => p,
      loadOpen: () => Promise.reject(new Error('synthetic chunk load failure')),
    })
    await assert.rejects(
      () => failingBridge.signInEntry().inject().signOut(),
      /host signout failed/,
      'genuine RPC failure still propagates',
    )

    // cancelSignIn also routes through runMutation; a failing helper chunk must not discard
    // a successful host cancel or leave the attempt active.
    {
      let hostCancelView = { status: 'signed-out', links: {}, attempt: { id: 'att-cancel-loader-fail', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=cf' } }
      const { mod: modCan, sandbox: sbCan } = loadMod(async (ep, body) => {
        if (ep === 'engine-account-state') return { available: true, view: hostCancelView }
        if (ep === 'engine-account-cancel') {
          hostCancelView = { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } }
          return { available: true, view: hostCancelView }
        }
        return {}
      })
      const canBridge = modCan.createDesktopAccountBridge({
        call: (ep, body) => sbCan.__testCall(ep, body),
        after: p => p,
        loadOpen: () => Promise.reject(new Error('synthetic chunk load failure')),
      })
      await canBridge.refresh()
      await canBridge.signInEntry().inject().cancelSignIn('att-cancel-loader-fail')
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(canBridge.account.getSnapshot().view?.attempt?.phase, 'cancelled', 'cancelSignIn converges to cancelled when helper chunk fails')
    }

    // Out-of-order distinct attempts via direct bridge startSignIn: older modal reply must be
    // stale and never open A after Settings already accepted and opened B.
    {
      const opened = []
      const pendingStarts = []
      let hostView = { status: 'signed-out', links: {}, attempt: null }
      const { mod: modFallback, sandbox: sbFallback } = loadMod(async (ep) => {
        if (ep === 'engine-account-state') return { available: true, view: hostView }
        if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
        return {}
      })
      sbFallback.window.open = (url) => { opened.push(url) }
      sbFallback.window.location = { origin: 'http://127.0.0.1:4173' }
      const fallbackBridge = modFallback.createDesktopAccountBridge({
        call: (ep, body) => sbFallback.__testCall(ep, body),
        after: p => p,
      })
      const stopFb = fallbackBridge.subscribeExternal()
      const fbEntry = fallbackBridge.signInEntry()
      const fbInj = fbEntry.inject()
      const FbModal = fbEntry.component
      const fbModalProps = {
        useAccount: sel => sel(fbInj.hooks.account.getSnapshot()),
        refresh: fbInj.refresh,
        startSignIn: fbInj.startSignIn,
        cancelSignIn: fbInj.cancelSignIn,
        complete: () => {},
      }
      const fbModalHarness = createHarness(FbModal, fbModalProps)
      const fbSettingsHarness = createHarness(modFallback.AccountSettingsPage, { readOnly: false })
      fbModalHarness.render(fbModalProps)
      fbSettingsHarness.render({ readOnly: false })
      await new Promise(resolve => setTimeout(resolve, 15))
      const fbModalTree = fbModalHarness.render(fbModalProps)
      const fbSettingsTree = fbSettingsHarness.render({ readOnly: false })
      findAll(fbModalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
      findAll(fbSettingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(pendingStarts.length, 2)
      // Settings start B settles first and opens B once.
      hostView = {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-fb-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=fbB' },
      }
      pendingStarts[1]({ available: true, view: hostView })
      await new Promise(resolve => setTimeout(resolve, 20))
      // Delayed modal start A resolves afterwards; must NOT open A or overwrite B.
      pendingStarts[0]({
        available: true,
        view: {
          status: 'signed-out',
          links: {},
          attempt: { id: 'att-fb-A', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=fbA' },
        },
      })
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=fbB&theme=light'], 'bridge startSignIn keeps B and never opens superseded A')
      assert.equal(fallbackBridge.account.getSnapshot().view?.attempt?.id, 'att-fb-B')
      fbModalHarness.unmount()
      fbSettingsHarness.unmount()
      stopFb()
    }

    // Same-ID older-reply-first via direct bridge startSignIn: older modal reply must not suppress
    // the shared ID before the newer Settings start resolves and opens it once.
    {
      const opened = []
      const pendingStarts = []
      const { mod: modSame, sandbox: sbSame } = loadMod(async (ep) => {
        if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
        if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
        return {}
      })
      sbSame.window.open = (url) => { opened.push(url) }
      sbSame.window.location = { origin: 'http://127.0.0.1:4173' }
      const sameBridge = modSame.createDesktopAccountBridge({
        call: (ep, body) => sbSame.__testCall(ep, body),
        after: p => p,
      })
      const stopSame = sameBridge.subscribeExternal()
      const sameEntry = sameBridge.signInEntry()
      const sameInj = sameEntry.inject()
      const SameModal = sameEntry.component
      const sameModalProps = {
        useAccount: sel => sel(sameInj.hooks.account.getSnapshot()),
        refresh: sameInj.refresh,
        startSignIn: sameInj.startSignIn,
        cancelSignIn: sameInj.cancelSignIn,
        complete: () => {},
      }
      const sameModalHarness = createHarness(SameModal, sameModalProps)
      const sameSettingsHarness = createHarness(modSame.AccountSettingsPage, { readOnly: false })
      sameModalHarness.render(sameModalProps)
      sameSettingsHarness.render({ readOnly: false })
      await new Promise(resolve => setTimeout(resolve, 15))
      const sameModalTree = sameModalHarness.render(sameModalProps)
      const sameSettingsTree = sameSettingsHarness.render({ readOnly: false })
      findAll(sameModalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
      findAll(sameSettingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(pendingStarts.length, 2)
      const sharedView = {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-fb-shared', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=fbShared' },
      }
      // Older modal start resolves FIRST with the shared ID; newer Settings start resolves SECOND.
      pendingStarts[0]({ available: true, view: sharedView })
      await new Promise(resolve => setTimeout(resolve, 15))
      pendingStarts[1]({ available: true, view: sharedView })
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=fbShared&theme=light'], 'older modal reply must not suppress shared ID joined by newer Settings start')
      sameModalHarness.unmount()
      sameSettingsHarness.unmount()
      stopSame()
    }

    // Prior failed attempt on bus + modal Try again + Settings Sign in + modal unmounts before
    // shared reply arrives: older modal must not suppress the shared retry ID or cancel it.
    {
      const opened = []
      const cancelledIds = []
      const pendingStarts = []
      const priorFailedView = {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-prior-fail', phase: 'failed', errorCode: 'no-response' },
      }
      const { mod: modRetry, sandbox: sbRetry } = loadMod(async (ep, body) => {
        if (ep === 'engine-account-state') return { available: true, view: priorFailedView }
        if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
        if (ep === 'engine-account-cancel') {
          cancelledIds.push(body?.attemptId)
          return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
        }
        return {}
      })
      sbRetry.window.open = (url) => { opened.push(url) }
      sbRetry.window.location = { origin: 'http://127.0.0.1:4173' }
      const retryBridge = modRetry.createDesktopAccountBridge({
        call: (ep, body) => sbRetry.__testCall(ep, body),
        after: p => p,
      })
      const stopRetry = retryBridge.subscribeExternal()
      const retryEntry = retryBridge.signInEntry()
      const retryInj = retryEntry.inject()
      const RetryModal = retryEntry.component
      const retryModalProps = {
        useAccount: sel => sel(retryInj.hooks.account.getSnapshot()),
        refresh: retryInj.refresh,
        startSignIn: retryInj.startSignIn,
        cancelSignIn: retryInj.cancelSignIn,
        complete: () => {},
      }
      const retryModalHarness = createHarness(RetryModal, retryModalProps)
      const retrySettingsHarness = createHarness(modRetry.AccountSettingsPage, { readOnly: false })
      retryModalHarness.render(retryModalProps)
      retrySettingsHarness.render({ readOnly: false })
      await new Promise(resolve => setTimeout(resolve, 15))
      const retryModalTree = retryModalHarness.render(retryModalProps)
      let retrySettingsTree = retrySettingsHarness.render({ readOnly: false })
      // Modal clicks Try again, Settings clicks Sign in, then modal unmounts before replies arrive.
      findAll(retryModalTree, n => n.type === 'button' && /Try again|Sign in/i.test(textOf(n)))[0].props.onClick()
      findAll(retrySettingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(pendingStarts.length, 2)
      retryModalHarness.unmount()

      const retryView = {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-retry-shared-B', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=retryB' },
      }
      pendingStarts[0]({ available: true, view: retryView })
      await new Promise(resolve => setTimeout(resolve, 15))
      pendingStarts[1]({ available: true, view: retryView })
      await new Promise(resolve => setTimeout(resolve, 20))
      retrySettingsTree = retrySettingsHarness.render({ readOnly: false })
      assert.deepEqual(cancelledIds, [], 'unmounted older modal must not cancel shared retry B')
      assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=retryB&theme=light'], 'Settings retry opens shared attempt B once')
      assert.equal(
        findAll(retrySettingsTree, n => n.type === 'a' && n.props?.href === 'https://platform.deepseek.com/dsh/authorize?s=retryB&theme=light').length,
        1,
        'Settings exposes manual Open sign-in link for shared retry B',
      )
      retrySettingsHarness.unmount()
      stopRetry()
    }

    // Invalidated local intent via direct bridge startSignIn: cancels authoritative orphan
    // without publishing it to accountBus.
    {
      const cancelledIds = []
      const published = []
      let resolveStart
      const { mod: modInv, sandbox: sbInv } = loadMod(async (ep, body) => {
        if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
        if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStart = resolve })
        if (ep === 'engine-account-cancel') {
          cancelledIds.push(body?.attemptId)
          return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
        }
        return {}
      })
      const invBridge = modInv.createDesktopAccountBridge({
        call: (ep, body) => sbInv.__testCall(ep, body),
        after: p => p,
      })
      await invBridge.refresh()
      const stopPub = modInv.subscribeDesktopAccountState(r => published.push(r))
      let valid = true
      const p1 = invBridge.signInEntry().inject().startSignIn({ isIntentValid: () => valid })
      await new Promise(resolve => setTimeout(resolve, 10))
      valid = false
      resolveStart({
        available: true,
        view: { status: 'signed-out', links: {}, attempt: { id: 'att-fb-orphan', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=fbOrphan' } },
      })
      const r1 = await p1
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(r1.stale, true)
      assert.deepEqual(cancelledIds, ['att-fb-orphan'], 'bridge startSignIn cancels authoritative abandoned attempt')
      assert.deepEqual(published, [], 'bridge startSignIn does not publish abandoned orphan to accountBus')
      stopPub()
    }
  }

  // 20. (a) When a concurrent state refresh already published an initializing attempt to
  //     accountBus before the modal unmounts/leaves during startSignIn, the background
  //     engine-account-cancel reply converges bridge/bus/Settings to cancelled instead of
  //     leaving them stuck in initializing.
  //     (b) Clicking Enter a DeepSeek API key on a pre-existing active attempt cancels it
  //     just like dismiss.
  {
    const cancelledIds = []
    let resolveStart
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { resolveStart = resolve })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        hostView = { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } }
        return { available: true, view: hostView }
      }
      return {}
    })
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Concurrent state refresh publishes att-bg-sync in initializing to accountBus while startSignIn is pending.
    hostView = { status: 'signed-out', links: {}, attempt: { id: 'att-bg-sync', phase: 'initializing' } }
    await bridge.refresh()
    assert.equal(bridge.account.getSnapshot().view?.attempt?.phase, 'initializing')
    // Modal unmounts before startSignIn settles; background cancel must converge bus to cancelled.
    modalHarness.unmount()
    resolveStart({ available: true, view: hostView })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(cancelledIds, ['att-bg-sync'])
    assert.equal(bridge.account.getSnapshot().view?.attempt?.phase, 'cancelled', 'background orphan cancel converges exposed bus state to cancelled')
    stopSub()
  }
  {
    const cancelledIds = []
    let apiKeyClicks = 0
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') {
        return {
          available: true,
          view: { status: 'signed-out', links: {}, attempt: { id: 'att-preexisting-apikey', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=pre' } },
        }
      }
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
      useApiKey: () => { apiKeyClicks += 1 },
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 20))
    const tree = modalHarness.render(modalProps)
    findAll(tree, n => n.type === 'button' && /Enter a DeepSeek API key/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(apiKeyClicks, 1)
    assert.deepEqual(cancelledIds, ['att-preexisting-apikey'], 'switching to API key cancels pre-existing active attempt just like dismiss')
    modalHarness.unmount()
  }

  // 21. A newer sign-in start that fails before creating/replacing a host attempt must not
  //     permanently discard an earlier valid start (both when the newer start fails first and
  //     when the earlier start arrives while the newer start is still in flight, including after
  //     Settings unmounts, non-producing replies, and Modal onPromote + abandon ownership).
  for (const order of ['newer-fails-first', 'older-arrives-first', 'older-unmounted-arrives-first']) {
    const opened = []
    const pendingStarts = []
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve, reject) => { pendingStarts.push({ resolve, reject }) })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const settingsTree = settingsHarness.render({ readOnly: false })
    const modalTree = modalHarness.render(modalProps)
    findAll(settingsTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2, `${order}: both starts in flight`)

    const validReply = {
      available: true,
      view: {
        status: 'signed-out',
        links: {},
        attempt: { id: `att-survive-${order}`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${order}` },
      },
    }
    if (order === 'newer-fails-first') {
      pendingStarts[1].reject(new Error('transport failed before host attempt'))
      await new Promise(resolve => setTimeout(resolve, 15))
      pendingStarts[0].resolve(validReply)
    } else {
      pendingStarts[0].resolve(validReply)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(opened, [], `${order}: earlier reply waits while newer start is still in flight`)
      if (order === 'older-unmounted-arrives-first') settingsHarness.unmount()
      pendingStarts[1].reject(new Error('transport failed before host attempt'))
    }
    await new Promise(resolve => setTimeout(resolve, 25))
    const expectedUrl = `https://platform.deepseek.com/dsh/authorize?s=${order}&theme=light`
    assert.deepEqual(opened, [expectedUrl], `${order}: valid earlier start publishes and opens browser once`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, `att-survive-${order}`, `${order}: bridge receives surviving attempt`)
    if (order !== 'older-unmounted-arrives-first') {
      const sAfter = settingsHarness.render({ readOnly: false })
      assert.equal(findAll(sAfter, n => n.type === 'a' && n.props?.href === expectedUrl).length, 1, `${order}: Settings renders manual link`)
      settingsHarness.unmount()
    }
    modalHarness.unmount()
    stopSub()
  }

  // Modal start held while Settings start returns a non-producing reply ({ attempt: null }):
  // Modal start promotes, opens once, does not get overwritten by empty reply, and Modal close
  // still owns and cancels its surviving attempt.
  {
    const opened = []
    const cancelledIds = []
    const pendingStarts = []
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const modalHarness = createHarness(Modal, modalProps)
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    modalHarness.render(modalProps)
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    pendingStarts[0]({
      available: true,
      view: {
        status: 'signed-out',
        links: {},
        attempt: { id: 'att-modal-promote', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=promote' },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    pendingStarts[1]({ available: true, view: { status: 'signed-out', links: {}, attempt: null } })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=promote&theme=light'], 'promoted modal start opens once')
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-modal-promote', 'non-producing reply does not clobber promoted attempt')
    const modalAfter = modalHarness.render(modalProps)
    findAll(modalAfter, n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, ['att-modal-promote'], 'modal retains cancel ownership after failed newer start')
    modalHarness.unmount()
    settingsHarness.unmount()
    stopSub()
  }

  // Host-side request-order inversion: tok1 (Settings, seq=1) reaches the Host after tok2
  // (Modal, seq=2), so Host returns { superseded: true } to tok2 and live att-1 to tok1.
  // Both Order A (tok1 held -> tok2 superseded) and Order B (tok2 superseded + refresh -> tok1)
  // — plus the reverse surface direction (Modal seq=1, Settings seq=2) — must preserve and
  // auto-open att-1 exactly once.
  for (const [firstSurface, order, refreshPhase] of [
    ['settings', 'older-held-first', 'waiting-browser'],
    ['settings', 'superseded-first', 'initializing'],
    ['settings', 'superseded-first', 'waiting-browser'],
    ['modal', 'older-held-first', 'waiting-browser'],
    ['modal', 'superseded-first', 'waiting-browser'],
  ]) {
    const opened = []
    const pendingStarts = []
    let stateCalls = 0
    const attWinner = {
      id: `att-inv-win-${firstSurface}-${order}-${refreshPhase}`,
      phase: 'waiting-browser',
      authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=inv-${firstSurface}-${order}-${refreshPhase}`,
    }
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        stateCalls += 1
        if (stateCalls <= 2) return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
        return {
          available: true,
          view: {
            status: 'signed-out',
            links: {},
            attempt: refreshPhase === 'initializing' ? { id: attWinner.id, phase: 'initializing' } : attWinner,
          },
        }
      }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const clickSettings = () => findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    const clickModal = () => findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    if (firstSurface === 'settings') {
      clickSettings()
      clickModal()
    } else {
      clickModal()
      clickSettings()
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2)

    const winnerReply = { available: true, superseded: false, view: { status: 'signed-out', links: {}, attempt: attWinner } }
    const supersededReply = {
      available: true,
      superseded: true,
      view: { status: 'signed-out', links: {}, attempt: { id: `att-inv-sup-${firstSurface}-${order}`, phase: 'cancelled' } },
    }
    if (order === 'older-held-first') {
      pendingStarts[0](winnerReply)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(opened, [], `${firstSurface}/${order}: held winner waits while newer start is in flight`)
      pendingStarts[1](supersededReply)
    } else {
      pendingStarts[1](supersededReply)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.ok(stateCalls >= 3, `${firstSurface}/${order}/${refreshPhase}: follow-up refresh ran after superseded reply`)
      pendingStarts[0](winnerReply)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
    const expectedUrl = `${attWinner.authorizeUrl}&theme=light`
    assert.deepEqual(opened, [expectedUrl], `${firstSurface}/${order}/${refreshPhase}: superseded newer start must not drop winning older attempt`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, attWinner.id, `${firstSurface}/${order}/${refreshPhase}: bridge shows winning attempt`)
    const sAfter = settingsHarness.render({ readOnly: false })
    assert.equal(findAll(sAfter, n => n.type === 'a' && n.props?.href === expectedUrl).length, 1, `${firstSurface}/${order}/${refreshPhase}: Settings exposes manual link for winning attempt`)
    settingsHarness.unmount()
    modalHarness.unmount()
    stopSub()
  }

  // 22. Stale in-flight engine-account-state reads arriving during concurrent sign-in (same-
  //     surface modal mount read, cross-surface Settings read, and post-start read still showing
  //     older attempt att-C) must never misclassify the newer start att-B as replaced or suppress
  //     its browser auto-open.
  for (const mode of ['modal-mount-read', 'settings-stale-read', 'post-start-stale-read']) {
    const opened = []
    const pendingStateReads = []
    let resolveModalStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        return new Promise((resolve) => { pendingStateReads.push(resolve) })
      }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveModalStart = resolve })
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    let settingsHarness
    if (mode === 'settings-stale-read') {
      mod.publishDesktopAccountState({ available: true, view: { status: 'signed-out', links: {}, attempt: null } }, { source: 'seed' })
      settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
      settingsHarness.render({ readOnly: false })
    }
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 10))
    const modalTree = modalHarness.render(modalProps)
    findAll(modalTree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))
    if (mode === 'post-start-stale-read') {
      pendingStateReads.length = 0
      void bridge.refresh()
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.ok(pendingStateReads.length > 0 && resolveModalStart, `${mode}: stale read and modal start pending`)
    const staleC = { available: true, view: { status: 'signed-out', links: {}, attempt: { id: 'att-stale-C', phase: 'initializing' } } }
    for (const resolveRead of pendingStateReads) resolveRead(staleC)
    await new Promise(resolve => setTimeout(resolve, 15))
    resolveModalStart({
      available: true,
      view: {
        status: 'signed-out',
        links: {},
        attempt: { id: `att-fresh-B-${mode}`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${mode}` },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(opened, [`https://platform.deepseek.com/dsh/authorize?s=${mode}&theme=light`], `${mode}: newer attempt B is not suppressed and auto-opens once`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, `att-fresh-B-${mode}`, `${mode}: bridge retains newer attempt B`)
    modalHarness.unmount()
    settingsHarness?.unmount()
    stopSub()
  }

  // 23. AccountSettingsPage only renders "Starting sign in…" while a sign-in start is in flight,
  //     not while the follow-up state refresh runs after Cancel or Confirm sign out.
  for (const flow of ['cancel', 'signout']) {
    let stateCalls = 0
    let resolveFollowUpState
    let resolveStart
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') {
        stateCalls += 1
        if (stateCalls === 1) {
          return {
            available: true,
            view: flow === 'cancel'
              ? { status: 'signed-out', links: {}, attempt: { id: 'att-btn-label', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=lbl' } }
              : { status: 'credential-stored', links: {}, attempt: null },
          }
        }
        return new Promise((resolve) => { resolveFollowUpState = resolve })
      }
      if (ep === 'engine-account-cancel') {
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: 'att-btn-label', phase: 'cancelled' } } }
      }
      if (ep === 'engine-account-running-tasks') return { running: false, unknown: false }
      if (ep === 'engine-account-signout') {
        return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      }
      if (ep === 'engine-account-signin') {
        return new Promise((resolve) => { resolveStart = resolve })
      }
      return {}
    })
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const harness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    harness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    let tree = harness.render({ readOnly: false })
    if (flow === 'cancel') {
      findAll(tree, n => n.type === 'button' && /^Cancel$/i.test(textOf(n)))[0].props.onClick()
    } else {
      findAll(tree, n => n.type === 'button' && /Sign out/i.test(textOf(n)))[0].props.onClick()
      await new Promise(resolve => setTimeout(resolve, 15))
      tree = harness.render({ readOnly: false })
      findAll(tree, n => n.type === 'button' && /Confirm sign out/i.test(textOf(n)))[0].props.onClick()
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(resolveFollowUpState, `${flow}: follow-up engine-account-state refresh is held`)
    tree = harness.render({ readOnly: false })
    const btnDuringRefresh = findAll(tree, n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0]
    assert.ok(btnDuringRefresh, `${flow}: signed-out Sign in button is rendered during refresh`)
    assert.equal(btnDuringRefresh.props.disabled, true, `${flow}: Sign in button stays disabled while busy`)
    assert.equal(textOf(btnDuringRefresh), 'Sign in', `${flow}: button does not say Starting sign in… during cancel/signout refresh`)
    assert.doesNotMatch(textOf(tree), /Starting sign in/i, `${flow}: no Starting sign in… text while refreshing after ${flow}`)

    resolveFollowUpState({ available: true, view: { status: 'signed-out', links: {}, attempt: null } })
    await new Promise(resolve => setTimeout(resolve, 15))
    tree = harness.render({ readOnly: false })
    const idleBtn = findAll(tree, n => n.type === 'button' && /^Sign in$/i.test(textOf(n)))[0]
    assert.equal(idleBtn.props.disabled, false, `${flow}: Sign in button re-enables after refresh`)
    idleBtn.props.onClick()
    tree = harness.render({ readOnly: false })
    assert.match(textOf(tree), /Starting sign in…/, `${flow}: Starting sign in… shows while startSignIn is actually in flight`)
    resolveStart({ available: true, view: { status: 'signed-out', links: {}, attempt: { id: 'att-after-lbl', phase: 'cancelled' } } })
    await new Promise(resolve => setTimeout(resolve, 15))
    harness.unmount()
  }

  // 24. Closing a newer sign-in modal while an earlier Settings sign-in is in flight or held
  //     must never advance winSeq, discard/suppress Settings' attempt, or cancel an in-flight
  //     shared attempt; a single closed modal still cancels its orphan.
  for (const mode of ['settings-inflight', 'settings-inflight-same-id', 'settings-held-first']) {
    const opened = []
    const cancelledIds = []
    const pendingStarts = []
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2, `${mode}: both starts pending`)

    const winId = mode === 'settings-inflight-same-id' ? `att-shared-${mode}` : `att-settings-${mode}`
    const modalId = mode === 'settings-inflight-same-id' ? winId : `att-modal-${mode}`
    const winReply = {
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: winId, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${mode}` } },
    }
    const modalReply = {
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: modalId, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=modal-${mode}` } },
    }
    const closeModal = () => {
      const closeBtn = findAll(modalHarness.render(modalProps), n => n.type === 'button' && n.props?.['aria-label'] === 'Close')[0]
      closeBtn.props.onClick()
      modalHarness.unmount()
    }
    if (mode === 'settings-held-first') {
      pendingStarts[0](winReply)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(opened, [], `${mode}: Settings reply waits while modal start is pending`)
      closeModal()
      pendingStarts[1](modalReply)
    } else {
      closeModal()
      pendingStarts[1](modalReply)
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.deepEqual(cancelledIds, [], `${mode}: closed modal must not cancel while Settings start is still in flight`)
      assert.deepEqual(opened, [], `${mode}: closed modal must not open browser`)
      pendingStarts[0](winReply)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
    const expectedUrl = `https://platform.deepseek.com/dsh/authorize?s=${mode}&theme=light`
    assert.deepEqual(cancelledIds, [], `${mode}: closing newer modal must not cancel winning Settings attempt`)
    assert.deepEqual(opened, [expectedUrl], `${mode}: Settings attempt survives and opens browser once`)
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, winId, `${mode}: bridge shows winning Settings attempt`)
    const sAfter = settingsHarness.render({ readOnly: false })
    assert.equal(findAll(sAfter, n => n.type === 'a' && n.props?.href === expectedUrl).length, 1, `${mode}: Settings renders manual link`)
    settingsHarness.unmount()
    stopSub()
  }

  // Already-settled Settings attempt (winId set) + concurrent modal closed returning the same
  // attempt ID must NOT cancel or suppress Settings' active attempt.
  {
    const cancelledIds = []
    let resolveModalStart
    let hostView = { status: 'signed-out', links: {}, attempt: null }
    const settledView = {
      status: 'signed-out',
      links: {},
      attempt: { id: 'att-settled-owned-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=owned' },
    }
    const { mod, sandbox } = loadMod(async (ep, body) => {
      if (ep === 'engine-account-state') return { available: true, view: hostView }
      if (ep === 'engine-account-signin') {
        if (!resolveModalStart) {
          resolveModalStart = () => {}
          hostView = settledView
          return { available: true, view: settledView }
        }
        return new Promise((resolve) => { resolveModalStart = resolve })
      }
      if (ep === 'engine-account-cancel') {
        cancelledIds.push(body?.attemptId)
        return { available: true, view: { status: 'signed-out', links: {}, attempt: { id: body?.attemptId, phase: 'cancelled' } } }
      }
      return {}
    })
    sandbox.window.open = () => {}
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    settingsHarness.render({ readOnly: false })
    await new Promise(resolve => setTimeout(resolve, 15))
    findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-settled-owned-1')
    const modalHarness = createHarness(Modal, modalProps)
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 10))
    const signInBtns = findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))
    assert.equal(signInBtns.length, 0, 'sanity: modal shows active signingIn controls')
    // Drive a concurrent/stale modal start directly while Settings owns att-settled-owned-1.
    let valid = true
    const modalStartPromise = injected.startSignIn({ isIntentValid: () => valid })
    valid = false
    resolveModalStart({ available: true, view: settledView })
    await modalStartPromise
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(cancelledIds, [], 'closed stale modal must not cancel Settings-owned winId attempt')
    assert.equal(bridge.account.getSnapshot().view?.attempt?.id, 'att-settled-owned-1')
    modalHarness.unmount()
    settingsHarness.unmount()
    stopSub()
  }

  // 25. When a newer sign-in throws before creating an attempt and an earlier valid start is
  //     promoted (Order B) or arrives later (Order A), no stale error banner lingers on either
  //     Settings or Modal; if both fail, the error stays visible.
  for (const scenario of [
    'settings-throws-after-modal-held',
    'settings-throws-before-modal-resolves',
    'both-fail',
    'modal-throws-after-settings-held',
    'modal-throws-before-settings-resolves',
  ]) {
    const opened = []
    const pendingStarts = []
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve, reject) => { pendingStarts.push({ resolve, reject }) })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    const clickSettings = () => findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    const clickModal = () => findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    const modalStartsFirst = scenario.startsWith('settings-throws') || scenario === 'both-fail'
    if (modalStartsFirst) {
      clickModal()
      clickSettings()
    } else {
      clickSettings()
      clickModal()
    }
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(pendingStarts.length, 2, `${scenario}: both starts pending`)

    const winnerReply = {
      available: true,
      view: {
        status: 'signed-out',
        links: {},
        attempt: { id: `att-recover-${scenario}`, phase: 'waiting-browser', authorizeUrl: `https://platform.deepseek.com/dsh/authorize?s=${scenario}` },
      },
    }
    const expectedUrl = `https://platform.deepseek.com/dsh/authorize?s=${scenario}&theme=light`
    if (scenario === 'settings-throws-after-modal-held' || scenario === 'modal-throws-after-settings-held') {
      pendingStarts[0].resolve(winnerReply)
      await new Promise(resolve => setTimeout(resolve, 15))
      pendingStarts[1].reject(new Error('transport dropped'))
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(opened, [expectedUrl], `${scenario}: held start promotes and opens once`)
      const targetTree = scenario === 'settings-throws-after-modal-held'
        ? settingsHarness.render({ readOnly: false })
        : modalHarness.render(modalProps)
      assert.doesNotMatch(textOf(targetTree), /transport dropped/i, `${scenario}: no error banner shown when earlier start promoted`)
      assert.match(textOf(targetTree), /Continue in your browser/i, `${scenario}: surface shows waiting-browser status`)
    } else if (scenario === 'settings-throws-before-modal-resolves' || scenario === 'modal-throws-before-settings-resolves') {
      pendingStarts[1].reject(new Error('transport dropped'))
      await new Promise(resolve => setTimeout(resolve, 15))
      const errTree = scenario === 'settings-throws-before-modal-resolves'
        ? settingsHarness.render({ readOnly: false })
        : modalHarness.render(modalProps)
      assert.match(textOf(errTree), /transport dropped/i, `${scenario}: error shows while earlier start is still in flight`)
      pendingStarts[0].resolve(winnerReply)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(opened, [expectedUrl], `${scenario}: earlier start wins and opens once`)
      const recoveredTree = scenario === 'settings-throws-before-modal-resolves'
        ? settingsHarness.render({ readOnly: false })
        : (modalHarness.render(modalProps), modalHarness.render(modalProps))
      assert.doesNotMatch(textOf(recoveredTree), /transport dropped/i, `${scenario}: stale error clears once winning attempt arrives`)
      assert.match(textOf(recoveredTree), /Continue in your browser/i, `${scenario}: surface shows waiting-browser status`)
    } else {
      pendingStarts[1].reject(new Error('transport dropped'))
      await new Promise(resolve => setTimeout(resolve, 15))
      pendingStarts[0].reject(new Error('modal failed'))
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(opened, [], `${scenario}: no browser opened when both fail`)
      assert.match(textOf(settingsHarness.render({ readOnly: false })), /transport dropped/i, `${scenario}: error remains visible when both fail`)
    }
    settingsHarness.unmount()
    modalHarness.unmount()
    stopSub()
  }

  // Held Settings start (seq=1) + Modal start (seq=2) returning non-producing { available: false }:
  // promotes Settings start cleanly without rendering an unavailable-account error on the modal.
  {
    const opened = []
    const pendingStarts = []
    const { mod, sandbox } = loadMod(async (ep) => {
      if (ep === 'engine-account-state') return { available: true, view: { status: 'signed-out', links: {}, attempt: null } }
      if (ep === 'engine-account-signin') return new Promise((resolve) => { pendingStarts.push(resolve) })
      return {}
    })
    sandbox.window.open = (url) => { opened.push(url) }
    sandbox.window.location = { origin: 'http://127.0.0.1:4173' }
    const bridge = mod.createDesktopAccountBridge({ call: (ep, body) => sandbox.__testCall(ep, body), after: p => p })
    const stopSub = bridge.subscribeExternal()
    const entry = bridge.signInEntry()
    const injected = entry.inject()
    const Modal = entry.component
    const modalProps = {
      useAccount: sel => sel(injected.hooks.account.getSnapshot()),
      refresh: injected.refresh,
      startSignIn: injected.startSignIn,
      cancelSignIn: injected.cancelSignIn,
      complete: () => {},
    }
    const settingsHarness = createHarness(mod.AccountSettingsPage, { readOnly: false })
    const modalHarness = createHarness(Modal, modalProps)
    settingsHarness.render({ readOnly: false })
    modalHarness.render(modalProps)
    await new Promise(resolve => setTimeout(resolve, 15))
    findAll(settingsHarness.render({ readOnly: false }), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    findAll(modalHarness.render(modalProps), n => n.type === 'button' && /Sign in/i.test(textOf(n)))[0].props.onClick()
    await new Promise(resolve => setTimeout(resolve, 15))
    pendingStarts[0]({
      available: true,
      view: { status: 'signed-out', links: {}, attempt: { id: 'att-settings-vs-unavail', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?s=vs-unavail' } },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    pendingStarts[1]({ available: false, view: null })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.deepEqual(opened, ['https://platform.deepseek.com/dsh/authorize?s=vs-unavail&theme=light'])
    const modalTree = modalHarness.render(modalProps)
    assert.doesNotMatch(textOf(modalTree), /not available/i, 'stale { available: false } reply after promotion must not show unavailable error')
    assert.match(textOf(modalTree), /Continue in your browser/i)
    settingsHarness.unmount()
    modalHarness.unmount()
    stopSub()
  }
})

test('OpenDocumentAction, DefaultPermissionPresetItem, WebSearch empty schema fields, and CredentialRefRow reveal toggle', async () => {
  const calls = []
  let permState = { defaultPreset: 'workspace-write' }
  let permRev = 1
  const { mod, sandbox } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-settings-open-file') return { ok: true }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        documentPath: '/tmp/profile.yaml',
        namespaces: [
          {
            ns: 'permission',
            autoGenerate: true,
            revision: permRev,
            value: { ...permState },
            base: { defaultPreset: 'workspace-write' },
            user: permState.defaultPreset !== 'workspace-write' ? { defaultPreset: permState.defaultPreset } : {},
            secrets: [],
            schema: { type: 'object', dict: { defaultPreset: { type: 'string' } } },
          },
          {
            ns: 'web',
            autoGenerate: true,
            revision: 1,
            value: { searchProvider: 'deepseek-official', fetchProvider: 'auto' },
            base: { searchProvider: 'auto', fetchProvider: 'auto' },
            user: { searchProvider: 'deepseek-official' },
            secrets: [],
            schema: { type: 'object', dict: {} },
          },
          {
            ns: 'web-search-deepseek',
            autoGenerate: true,
            revision: 1,
            value: { apiKeyEnv: 'CUSTOM_WEB_KEY', model: '', apiVersion: '', maxTokens: '', maxUses: 5 },
            base: { apiKeyEnv: 'DEEPSEEK_API_KEY', model: '', apiVersion: '', maxTokens: '', maxUses: 5 },
            user: { apiKeyEnv: 'CUSTOM_WEB_KEY' },
            secrets: [],
            schema: {
              type: 'object',
              dict: {
                apiKeyEnv: { type: 'string' },
                model: { type: 'string' },
                apiVersion: { type: 'string' },
                maxTokens: { type: 'number' },
                maxUses: { type: 'number' },
              },
            },
          },
        ],
      }
    }
    if (endpoint === 'engine-settings-mutate' && payload.ns === 'permission') {
      permRev += 1
      for (const op of payload.ops ?? []) {
        if (op.op === 'set' && op.path[0] === 'defaultPreset') permState.defaultPreset = op.value
        if (op.op === 'unset' && op.path[0] === 'defaultPreset') permState.defaultPreset = 'workspace-write'
      }
      return {
        ns: 'permission',
        autoGenerate: true,
        revision: permRev,
        value: { ...permState },
        base: { defaultPreset: 'workspace-write' },
        user: permState.defaultPreset !== 'workspace-write' ? { defaultPreset: permState.defaultPreset } : {},
        secrets: [],
        schema: { type: 'object', dict: { defaultPreset: { type: 'string' } } },
      }
    }
    if (endpoint === 'engine-web-providers') {
      return { available: true, search: [{ id: 'auto' }, { id: 'deepseek-official' }], fetch: [{ id: 'auto' }] }
    }
    if (endpoint === 'engine-credentials-describe') {
      return { available: true, views: { CUSTOM_WEB_KEY: { configured: false, writable: true, source: '' } } }
    }
    return {}
  })

  // 1) OpenDocumentAction renders on loopback when writable and invokes engine-settings-open-file; hides on readOnly or non-loopback.
  sandbox.location = { hostname: '127.0.0.1' }
  const openDocHarness = createHarness(mod.OpenDocumentAction, { readOnly: false })
  openDocHarness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  let openDocTree = openDocHarness.render({ readOnly: false })
  const openBtn = findAll(openDocTree, n => n.type === 'button' && textOf(n) === 'Open settings file')[0]
  assert.ok(openBtn, 'Open settings file button renders on loopback')
  await openBtn.props.onClick()
  assert.equal(calls.some(([ep]) => ep === 'engine-settings-open-file'), true)

  openDocTree = openDocHarness.render({ readOnly: true })
  assert.equal(findAll(openDocTree, n => n.type === 'button').length, 0, 'Open settings file hides in readOnly mode')

  sandbox.location = { hostname: 'remote.example.com' }
  const remoteDocHarness = createHarness(mod.OpenDocumentAction, { readOnly: false })
  openDocTree = remoteDocHarness.render({ readOnly: false })
  assert.equal(findAll(openDocTree, n => n.type === 'button').length, 0, 'Open settings file hides on non-loopback host')

  // 2) DefaultPermissionPresetItem gates danger-full-access behind Confirm, omits Reset, and switches back directly.
  const permHarness = createHarness(mod.DefaultPermissionPresetItem, { readOnly: false })
  permHarness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  let permTree = permHarness.render({ readOnly: false })
  const pickPerm = (label) => {
    const trigger = findAll(permTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Default permissions')[0]
    assert.ok(trigger, 'Default permissions select trigger renders')
    if (trigger.props.ref) {
      trigger.props.ref.current = { getBoundingClientRect: () => ({ left: 400, right: 620, top: 180, bottom: 212, width: 220, height: 32 }), focus() {} }
    }
    trigger.props.onClick({ detail: 1 })
    permTree = permHarness.render({ readOnly: false })
    permTree = permHarness.render({ readOnly: false })
    const opt = findAll(permTree, n => n.props?.role === 'option' && textOf(n) === label)[0]
    assert.ok(opt, `permission option ${label} exists`)
    if (label === 'Full access') assert.equal(opt.props['data-danger'], '', 'Full access option is marked danger')
    opt.props.onClick()
    permTree = permHarness.render({ readOnly: false })
  }

  pickPerm('Full access')
  assert.equal(calls.some(([ep, b]) => ep === 'engine-settings-mutate' && b?.ns === 'permission'), false, 'Full access does not save without confirmation')
  const confirmBtn = findAll(permTree, n => n.type === 'button' && textOf(n) === 'Confirm')[0]
  assert.ok(confirmBtn, 'Full access shows Confirm button')
  await confirmBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  permTree = permHarness.render({ readOnly: false })
  assert.equal(permState.defaultPreset, 'danger-full-access')
  const dangerTrigger = findAll(permTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Default permissions')[0]
  assert.equal(dangerTrigger?.props?.['data-danger'], '', 'Default permissions trigger is marked danger when Full access is selected')

  assert.equal(findAll(permTree, n => n.type === 'button' && textOf(n) === 'Reset').length, 0, 'Default permissions omits Reset button')
  pickPerm('Workspace')
  await new Promise(resolve => setTimeout(resolve, 20))
  permTree = permHarness.render({ readOnly: false })
  assert.equal(permState.defaultPreset, 'workspace-write')
  const safeTrigger = findAll(permTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Default permissions')[0]
  assert.equal(safeTrigger?.props?.['data-danger'], undefined, 'Default permissions trigger clears danger when Workspace is selected')

  // 3) WebSearchDetailForm renders empty schema-declared model & apiVersion fields, and CredentialRefRow toggles secret visibility.
  const webHarness = createHarness(mod.WebSearchSettingsPage, { readOnly: false })
  webHarness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  let webTree = webHarness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  webTree = webHarness.render({ readOnly: false })

  assert.equal(findAll(webTree, n => n.type === 'input' && n.props?.['aria-label'] === 'Model').length, 1, 'empty model field renders when declared by schema')
  assert.equal(findAll(webTree, n => n.type === 'input' && n.props?.['aria-label'] === 'API version').length, 1, 'empty apiVersion field renders when declared by schema')

  const credRow = findAll(webTree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0]
  assert.ok(credRow, 'CUSTOM_WEB_KEY credential row rendered')
  const secretInputBefore = findAll(credRow, n => n.type === 'input')[0]
  assert.equal(secretInputBefore.props.type, 'password')
  const revealBtn = findAll(credRow, n => n.type === 'button' && n.props?.['data-credential-toggle'] !== undefined)[0]
  assert.ok(revealBtn, 'Show/Hide secret toggle renders in CredentialRefRow')
  revealBtn.props.onClick()
  webTree = webHarness.render({ readOnly: false })
  const credRowAfter = findAll(webTree, n => n.props?.['data-credential-ref'] === 'CUSTOM_WEB_KEY')[0]
  assert.equal(findAll(credRowAfter, n => n.type === 'input')[0].props.type, 'text', 'Show/Hide toggle reveals secret input')
})

test('PluginsSettingsPage onlyWindowPlugins mode skips RPCs, hides when empty, renders approval/killed states immediately, and EngineDiagnosticsSection expands items independently', async () => {
  const calls = []
  const { mod } = loadMod(async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'engine-plugins-list') {
      // Never resolves during the immediate-render check below.
      return await new Promise(() => {})
    }
    if (endpoint === 'engine-settings-list') {
      return {
        writable: true,
        namespaces: [
          { ns: 'shell', value: { timeoutMs: 1000 }, schema: { type: 'object', dict: { timeoutMs: { type: 'number', value: 1000 } } } },
          { ns: 'agent-loop', value: { maxSteps: 20 }, schema: { type: 'object', dict: { maxSteps: { type: 'number', value: 20 } } } },
        ],
      }
    }
    return {}
  })
  const runtime = mod.createPluginRuntime({ slots: mod.createSlotRegistry() })

  // 1) onlyWindowPlugins returns null when runtime has no external/errored window plugins and makes zero RPC calls.
  const emptyHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false, runtime, onlyWindowPlugins: true })
  const emptyTree = emptyHarness.render()
  assert.equal(emptyTree, null, 'onlyWindowPlugins returns null when no window plugins exist')
  assert.equal(calls.length, 0, 'onlyWindowPlugins must not call engine-plugins-list or engine-settings-list')

  // 2) With consentRequired + killed drop-in plugins, onlyWindowPlugins renders Approve/Stopped/Reload immediately with zero RPC calls.
  runtime.use({
    id: 'local:demo-badge',
    name: 'Demo Badge',
    source: 'local',
    kind: 'esm',
    external: true,
    gateStatus: 'consent-required',
    consentRequired: true,
    initialError: 'Approval required before this local UI plugin can run.',
  })
  runtime.use({
    id: 'local:killed-badge',
    name: 'Killed Badge',
    source: 'local',
    kind: 'esm',
    external: true,
    gateStatus: 'killed',
    killed: true,
    initialError: 'Blocked by plugin kill list: Revoked in 1.x',
  })

  const inlineHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false, runtime, onlyWindowPlugins: true })
  const inlineTree = inlineHarness.render()
  assert.equal(calls.length, 0, 'onlyWindowPlugins renders populated Window plugins without calling engine RPCs')
  const demoRow = findAll(inlineTree, n => n.props?.['data-ui-plugin'] === 'local:demo-badge')[0]
  const killedRow = findAll(inlineTree, n => n.props?.['data-ui-plugin'] === 'local:killed-badge')[0]
  assert.ok(demoRow, 'consentRequired plugin renders inline')
  assert.match(textOf(demoRow), /Approval needed/)
  assert.equal(findAll(demoRow, n => n.type === 'button' && textOf(n) === 'Approve').length, 1, 'Approve button shown for consentRequired plugin')
  assert.ok(killedRow, 'killed plugin renders inline')
  assert.match(textOf(killedRow), /Stopped/)
  assert.equal(findAll(killedRow, n => n.type === 'button' && textOf(n) === 'Approve').length, 0, 'killed plugin must never show Approve button')
  assert.equal(findAll(inlineTree, n => n.type === 'button' && /Reload/.test(textOf(n))).length, 1, 'Reload button shown inline')

  // 3) Full PluginsSettingsPage renders Window plugins immediately even while engine-plugins-list is still pending.
  const fullHarness = createHarness(mod.PluginsSettingsPage, { readOnly: false, runtime })
  const fullTree = fullHarness.render()
  assert.equal(findAll(fullTree, n => n.props?.['data-ui-plugin'] === 'local:demo-badge').length, 1, 'Window plugins render immediately before engine-plugins-list resolves')

  // 4) EngineDiagnosticsSection keeps summary hint rendered across toggle and expands items independently.
  const diagHarness = createHarness(mod.EngineDiagnosticsSection, { readOnly: false })
  let diagTree = diagHarness.render({ readOnly: false })
  const toggleBtn = findAll(diagTree, n => n.type === 'button' && n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0]
  assert.equal(findAll(toggleBtn, n => n.props?.className === 'bt-set-hint').length, 1, 'collapsed toggle renders summary hint')
  toggleBtn.props.onClick()
  diagHarness.render({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 25))
  diagTree = diagHarness.render({ readOnly: false })
  const openToggleBtn = findAll(diagTree, n => n.type === 'button' && n.props?.['data-engine-diagnostics-toggle'] !== undefined)[0]
  assert.equal(findAll(openToggleBtn, n => n.props?.className === 'bt-set-hint').length, 1, 'expanded toggle keeps summary hint for stable header height')

  const shellBtn = findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'shell')[0]
  const loopBtn = findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'agent-loop')[0]
  assert.ok(shellBtn && loopBtn)
  shellBtn.props.onClick()
  diagTree = diagHarness.render({ readOnly: false })
  findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'agent-loop')[0].props.onClick()
  diagTree = diagHarness.render({ readOnly: false })
  assert.equal(findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'shell')[0].props['aria-expanded'], true)
  assert.equal(findAll(diagTree, n => n.type === 'button' && n.props?.['data-builtin-config'] === 'agent-loop')[0].props['aria-expanded'], true)
})

test('Engine PluginsSettingsPage keeps switch enabled to turn off an already-enabled unsupported-platform bundle (e.g. synced CUA) while blocking enabling a disabled one', async () => {
  const toggled = []
  let cuaEnabled = true
  const { mod } = loadMod(async (endpoint, payload) => {
    if (endpoint === 'engine-settings-list') return { available: true, writable: true, namespaces: [] }
    if (endpoint === 'engine-plugins-toggle-bundle') {
      toggled.push(payload)
      if (payload.name === '@deepseek-ai/dsh-cua-bundle') cuaEnabled = payload.enabled
      return { changed: true, application: 'applied' }
    }
    if (endpoint === 'engine-plugins-list') {
      return {
        available: true,
        bundles: [
          {
            name: '@deepseek-ai/dsh-cua-bundle',
            official: true,
            availability: 'installation',
            installed: false,
            optional: true,
            enabled: cuaEnabled,
            removable: false,
            error: { code: 'unsupported-platform' },
            meta: { title: { en: 'Computer use' } },
          },
          {
            name: '@vendor/darwin-off',
            official: false,
            availability: 'profile',
            installed: true,
            optional: false,
            enabled: false,
            removable: true,
            error: { code: 'unsupported-platform' },
            meta: { title: { en: 'Darwin Off' } },
          },
        ],
        plugins: [],
      }
    }
    return {}
  })

  const harness = createHarness(mod.PluginsSettingsPage, { readOnly: false })
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  let tree = harness.render()
  const moreBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'dsb-plug-more-btn')[0]
  if (moreBtn) {
    moreBtn.props.onClick()
    tree = harness.render()
  }

  const cuaRow = findAll(tree, n => n.props?.['data-plugin-bundle'] === '@deepseek-ai/dsh-cua-bundle')[0]
  const offRow = findAll(tree, n => n.props?.['data-plugin-bundle'] === '@vendor/darwin-off')[0]
  assert.ok(cuaRow, 'enabled unsupported CUA bundle renders in Engine plugins')
  assert.ok(offRow, 'disabled unsupported third-party bundle renders in Engine plugins')
  assert.match(textOf(cuaRow), /Not supported/)
  assert.match(textOf(cuaRow), /Not supported on this platform\./)
  assert.doesNotMatch(textOf(cuaRow), /Failed to load/)

  const cuaSwitch = findAll(cuaRow, n => n.type === 'button' && n.props?.role === 'switch')[0]
  const offSwitch = findAll(offRow, n => n.type === 'button' && n.props?.role === 'switch')[0]
  assert.ok(cuaSwitch && offSwitch)
  assert.equal(cuaSwitch.props.disabled, false, 'already-enabled unsupported bundle must remain switchable off')
  assert.equal(offSwitch.props.disabled, true, 'disabled unsupported bundle stays non-enableable')

  cuaSwitch.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(
    toggled.map(item => ({ name: item.name, enabled: item.enabled })),
    [{ name: '@deepseek-ai/dsh-cua-bundle', enabled: false }],
  )
})

test('PluginsSettingsPage shares engine settings handlers with cache sync, combined bot/stale reload, and busyKey locking', async () => {
  let rev = 1
  let timeoutMs = 30000
  let secretSet = false
  let rejectStale = false
  let holdMutate = null
  const calls = []
  const { mod } = loadMod(async (endpoint, payload) => {
    calls.push([endpoint, payload])
    if (endpoint === 'engine-plugins-list') return { available: true, bundles: [], plugins: [] }
    if (endpoint === 'engine-settings-list') {
      return {
        available: true,
        writable: true,
        documentPath: '/tmp/profile/cordis.patch.yml',
        namespaces: [{
          ns: 'custom-plugin',
          autoGenerate: true,
          revision: rev,
          value: { timeoutMs },
          base: { timeoutMs: 30000 },
          user: timeoutMs === 30000 ? {} : { timeoutMs },
          secrets: [{ path: ['apiKey'], set: secretSet }],
          schema: {
            type: 'object',
            dict: {
              timeoutMs: { type: 'number', meta: { default: 30000 } },
              apiKey: { type: 'string', meta: { role: 'secret' } },
            },
          },
        }],
      }
    }
    if (endpoint === 'engine-settings-mutate') {
      if (holdMutate) {
        await holdMutate
      }
      if (rejectStale) {
        const err = new Error('stale revision')
        err.code = 'bot/stale'
        rev += 1
        timeoutMs = 90000
        throw err
      }
      rev += 1
      for (const op of payload.ops) {
        if (op.path[0] === 'timeoutMs' && op.op === 'set') timeoutMs = op.value
        if (op.path[0] === 'apiKey' && op.op === 'set') secretSet = true
      }
      return {
        ns: 'custom-plugin',
        autoGenerate: true,
        revision: rev,
        value: { timeoutMs },
        base: { timeoutMs: 30000 },
        user: timeoutMs === 30000 ? {} : { timeoutMs },
        secrets: [{ path: ['apiKey'], set: secretSet }],
        schema: {
          type: 'object',
          dict: {
            timeoutMs: { type: 'number', meta: { default: 30000 } },
            apiKey: { type: 'string', meta: { role: 'secret' } },
          },
        },
      }
    }
    return {}
  })

  const props = { readOnly: false, subTarget: 'custom-plugin' }
  const harness = createHarness(mod.PluginsSettingsPage, props)
  harness.render()
  await new Promise(resolve => setTimeout(resolve, 25))
  let tree = harness.render(props)

  // 1. Staged settings save mutates namespace and synchronizes engineCaches.settings.
  const numberInput = () => findAll(tree, n => n.type === 'input' && n.props?.type === 'number')[0]
  numberInput().props.onChange({ target: { value: '45000' } })
  tree = harness.render(props)
  const formSaveBtn = () => findAll(tree, n => n.type === 'button' && textOf(n) === 'Save').at(-1)
  assert.equal(formSaveBtn().props.disabled, false)
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(props)
  assert.equal(mod.engineCaches.settings.namespaces[0].revision, 2, 'saveNamespaces updates engineCaches.settings revision')
  assert.equal(mod.engineCaches.settings.namespaces[0].value.timeoutMs, 45000, 'saveNamespaces updates engineCaches.settings value')

  // 2. Secret field mutation (mutateField) synchronizes engineCaches.settings and sets shared busyKey while in-flight.
  let releaseMutate
  holdMutate = new Promise((resolve) => { releaseMutate = resolve })
  const secretInput = findAll(tree, n => n.type === 'input' && n.props?.type === 'password')[0]
  secretInput.props.onChange({ target: { value: 'sk-plugin-key' } })
  tree = harness.render(props)
  const secretSaveBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Save')[0]
  secretSaveBtn.props.onClick()
  tree = harness.render(props)
  assert.equal(numberInput().props.disabled, true, 'in-flight mutateField disables sibling controls via shared busyKey')
  releaseMutate()
  holdMutate = null
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(props)
  assert.equal(mod.engineCaches.settings.namespaces[0].revision, 3, 'mutateField updates engineCaches.settings revision')
  assert.equal(mod.engineCaches.settings.namespaces[0].secrets[0].set, true, 'mutateField updates engineCaches.settings secrets')
  assert.equal(numberInput().props.disabled, false, 'controls re-enable after mutateField settles')

  // 3. bot/stale error in PluginsSettingsPage triggers combined load (both engine-plugins-list and engine-settings-list).
  const callsBeforeStale = calls.length
  rejectStale = true
  numberInput().props.onChange({ target: { value: '50000' } })
  tree = harness.render(props)
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(props)
  const staleCalls = calls.slice(callsBeforeStale).map(([ep]) => ep)
  assert.ok(staleCalls.includes('engine-settings-mutate'), 'attempted settings mutation')
  assert.ok(staleCalls.includes('engine-plugins-list'), 'bot/stale in PluginsSettingsPage reloads plugins list via combined load')
  assert.ok(staleCalls.includes('engine-settings-list'), 'bot/stale in PluginsSettingsPage reloads settings list via combined load')
  assert.equal(mod.engineCaches.settings.namespaces[0].revision, 4, 'combined reload refreshes engineCaches.settings revision')
  assert.equal(mod.engineCaches.settings.namespaces[0].value.timeoutMs, 90000, 'combined reload refreshes engineCaches.settings value')
  assert.equal(numberInput().props.value, '50000', 'preserves unsaved draft across bot/stale reload')

  // Retrying Save after bot/stale reload sends the refreshed revision (4) and succeeds.
  rejectStale = false
  formSaveBtn().props.onClick()
  await new Promise(resolve => setTimeout(resolve, 25))
  tree = harness.render(props)
  const lastMutate = calls.filter(([ep]) => ep === 'engine-settings-mutate').at(-1)
  assert.equal(lastMutate[1].expectedRevision, 4, 'retry after bot/stale reload uses refreshed revision')
  assert.equal(mod.engineCaches.settings.namespaces[0].revision, 5, 'retry updates engineCaches.settings revision')
  assert.equal(mod.engineCaches.settings.namespaces[0].value.timeoutMs, 50000, 'retry updates engineCaches.settings value')

  // 4. Shared busyKey lock blocks all handlers returned by createEngineSettingsHandlers.
  const callsBeforeBusy = calls.length
  const locked = mod.createEngineSettingsHandlers({
    readOnly: false,
    settingsData: mod.engineCaches.settings,
    busyKey: 'bundle:demo',
    setBusyKey: () => {},
    setError: () => {},
    setSettingsData: () => {},
    mounted: { current: true },
    load: async () => {},
  })
  await locked.mutateField(mod.engineCaches.settings.namespaces[0], { op: 'set', path: ['apiKey'], value: 'blocked' })
  const batchRes = await locked.saveNamespaces([{ descriptor: mod.engineCaches.settings.namespaces[0], ops: [{ op: 'set', path: ['timeoutMs'], value: 1234 }] }])
  await locked.openConfigFile()
  assert.deepEqual(structuredClone(batchRes), { ok: false, saved: [] })
  assert.equal(calls.length, callsBeforeBusy, 'non-empty busyKey blocks mutateField, saveNamespaces, and openConfigFile RPCs')
})

test('applyEngineSettingsPlugin returns a disposer that clears registeredEngineLazies on unload', async () => {
  const { mod } = loadMod()
  const slots = mod.createSlotRegistry()
  const runtime = mod.createPluginRuntime({ slots })
  const stop = mod.registerEngineSettingsPlugin(runtime)
  const entries = slots.list(mod.SETTINGS_SECTION_SLOT)
  assert.ok(entries.length > 0)
  let preloadCalls = 0
  for (const entry of entries) {
    entry.component.preload = () => { preloadCalls += 1; return Promise.resolve(null) }
  }
  // Positive control: before dispose, preloadEngineSettingsChunk invokes registered lazy preloads.
  await mod.preloadEngineSettingsChunk()
  assert.equal(preloadCalls, entries.length, 'active registered lazy wrappers are invoked before dispose')
  preloadCalls = 0
  // Disposing the plugin unregisters slots and clears preloadable lazy references cleanly.
  stop()
  assert.equal(slots.list(mod.SETTINGS_SECTION_SLOT).length, 0)
  await mod.preloadEngineSettingsChunk()
  assert.equal(preloadCalls, 0, 'disposed lazy wrappers are cleared and not invoked on subsequent preload')
})
