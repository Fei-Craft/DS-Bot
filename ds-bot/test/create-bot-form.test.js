import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The Create Bot form, bundled once and rendered with the minimal React stand-in of
// connectors-page.test.js: hooks are numbered by expansion order, effects never run.
const { outputFiles } = await build({
  stdin: { contents: "export { CreateBot } from './src/client/create-bot.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const slots = new Map()
let hookPath = 'root'
let idx = 0
let concrete = null
let props = {}
const expand = (node, path = 'root') => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}[${i}]`))
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const prevPath = hookPath
    const prevIdx = idx
    hookPath = `${path}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
    idx = 0
    const out = expand(node.type(node.props), hookPath)
    hookPath = prevPath
    idx = prevIdx
    return out
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, path) } }
}
const rerender = () => {
  hookPath = 'root/CreateBot'
  idx = 0
  concrete = expand(module.exports.CreateBot(props), hookPath)
}
// The props of the last ModelMenu and CliList elements the form created, caught at
// element creation time: expand() inlines function components, so the elements
// themselves never survive into the tree a test can search. Their callbacks close
// over the render that made them, so a test must use the props of the latest render
// — in local mode without a picked CLI the menu does not render at all, and stale
// props would act on the wrong mode.
let modelMenuProps = null
let workerMenuProps = null
let presetMenuProps = null
let folderMenuProps = null
let cliListProps = null
let avatarLibraryProps = null
const react = {
  createElement: (type, p, ...children) => {
    if (typeof type === 'function' && type.name === 'ModelMenu') {
      if (p.bot.id === 'worker-model') workerMenuProps = p
      else modelMenuProps = p
    }
    if (typeof type === 'function' && type.name === 'AgentPresetMenu') presetMenuProps = p
    if (typeof type === 'function' && type.name === 'FolderMenu') folderMenuProps = p
    if (typeof type === 'function' && type.name === 'CliList') cliListProps = p
    if (typeof type === 'function' && type.name === 'AvatarLibraryPanel') avatarLibraryProps = p
    return { type, props: { ...p, children } }
  },
  Fragment: 'fragment',
  useCallback: fn => fn,
  useId: () => 'bt-id',
  useMemo: (make, deps) => {
    const key = `${hookPath}#${idx++}`
    const prev = slots.get(key)
    if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, i) => Object.is(v, prev.deps[i]))) {
      return prev.value
    }
    const value = make()
    slots.set(key, { deps, value })
    return value
  },
  useEffect() {},
  useLayoutEffect: (fn) => { fn() },
  useState: (init) => {
    const key = `${hookPath}#${idx++}`
    if (!slots.has(key)) slots.set(key, typeof init === 'function' ? init() : init)
    return [slots.get(key), (value) => { slots.set(key, typeof value === 'function' ? value(slots.get(key)) : value); rerender() }]
  },
  useRef: (current) => {
    const key = `${hookPath}#${idx++}`
    if (!slots.has(key)) slots.set(key, { current })
    return slots.get(key)
  },
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, btoa, atob, TextEncoder,
  document: dom.window.document,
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
const button = text => collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
const moreButton = () => collect(n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-create-more-toggle'))[0]
const expandMore = () => {
  const toggle = moreButton()
  assert.ok(toggle, 'expected More options toggle')
  if (!toggle.props['aria-expanded']) toggle.props.onClick()
}
const render = (roster, extra = {}) => {
  slots.clear()
  modelMenuProps = null
  workerMenuProps = null
  presetMenuProps = null
  folderMenuProps = null
  cliListProps = null
  avatarLibraryProps = null
  props = { roster: { bots: [], rooms: [], prefs: {}, ...roster }, actions: {}, onBack() {}, onCreated() {}, ...extra }
  rerender()
}

const MODELS = [
  { ref: 'ds/flash', provider: 'ds', id: 'flash', name: 'Flash', providerName: 'DS' },
  { ref: 'local-codex-cli/default', provider: 'local-codex-cli', id: 'default', name: 'CLI default', providerName: 'Codex CLI' },
]

test('the form opens collapsed on Model API with Name, Instructions, Model, Shuffle, and active defaults summary', () => {
  render({ models: MODELS })
  assert.equal(button('Create').props.disabled, false)
  assert.ok(button('Shuffle'))
  const toggle = moreButton()
  assert.equal(toggle.props['aria-expanded'], false)
  assert.equal(toggle.props['aria-controls'], undefined)
  assert.match(flatten(toggle).join(' '), /More options/)
  assert.match(flatten(toggle).join(' '), /Model API/)
  assert.match(flatten(toggle).join(' '), /Default/)
  const collapsedFields = collect(n => n.type === 'span' && n.props.className === 'bt-field-label').map(n => flatten(n).join(''))
  assert.deepEqual(collapsedFields, ['Name', 'Instructions', 'Model'])
  assert.equal(button('Upload photo'), undefined)
  assert.equal(button('Library'), undefined)
  assert.equal(button('Model API'), undefined)

  expandMore()
  const expandedToggle = moreButton()
  assert.equal(expandedToggle.props['aria-expanded'], true)
  assert.ok(expandedToggle.props['aria-controls'])
  const moreBody = collect(n => n.type === 'div' && n.props.className === 'bt-create-more-body')[0]
  assert.equal(moreBody.props.id, expandedToggle.props['aria-controls'])
  assert.ok(button('Upload photo'))
  assert.ok(button('Library'))
  assert.equal(button('Model API').props['aria-pressed'], true)
  assert.equal(button('Work directly').props['aria-pressed'], true)
  assert.equal(button('Local agent').props['aria-pressed'], false)
})

test('the full-column form owns all picker portals but the inline form leaves them to Settings', () => {
  render({ models: MODELS })
  assert.equal(concrete.props['aria-modal'], true)
  assert.ok(concrete.props.ref)
  assert.equal(modelMenuProps.portalRef, concrete.props.ref)
  expandMore()
  assert.equal(folderMenuProps.portalRef, concrete.props.ref)
  assert.equal(presetMenuProps.portalRef, concrete.props.ref)

  render({ models: MODELS }, { inline: true })
  assert.equal(modelMenuProps.portalRef, undefined)
  expandMore()
  assert.equal(folderMenuProps.portalRef, undefined)
  assert.equal(presetMenuProps.portalRef, undefined)
})

test('expanding More options reveals Label, Working folder, Engine, and Agent preset / Local agent', () => {
  render({ models: MODELS })
  expandMore()
  const order = collect(n => (n.type === 'span' && n.props.className === 'bt-field-label') || (n.type === 'div' && n.props.role === 'group' && n.props['aria-label'] === 'Engine'))
    .map(n => (n.props.role === 'group' ? 'Engine' : flatten(n).join('')))
  assert.deepEqual(order, ['Name', 'Instructions', 'Model', 'Label', 'Working folder', 'Engine', 'Work mode', 'Agent preset'])

  button('Local agent').props.onClick()
  const localOrder = collect(n => (n.type === 'span' && n.props.className === 'bt-field-label') || (n.type === 'div' && n.props.role === 'group' && n.props['aria-label'] === 'Engine'))
    .map(n => (n.props.role === 'group' ? 'Engine' : flatten(n).join('')))
  assert.deepEqual(localOrder, ['Name', 'Instructions', 'Label', 'Working folder', 'Engine', 'Local agent'])
})

test('empty model catalog renders inline Configure a model button, auto-selects newly configured models on overlay return, and preserves inline drafts via draftRef', () => {
  const openedModels = []
  render({ models: [] }, { actions: { openModels: opts => openedModels.push(opts) } })
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  field('Name').props.onChange({ target: { value: 'OverlayBot' } })
  const configure = button('Configure a model')
  assert.ok(configure)
  configure.props.onClick()
  assert.equal(openedModels.length, 1)
  assert.equal(openedModels[0]?.keepNewChat, true)
  assert.match(flatten(concrete).join(' '), /Or pick a model in chat later\./)

  // While the overlay stays mounted, configuring a model updates roster.models:
  // CreateBot automatically selects the new default model and hides Configure a model.
  props.roster = { ...props.roster, models: MODELS }
  rerender()
  assert.equal(field('Name').props.value, 'OverlayBot')
  assert.equal(modelMenuProps.bot.model, MODELS[0].ref)
  assert.equal(button('Configure a model'), undefined)

  const settingsOpened = []
  render({ models: [] }, { actions: { openSettings: (page, id, opts) => settingsOpened.push([page, id, opts]) } })
  const viaSettings = button('Configure a model')
  assert.ok(viaSettings)
  viaSettings.props.onClick()
  assert.equal(settingsOpened.length, 1)
  assert.equal(settingsOpened[0][0], 'models')
  assert.equal(settingsOpened[0][1], null)
  assert.equal(settingsOpened[0][2]?.keepNewChat, true)

  // Inline mode (Settings -> Team -> Bots -> New Bot) hands the draft to its host via
  // onDraftChange before navigating to Models and restores fields from initialDraft on remount.
  let hostDraft = null
  let inlineOpened = 0
  render({ models: [] }, { inline: true, initialDraft: hostDraft, onDraftChange: next => { hostDraft = next }, actions: { openModels: () => { inlineOpened += 1 } } })
  field('Name').props.onChange({ target: { value: 'DraftBot' } })
  field('Instructions').props.onChange({ target: { value: 'Keep my draft.' } })
  expandMore()
  button('Configure a model').props.onClick()
  assert.equal(inlineOpened, 1)
  assert.equal(hostDraft?.name, 'DraftBot')

  // Remount inline CreateBot with the host's initialDraft after configuring a model:
  // draft is restored and the newly configured model is picked.
  render({ models: MODELS }, { inline: true, initialDraft: hostDraft, onDraftChange: next => { hostDraft = next }, actions: { openModels: () => {} } })
  assert.equal(field('Name').props.value, 'DraftBot')
  assert.equal(field('Instructions').props.value, 'Keep my draft.')
  assert.equal(moreButton().props['aria-expanded'], true)
  assert.equal(modelMenuProps.bot.model, MODELS[0].ref)
  assert.equal(button('Configure a model'), undefined)
  button('Cancel').props.onClick()
  assert.equal(hostDraft, null)

  // A fresh host (e.g. after Settings closes via X/Escape/backdrop) passes initialDraft: null
  // and starts clean with no leaked draft.
  render({ models: [] }, { inline: true, initialDraft: null, onDraftChange: next => { hostDraft = next }, actions: { openModels: () => {} } })
  assert.equal(field('Name').props.value, '')
  assert.equal(field('Instructions').props.value, '')

  // When a model is already configured, Configure a model is not shown.
  render({ models: MODELS }, { actions: { openSettings: page => settingsOpened.push(page) } })
  assert.equal(button('Configure a model'), undefined)
})

test('collapsing More options in Local agent mode without a picked CLI shows a role=alert explanation', () => {
  render({ models: MODELS })
  expandMore()
  button('Local agent').props.onClick()
  assert.equal(button('Create').props.disabled, true)
  // While expanded, CliList already explains the state so there is no duplicate alert.
  const alertsWhenOpen = collect(n => n.props?.role === 'alert')
  assert.equal(alertsWhenOpen.length, 0)

  // Collapse More options without selecting a CLI: Create remains disabled with an alert.
  moreButton().props.onClick()
  assert.equal(moreButton().props['aria-expanded'], false)
  assert.equal(button('Create').props.disabled, true)
  const alertsWhenClosed = collect(n => n.props?.role === 'alert')
  assert.equal(alertsWhenClosed.length, 1)
  assert.match(flatten(alertsWhenClosed[0]).join(' '), /Looking for agent CLIs…/)

  // Picking a CLI clears the alert.
  expandMore()
  cliListProps.onPick({ route: 'local-codex-cli' })
  moreButton().props.onClick()
  assert.equal(collect(n => n.props?.role === 'alert').length, 0)
  assert.equal(button('Create').props.disabled, false)
})

test('Shuffle beside the Bot name hides while a custom photo is set and returns when removed', () => {
  render({ models: MODELS })
  assert.ok(button('Shuffle'))
  expandMore()
  button('Library').props.onClick()
  assert.ok(avatarLibraryProps, 'expected AvatarLibraryPanel')
  avatarLibraryProps.onPick({ image: 'data:image/png;base64,AAAA' })
  // With a custom photo active, Shuffle is hidden so collapsing More options cannot accidentally clear it.
  assert.equal(button('Shuffle'), undefined)
  moreButton().props.onClick()
  assert.equal(button('Shuffle'), undefined)
  // Removing the photo restores Shuffle.
  expandMore()
  button('Remove photo').props.onClick()
  assert.ok(button('Shuffle'))
})

test('a name another Bot has blocks Create on both sides', () => {
  render({ models: MODELS, bots: [{ id: 'a', name: 'Ada' }] })
  collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.onChange({ target: { value: 'Ada' } })
  assert.match(flatten(concrete).join(' '), /A Bot named Ada already exists/)
  assert.equal(button('Create').props.disabled, true)
  expandMore()
  button('Local agent').props.onClick()
  assert.equal(button('Create').props.disabled, true)
})

test('on Local agent, Create waits for a CLI', () => {
  render({ models: MODELS })
  expandMore()
  const presetPickers = () => collect(n => String(n.props?.className ?? '').includes('bt-preset-trigger'))
  assert.equal(presetPickers().length, 1)
  button('Local agent').props.onClick()
  assert.equal(presetPickers().length, 0)
  assert.equal(button('Local agent').props['aria-pressed'], true)
  assert.match(flatten(concrete).join(' '), /Looking for agent CLIs/)
  assert.equal(button('Create').props.disabled, true)
  button('Model API').props.onClick()
  assert.equal(presetPickers().length, 1)
  assert.equal(button('Create').props.disabled, false)
})

test('a thinking level picked for a local agent reaches the creation payload', async () => {
  const created = []
  const reading = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } }, agentModels: route => reading.push(route) }
  rerender()
  expandMore()
  button('Local agent').props.onClick()
  // The CLI list is empty in tests (effects never run), so pick through the same
  // onPick the list rows call: the agent ref resets the level and asks for models.
  cliListProps.onPick({ route: 'local-grok-cli' })
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  modelMenuProps.onPickEffort('high')
  const [nameInput] = collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')
  nameInput.props.onChange({ target: { value: 'Grokky' } })
  assert.equal(button('Create').props.disabled, false)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].model, 'local-grok-cli/grok-4.7')
  assert.equal(created[0].effort, 'high')
})

test('picking the CLI default level on a local agent clears the effort to null', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  // The DS Bot model side keeps its own level and never leaks into the agent pick.
  modelMenuProps.onPickEffort('low')
  expandMore()
  button('Local agent').props.onClick()
  cliListProps.onPick({ route: 'local-grok-cli' })
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  modelMenuProps.onPickEffort(null)
  const [nameInput] = collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')
  nameInput.props.onChange({ target: { value: 'Grokky' } })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].effort, null)
  assert.equal(created[0].model, 'local-grok-cli/grok-4.7')
})

test('a thinking level picked for a DS Bot model reaches the creation payload', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  modelMenuProps.onPickEffort('low')
  expandMore()
  button('Router').props.onClick()
  workerMenuProps.onStageEngineSwitch({ target: 'local-codex-cli/default' })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].effort, 'low')
  assert.equal(created[0].model, MODELS[0].ref)
  assert.equal(created[0].workMode, 'router')
  assert.equal(created[0].workerModel, 'local-codex-cli/default')
})

test('re-picking the current model keeps the selected thinking level on both modes', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } }, agentModels() {} }
  rerender()

  // DS Bot model mode: re-picking the active model ref preserves effort.
  modelMenuProps.onPickEffort('low')
  modelMenuProps.onPick(MODELS[0].ref)
  assert.equal(modelMenuProps.bot.effort, 'low')
  modelMenuProps.onPick(MODELS[1].ref)
  assert.equal(modelMenuProps.bot.effort, undefined)

  // Local agent mode: re-picking the same agent card or same model ref preserves effort.
  expandMore()
  button('Local agent').props.onClick()
  cliListProps.onPick({ route: 'local-grok-cli' })
  modelMenuProps.onPickEffort('high')
  cliListProps.onPick({ route: 'local-grok-cli' })
  assert.equal(modelMenuProps.bot.effort, 'high')
  modelMenuProps.onPick('local-grok-cli/default')
  assert.equal(modelMenuProps.bot.effort, 'high')
  modelMenuProps.onPick('local-grok-cli/grok-4.7')
  assert.equal(modelMenuProps.bot.effort, undefined)
})

test('inline Settings subpage does not autoFocus Name below the avatar picker', () => {
  render({ models: MODELS }, { inline: true })
  assert.equal(collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.autoFocus, false)
  render({ models: MODELS }, { inline: false })
  assert.equal(collect(n => n.type === 'input' && n.props['aria-label'] === 'Name')[0].props.autoFocus, true)
})

test('the Settings form exposes Label and Working folder inside More options and sends them with Instructions on Create', async () => {
  const created = []
  render({ models: MODELS }, { inline: true })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  assert.equal(button('What does it do?'), undefined)
  assert.ok(field('Instructions'))
  assert.equal(field('Label'), undefined)
  expandMore()
  assert.equal(field('Label').props.maxLength, 24)
  assert.equal(folderMenuProps.multiple, true)
  assert.equal(folderMenuProps.wide, true)
  const notes = collect(n => n.type === 'span' && n.props.className === 'bt-note').map(n => (n.props.children ?? []).join(''))
  assert.equal(notes.includes('Optional. Shown under the name.'), false)
  assert.equal(notes.includes("Its job on the team. Part of the Bot's system prompt."), false)
  assert.equal(notes.includes('The Bot runs on this model. You can change it later in its details.'), false)
  assert.equal(notes.includes('The Bot runs on the default agent preset.'), false)
  field('Label').props.onChange({ target: { value: ' Research ' } })
  field('Instructions').props.onChange({ target: { value: 'Find sources.' } })
  folderMenuProps.onCommit({ workDir: '/repo/app', extraDirs: ['/repo/shared'] })
  // Enter in the instructions writes a new line; it does not create.
  assert.equal(field('Instructions').props.onKeyDown, undefined)
  field('Label').props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].role, 'Research')
  assert.equal(created[0].instructions, 'Find sources.')
  assert.equal(created[0].workDir, '/repo/app')
  assert.deepEqual([...created[0].extraDirs], ['/repo/shared'])
})

test('the New chat form also lets the user set Label, Instructions, and Working folder, and sends them on Create', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  assert.equal(button('What does it do?'), undefined)
  assert.ok(field('Instructions'))
  expandMore()
  assert.equal(field('Label').props.maxLength, 24)
  assert.equal(folderMenuProps.multiple, true)
  field('Label').props.onChange({ target: { value: ' Frontend ' } })
  field('Instructions').props.onChange({ target: { value: 'Own UI polish.' } })
  folderMenuProps.onCommit({ workDir: '/repo/ui', extraDirs: ['/repo/design'] })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(created[0].role, 'Frontend')
  assert.equal(created[0].instructions, 'Own UI polish.')
  assert.equal(created[0].workDir, '/repo/ui')
  assert.deepEqual([...created[0].extraDirs], ['/repo/design'])
})

test('leaving Label, Instructions, and Working folder empty omits them from the Create payload', async () => {
  const created = []
  render({ models: MODELS })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } } }
  rerender()
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal('role' in created[0], false)
  assert.equal('instructions' in created[0], false)
  assert.equal('workDir' in created[0], false)
  assert.equal('extraDirs' in created[0], false)
})

test('ModelMenu footer links inside CreateBot preserve overlay state and inline drafts (including needsKey-only catalogs)', () => {
  const needsKeyModels = [{ ref: 'deepseek/chat', provider: 'deepseek', providerName: 'DeepSeek', needsKey: true }]
  const openedModels = []
  const openedSettings = []
  render({ models: needsKeyModels }, {
    actions: {
      openModels: opts => openedModels.push(opts),
      openSettings: (page, id, opts) => openedSettings.push([page, id, opts]),
    },
  })
  // When API models exist (even all needsKey), the inline Configure a model button is hidden,
  // so users go through ModelMenu's footer entry instead.
  assert.equal(button('Configure a model'), undefined)
  modelMenuProps.actions.openModels()
  assert.equal(openedModels.length, 1)
  assert.equal(openedModels[0]?.keepNewChat, true)

  modelMenuProps.actions.openSettings('models')
  assert.equal(openedModels.length, 2)
  assert.equal(openedModels[1]?.keepNewChat, true)

  modelMenuProps.actions.openSettings('local-agents')
  assert.equal(openedSettings.length, 1)
  assert.equal(openedSettings[0][0], 'local-agents')
  assert.equal(openedSettings[0][1], null)
  assert.equal(openedSettings[0][2]?.keepNewChat, true)

  // Inline mode: ModelMenu footer entry snapshots the current form state via onDraftChange.
  let hostDraft = null
  let inlineModels = 0
  render({ models: needsKeyModels }, {
    inline: true,
    initialDraft: null,
    onDraftChange: next => { hostDraft = next },
    actions: { openModels: () => { inlineModels += 1 } },
  })
  const field = label => collect(n => (n.type === 'input' || n.type === 'textarea') && n.props['aria-label'] === label)[0]
  const initialMenuActions = modelMenuProps.actions
  field('Name').props.onChange({ target: { value: 'MenuDraftBot' } })
  assert.strictEqual(modelMenuProps.actions, initialMenuActions, 'modelMenuActions stays referentially stable across Name keystrokes')
  field('Instructions').props.onChange({ target: { value: 'Via ModelMenu footer.' } })
  assert.strictEqual(modelMenuProps.actions, initialMenuActions, 'modelMenuActions stays referentially stable across Instructions keystrokes')
  modelMenuProps.actions.openModels()
  assert.equal(inlineModels, 1)
  assert.equal(hostDraft?.name, 'MenuDraftBot')
  assert.equal(hostDraft?.instructions, 'Via ModelMenu footer.')
})

test('inline draft restoration falls back to defaultModel when the stashed model was removed or needs a key', () => {
  const remaining = [
    { ref: 'providerB/m1', provider: 'providerB', providerName: 'Provider B' },
    { ref: 'providerC/m2', provider: 'providerC', providerName: 'Provider C', needsKey: true },
  ]
  // Removed providerA/m1 falls back to startModel(roster) -> providerB/m1.
  render({ models: remaining, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'Recovered', model: 'providerA/m1' },
  })
  assert.equal(modelMenuProps.bot.model, 'providerB/m1')

  // Model that now requires a key also falls back to the usable defaultModel.
  render({ models: remaining, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'Recovered', model: 'providerC/m2' },
  })
  assert.equal(modelMenuProps.bot.model, 'providerB/m1')

  // Usable stashed model that still exists in roster.models is preserved.
  const both = [
    { ref: 'providerB/m1', provider: 'providerB', providerName: 'Provider B' },
    { ref: 'providerA/m1', provider: 'providerA', providerName: 'Provider A' },
  ]
  render({ models: both, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'Recovered', model: 'providerA/m1' },
  })
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')
})

