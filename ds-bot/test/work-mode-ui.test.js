import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))

const bundle = await build({
  stdin: {
    contents: [
      "export { WorkMode, workerDefaultLabel } from './src/client/work-mode.js'",
      "export { BotSettingsForm, BOT_SETTINGS_CSS } from './src/client/bot-settings.js'",
      "export { SETTINGS_LOOK_CSS } from './src/client/settings-look.js'",
      "export { SHELL_CSS } from './src/client/styles.js'",
      "export { ModelMenu } from './src/client/model-menu.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let currentSlots = []
let cursor = 0
let rerenderFn = null
const react = {
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial) {
    const idx = cursor++
    if (!(idx in currentSlots)) currentSlots[idx] = typeof initial === 'function' ? initial() : initial
    return [currentSlots[idx], (next) => {
      currentSlots[idx] = typeof next === 'function' ? next(currentSlots[idx]) : next
      rerenderFn?.()
    }]
  },
  useRef(initial) {
    const idx = cursor++
    if (!(idx in currentSlots)) currentSlots[idx] = { current: initial }
    return currentSlots[idx]
  },
  useEffect() {},
  useLayoutEffect() {},
  useCallback: fn => fn,
  useMemo: make => make(),
  createContext: value => ({ value, Provider: ({ children }) => children }),
  useContext: ctx => ctx.value,
}

const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
  document: { body: { dataset: {} } },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})

const { WorkMode, workerDefaultLabel, BotSettingsForm, BOT_SETTINGS_CSS, SETTINGS_LOOK_CSS, SHELL_CSS, ModelMenu } = module.exports

const expand = (node) => {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    if (node.type === ModelMenu) return node
    if (node.type.name === 'Collapse') {
      return { type: 'collapse', props: { open: Boolean(node.props?.open) }, children: node.props?.open ? (node.children ?? []).map(expand) : [] }
    }
    return expand(node.type({ ...node.props, children: node.children }))
  }
  return { ...node, children: (node.children ?? []).map(expand) }
}

const walk = (node, out = []) => {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach(item => walk(item, out)); return out }
  out.push(node)
  ;(node.children ?? []).forEach(child => walk(child, out))
  return out
}

const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

function mountWorkMode(initialProps) {
  currentSlots = []
  let tree = null
  let props = initialProps
  const render = () => {
    cursor = 0
    tree = expand(WorkMode(props))
  }
  rerenderFn = render
  render()
  return {
    get tree() { return tree },
    nodes: match => walk(tree).filter(match),
    rerender(next) { props = next; render() },
  }
}

const MODELS = [
  { ref: 'ds/flash', provider: 'ds', providerName: 'DeepSeek API', name: 'DeepSeek-V4.1-Flash' },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', providerName: 'Codex CLI', name: 'CLI default' },
]

test('workerDefaultLabel resolves human-readable team default names instead of raw refs', () => {
  assert.equal(workerDefaultLabel({ models: MODELS, prefs: {} }), 'Same model as Bot')
  assert.equal(
    workerDefaultLabel({ models: MODELS, prefs: { workerConfig: { defaultModel: 'ds/flash' } } }),
    'DeepSeek-V4.1-Flash · Default',
  )
  assert.equal(
    workerDefaultLabel({ models: MODELS, prefs: { workerConfig: { defaultModel: 'local-codex-cli/default' } } }),
    'Codex CLI · Default',
  )
  assert.equal(
    workerDefaultLabel({ models: MODELS, prefs: { workerConfig: { defaultModel: 'local-codex-cli/gpt-5.4' } } }),
    'Codex CLI · gpt-5.4 · Default',
  )
  assert.equal(
    workerDefaultLabel({ models: MODELS, prefs: { workerConfig: { defaultModel: 'custom/my-model' } } }),
    'my-model · Default',
  )
  assert.equal(
    workerDefaultLabel({ models: MODELS, prefs: { workerConfig: { defaultModel: 'custom-model' } } }),
    'custom-model · Default',
  )
})

test('WorkMode inside BotSettingsForm uses padded setting rows, hairline divider, explicit Worker model label, and Collapse confirm', async () => {
  const writes = []
  const roster = { models: MODELS, prefs: {} }
  const view = mountWorkMode({
    existing: true,
    drawer: false,
    mode: 'router',
    model: undefined,
    actions: {},
    roster,
    disabled: false,
    change: async patch => { writes.push(patch) },
  })

  // Root is .bt-wm (never bare .bt-field directly inside .bt-set-card).
  assert.equal(view.tree.props.className, 'bt-wm')
  assert.equal(view.tree.props['data-work-mode'], 'router')

  // Mode row has explicit Mode label and non-full segmented control in full Settings.
  const rows = view.nodes(n => String(n.props?.className ?? '').includes('bt-set-row'))
  assert.equal(rows.length, 2)
  assert.equal(view.nodes(n => n.props?.className === 'bt-bs-label').map(textOf).join(','), 'Mode,Worker model')
  assert.equal(String(rows[1].props.className).includes('bt-wm-sub'), true)

  // Worker model picker inside BotSettingsForm uses the card-row trigger (wide: false), not bordered wide input.
  const picker = view.nodes(n => n.type === ModelMenu)[0]
  assert.ok(picker)
  assert.equal(picker.props.wide, false)
  assert.equal(picker.props.unsetLabel, 'Same model as Bot')

  // Clicking Work directly opens the Collapse confirmation panel and closes the Worker model Collapse.
  const directBtn = view.nodes(n => n.type === 'button' && textOf(n) === 'Work directly')[0]
  directBtn.props.onClick()
  const confirmWrap = view.nodes(n => n.props?.['data-work-mode-confirm'] === 'direct')[0]
  assert.ok(confirmWrap)
  assert.match(confirmWrap.props.className, /\bbt-runmode\b/)
  const collapses = view.nodes(n => n.type === 'collapse')
  assert.deepEqual(collapses.map(c => c.props.open), [true, false])
  assert.equal(view.nodes(n => n.type === ModelMenu).length, 0)

  // Confirm commits the mode switch with changeWorkMode: true.
  const confirmBtn = view.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0]
  await confirmBtn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{ workMode: 'direct', changeWorkMode: true }])

  // Failed or rejected confirmation saves keep the confirmation panel open and clear saving.
  let nextResult = false
  const failView = mountWorkMode({
    existing: true,
    drawer: false,
    mode: 'router',
    model: undefined,
    actions: {},
    roster,
    disabled: false,
    change: async () => {
      if (nextResult === 'reject') throw new Error('busy')
      return nextResult
    },
  })
  failView.nodes(n => n.type === 'button' && textOf(n) === 'Work directly')[0].props.onClick()
  await failView.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0].props.onClick()
  assert.ok(failView.nodes(n => n.props?.['data-work-mode-confirm'] === 'direct')[0], 'failed save keeps confirm open')
  assert.equal(failView.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0].props.disabled, false)

  nextResult = 'reject'
  await failView.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0].props.onClick()
  assert.ok(failView.nodes(n => n.props?.['data-work-mode-confirm'] === 'direct')[0], 'rejected save keeps confirm open without throwing')
  assert.equal(failView.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0].props.disabled, false)

  nextResult = true
  await failView.nodes(n => n.type === 'button' && textOf(n) === 'Confirm')[0].props.onClick()
  assert.equal(failView.nodes(n => n.props?.['data-work-mode-confirm']).length, 0)
})

test('WorkMode in drawer mode stacks the segmented control without redundant Mode label and matches RunModeCard drawer confirm', () => {
  const roster = { models: MODELS, prefs: { workerConfig: { defaultModel: 'ds/flash' } } }
  const view = mountWorkMode({
    existing: true,
    drawer: true,
    mode: 'router',
    model: undefined,
    actions: {},
    roster,
    disabled: false,
    change: () => {},
  })

  const modeRow = view.nodes(n => String(n.props?.className ?? '').includes('bt-wm-row'))[0]
  assert.match(modeRow.props.className, /\bbt-bs-stack\b/)
  assert.deepEqual(view.nodes(n => n.props?.className === 'bt-bs-label').map(textOf), ['Worker model'])
  const picker = view.nodes(n => n.type === ModelMenu)[0]
  assert.equal(picker.props.wide, false)
  assert.equal(picker.props.unsetLabel, 'DeepSeek-V4.1-Flash · Default')

  view.nodes(n => n.type === 'button' && textOf(n) === 'Work directly')[0].props.onClick()
  const confirmWrap = view.nodes(n => n.props?.['data-work-mode-confirm'] === 'direct')[0]
  assert.match(confirmWrap.props.className, /\bbt-runmode-drawer\b/)
  assert.match(confirmWrap.props.className, /\bbt-wm-sub\b/)
})

test('WorkMode in CreateBot avoids nested .bt-field and labels Worker model when Router is chosen', () => {
  const roster = { models: MODELS, prefs: {} }
  const view = mountWorkMode({
    existing: false,
    mode: 'direct',
    model: undefined,
    actions: {},
    roster,
    disabled: false,
    change: () => {},
  })
  assert.deepEqual(view.nodes(n => n.props?.className === 'bt-field-label').map(textOf), ['Work mode'])
  assert.equal(view.nodes(n => n.type === ModelMenu).length, 0)

  view.rerender({
    existing: false,
    mode: 'router',
    model: undefined,
    actions: {},
    roster,
    disabled: false,
    change: () => {},
  })
  assert.deepEqual(view.nodes(n => n.props?.className === 'bt-field-label').map(textOf), ['Work mode', 'Worker model'])
  const fields = view.nodes(n => String(n.props?.className ?? '').split(/\s+/).includes('bt-field'))
  assert.equal(fields.length, 2)
  // Neither .bt-field nests another .bt-field.
  for (const field of fields) {
    assert.equal(walk(field).slice(1).some(n => String(n.props?.className ?? '').split(/\s+/).includes('bt-field')), false)
  }
  const picker = view.nodes(n => n.type === ModelMenu)[0]
  assert.equal(picker.props.wide, true)
})

test('BotSettingsForm forwards drawer prop to WorkMode and styles align sub-rows in both card and intent views', () => {
  const bot = { id: 'chief', name: 'Chief', model: 'ds/flash', workMode: 'router' }
  const roster = { bots: [bot], mainBotIds: ['chief'], rooms: [], models: MODELS, prefs: {} }
  const drawerTree = walk(BotSettingsForm({ bot, roster, actions: {}, run: v => v, drawer: true }))
  const wm = drawerTree.find(n => n.type === WorkMode)
  assert.ok(wm)
  assert.equal(wm.props.drawer, true)
  assert.equal(wm.props.existing, true)
  assert.match(BOT_SETTINGS_CSS, /\.bt-wm-sub\{border-top:\.5px solid var\(--bt-line\)\}/)
  assert.match(BOT_SETTINGS_CSS, /\.bt-runmode\.bt-wm-confirm-wrap\{padding:0 16px 12px\}/)
  assert.match(SETTINGS_LOOK_CSS, /\.bt-intent \.bt-wm-sub/)
  // Both responsive narrow/mobile row-preservation blocks in styles.js must exempt >.bt-seg so Mode stacks cleanly.
  const segExemptions = SHELL_CSS.match(/\.bt-bs-row:not\(\.bt-bs-stack\):not\(:has\(>\.bt-bs-input,>\.bt-model-trigger,>\.bt-sel,>\.bt-select,>\.bt-seg\)\)/g) ?? []
  assert.equal(segExemptions.length, 4)
})
