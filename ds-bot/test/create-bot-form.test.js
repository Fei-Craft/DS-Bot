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

test('collapsing More options in Local agent mode without a picked CLI shows a role=status scanning notice', () => {
  render({ models: MODELS })
  expandMore()
  button('Local agent').props.onClick()
  assert.equal(button('Create').props.disabled, true)
  // While expanded, CliList already explains the state so there is no duplicate notice.
  assert.equal(collect(n => n.props?.role === 'alert' || n.props?.role === 'status').length, 0)

  // Collapse More options while still scanning: Create remains disabled with a polite status notice.
  moreButton().props.onClick()
  assert.equal(moreButton().props['aria-expanded'], false)
  assert.equal(button('Create').props.disabled, true)
  assert.equal(collect(n => n.props?.role === 'alert').length, 0)
  const statusesWhenClosed = collect(n => n.props?.role === 'status')
  assert.equal(statusesWhenClosed.length, 1)
  assert.match(flatten(statusesWhenClosed[0]).join(' '), /Looking for agent CLIs…/)

  // Picking a CLI clears the notice.
  expandMore()
  cliListProps.onPick({ route: 'local-codex-cli' })
  moreButton().props.onClick()
  assert.equal(collect(n => n.props?.role === 'alert' || n.props?.role === 'status').length, 0)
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
  // When all catalog API models require an API key, no usable API model exists yet, so
  // the inline Configure a model button is shown alongside ModelMenu's footer links.
  const configure = button('Configure a model')
  assert.ok(configure)
  assert.match(flatten(concrete).join(' '), /Or pick a model in chat later\./)
  configure.props.onClick()
  assert.equal(openedModels.length, 1)
  assert.equal(openedModels[0]?.keepNewChat, true)

  modelMenuProps.actions.openModels()
  assert.equal(openedModels.length, 2)
  assert.equal(openedModels[1]?.keepNewChat, true)

  modelMenuProps.actions.openSettings('models')
  assert.equal(openedModels.length, 3)
  assert.equal(openedModels[2]?.keepNewChat, true)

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
    initialDraft: { name: 'Recovered', model: 'providerA/m1', effort: 'high' },
  })
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')
  assert.equal(modelMenuProps.bot.effort, 'high')

  // When stashed model falls back to defaultModel, its effort is dropped too.
  render({ models: remaining, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'Recovered', model: 'providerA/m1', effort: 'high' },
  })
  assert.equal(modelMenuProps.bot.model, 'providerB/m1')
  assert.equal(modelMenuProps.bot.effort, undefined)

  // Stale or needsKey API workerModel in routing is dropped while preserving workMode: 'router'.
  render({ models: remaining, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'RouterBot', moreOpen: true, routing: { workMode: 'router', workerModel: 'providerA/m1' } },
  })
  assert.equal(workerMenuProps.bot.model, undefined)

  render({ models: remaining, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'RouterBot', moreOpen: true, routing: { workMode: 'router', workerModel: 'providerC/m2' } },
  })
  assert.equal(workerMenuProps.bot.model, undefined)

  // Usable API workerModel is preserved.
  render({ models: both, defaultModel: 'providerB/m1' }, {
    inline: true,
    initialDraft: { name: 'RouterBot', moreOpen: true, routing: { workMode: 'router', workerModel: 'providerA/m1' } },
  })
  assert.equal(workerMenuProps.bot.model, 'providerA/m1')
})

test('restored inline drafts clear unavailable agentModel, pickedPreset, and local workerModel once async discovery resolves', async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const runWithEffects = async ({ roster, initialDraft, actions = {}, fetchImpl }) => {
    const localSlots = new Map()
    const effectSlots = new Map()
    const pendingEffects = []
    let path = 'root'
    let i = 0
    let tree = null
    let lastWorkerMenu = null
    const walk = (node, p = 'root') => {
      if (node === null || node === undefined || node === false || node === true) return node
      if (Array.isArray(node)) return node.map((child, idx2) => walk(child, `${p}[${idx2}]`))
      if (typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const prevPath = path
        const prevI = i
        path = `${p}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
        i = 0
        const out = walk(node.type(node.props), path)
        path = prevPath
        i = prevI
        return out
      }
      return { ...node, props: { ...node.props, children: walk(node.props?.children, p) } }
    }
    const draw = () => {
      path = 'root/CreateBot'
      i = 0
      tree = walk(localMod.exports.CreateBot({ roster: { bots: [], rooms: [], prefs: {}, ...roster }, actions, onBack() {}, onCreated() {}, inline: true, initialDraft }), path)
      while (pendingEffects.length > 0) {
        const run = pendingEffects.shift()
        run()
      }
    }
    const localReact = {
      createElement: (type, p, ...children) => {
        if (typeof type === 'function' && type.name === 'ModelMenu' && p.bot.id === 'worker-model') lastWorkerMenu = p
        return { type, props: { ...p, children } }
      },
      Fragment: 'fragment',
      useCallback: (fn, deps) => {
        const key = `${path}#${i++}`
        const prev = localSlots.get(key)
        if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
        localSlots.set(key, { deps, value: fn })
        return fn
      },
      useId: () => 'bt-id-async',
      useMemo: (make, deps) => {
        const key = `${path}#${i++}`
        const prev = localSlots.get(key)
        if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
        const value = make()
        localSlots.set(key, { deps, value })
        return value
      },
      useEffect: (fn, deps) => {
        const key = `${path}#${i++}`
        const prev = effectSlots.get(key)
        const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps) || deps.length !== prev.deps.length || deps.some((v, k) => !Object.is(v, prev.deps[k]))
        if (changed) {
          effectSlots.set(key, { deps, cleanup: prev?.cleanup })
          pendingEffects.push(() => {
            prev?.cleanup?.()
            const cleanup = fn()
            effectSlots.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
          })
        }
      },
      useLayoutEffect: fn => { fn() },
      useState: (init) => {
        const key = `${path}#${i++}`
        if (!localSlots.has(key)) localSlots.set(key, typeof init === 'function' ? init() : init)
        return [localSlots.get(key), (value) => {
          const prev = localSlots.get(key)
          const next = typeof value === 'function' ? value(prev) : value
          if (Object.is(next, prev)) return
          localSlots.set(key, next)
          draw()
        }]
      },
      useRef: (current) => {
        const key = `${path}#${i++}`
        if (!localSlots.has(key)) localSlots.set(key, { current })
        return localSlots.get(key)
      },
    }
    const localMod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: localMod, exports: localMod.exports, btoa, atob, TextEncoder, fetch: fetchImpl,
      setTimeout, clearTimeout,
      document: dom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      require: name => (name === 'react' ? localReact : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    draw()
    await flush()
    await flush()
    const find = (match) => {
      const out = []
      const visit = (node) => {
        if (node === null || node === undefined || node === false || node === true) return
        if (Array.isArray(node)) { node.forEach(visit); return }
        if (typeof node !== 'object') return
        if (match(node)) out.push(node)
        visit(node.props?.children)
      }
      visit(tree)
      return out
    }
    return {
      button: text => find(n => n.type === 'button' && flatten(n).join('') === text)[0],
      alerts: () => find(n => n.props?.role === 'alert').map(n => flatten(n).join(' ')),
      workerModel: () => lastWorkerMenu?.bot?.model,
    }
  }

  // 1. Deleted custom local agent falls back to '' once local-agents resolves -> Create disabled + collapsed alert.
  const deletedAgentView = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'LocalBot', mode: 'local', agentModel: 'local-acp-gone/default', agentEffort: 'high', moreOpen: false },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [{ route: 'local-codex-cli', name: 'Codex' }], profiles: [], custom: [] } }) }),
  })
  assert.equal(deletedAgentView.button('Create').props.disabled, true)
  assert.match(deletedAgentView.alerts().join(' '), /Select a local agent in More options\./)

  // 2. Failed local-agents scan does NOT silently clear an already-selected agentModel or local workerModel.
  const createdAfterFailedScan = []
  const failedScanPreservesAgent = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'LocalBot', mode: 'local', agentModel: 'local-acp-live/default', agentEffort: 'high', moreOpen: false },
    actions: { createBot: async payload => { createdAfterFailedScan.push(payload); return { id: 'b-fail-agent' } } },
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(failedScanPreservesAgent.button('Create').props.disabled, false)
  failedScanPreservesAgent.button('Create').props.onClick()
  await flush()
  assert.equal(createdAfterFailedScan.length, 1)
  assert.equal(createdAfterFailedScan[0].model, 'local-acp-live/default')
  assert.equal(createdAfterFailedScan[0].effort, 'high')

  const failedScanPreservesWorker = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'RouterBot', mode: 'model', moreOpen: true, routing: { workMode: 'router', workerModel: 'local-acp-live/default' } },
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(failedScanPreservesWorker.workerModel(), 'local-acp-live/default')

  // When no agentModel is selected, a failed scan disables Create and reports scan failure instead of empty CLIs.
  const failedScanEmpty = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'LocalBot', mode: 'local', agentModel: '', moreOpen: false },
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(failedScanEmpty.button('Create').props.disabled, true)
  assert.match(failedScanEmpty.alerts().join(' '), /Could not load local agents\./)
  assert.doesNotMatch(failedScanEmpty.alerts().join(' '), /No agent CLIs found/)

  // When a scan succeeds with zero CLIs and no agentModel is selected, Create stays disabled and reports No agent CLIs found.
  const emptyScanSuccess = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'LocalBot', mode: 'local', agentModel: '', moreOpen: false },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) }),
  })
  assert.equal(emptyScanSuccess.button('Create').props.disabled, true)
  assert.match(emptyScanSuccess.alerts().join(' '), /No agent CLIs found/)

  // 3. Existing custom local agent stays enabled and submits its route.
  const createdLocal = []
  const liveAgentView = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'LiveLocal', mode: 'local', agentModel: 'local-acp-live/default', moreOpen: false },
    actions: { createBot: async payload => { createdLocal.push(payload); return { id: 'b1' } } },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [{ route: 'local-acp-live', name: 'My ACP', available: true }] } }) }),
  })
  assert.equal(liveAgentView.button('Create').props.disabled, false)
  liveAgentView.button('Create').props.onClick()
  await flush()
  assert.equal(createdLocal.length, 1)
  assert.equal(createdLocal[0].model, 'local-acp-live/default')

  // 4. Missing or broken pickedPreset falls back to undefined (omitted from payload) once presets load,
  // and deleted local routing.workerModel is dropped from the payload while workMode: 'router' stays.
  const createdRouter = []
  const stalePresetAndWorker = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: {
      name: 'RouterDraft',
      mode: 'model',
      moreOpen: true,
      pickedPreset: 'deleted-preset',
      routing: { workMode: 'router', workerModel: 'local-acp-gone/default' },
    },
    actions: {
      presets: async () => ({ presets: [{ id: 'standard' }, { id: 'broken-one', broken: 'missing tool' }] }),
      createBot: async payload => { createdRouter.push(payload); return { id: 'b2' } },
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) }),
  })
  assert.equal(stalePresetAndWorker.workerModel(), undefined)
  stalePresetAndWorker.button('Create').props.onClick()
  await flush()
  assert.equal(createdRouter.length, 1)
  assert.equal('agentPreset' in createdRouter[0], false)
  assert.equal(createdRouter[0].workMode, 'router')
  assert.equal('workerModel' in createdRouter[0], false)

  // 5. Broken pickedPreset also falls back to undefined once presets load.
  const createdBrokenPreset = []
  const brokenPresetView = await runWithEffects({
    roster: { models: MODELS },
    initialDraft: { name: 'BrokenPresetDraft', mode: 'model', pickedPreset: 'broken-one' },
    actions: {
      presets: async () => ({ presets: [{ id: 'standard' }, { id: 'broken-one', broken: 'missing tool' }] }),
      createBot: async payload => { createdBrokenPreset.push(payload); return { id: 'b3' } },
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) }),
  })
  brokenPresetView.button('Create').props.onClick()
  await flush()
  assert.equal(createdBrokenPreset.length, 1)
  assert.equal('agentPreset' in createdBrokenPreset[0], false)
})

test('CreateBot inherits prefs.defaultWorkMode, allows explicit Direct override, and never sends workMode for Local agents', async () => {
  const created = []
  render({ models: MODELS, prefs: { defaultWorkMode: 'router' } })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new' } }, agentModels() {} }
  rerender()
  expandMore()
  assert.equal(button('Router').props['aria-pressed'], true)
  assert.equal(button('Work directly').props['aria-pressed'], false)

  // Leaving Work mode untouched omits workMode so host buildBot inherits prefs.defaultWorkMode cleanly.
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal('workMode' in created[0], false)

  // Picking a custom Worker model while inheriting Router sends explicit workMode + workerModel.
  render({ models: MODELS, prefs: { defaultWorkMode: 'router' } })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new1b' } }, agentModels() {} }
  rerender()
  expandMore()
  workerMenuProps.onStageEngineSwitch({ target: 'local-codex-cli/default' })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 2)
  assert.equal(created[1].workMode, 'router')
  assert.equal(created[1].workerModel, 'local-codex-cli/default')

  // Overriding back to Work directly sends explicit workMode: 'direct' and drops any staged workerModel.
  render({ models: MODELS, prefs: { defaultWorkMode: 'router' } })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new2' } }, agentModels() {} }
  rerender()
  expandMore()
  workerMenuProps.onStageEngineSwitch({ target: 'local-codex-cli/default' })
  button('Work directly').props.onClick()
  assert.equal(button('Work directly').props['aria-pressed'], true)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 3)
  assert.equal(created[2].workMode, 'direct')
  assert.equal('workerModel' in created[2], false)

  // Switching to Local agent omits workMode even when global default is router.
  render({ models: MODELS, prefs: { defaultWorkMode: 'router' } })
  props.actions = { createBot: async payload => { created.push(payload); return { id: 'new3' } }, agentModels() {} }
  rerender()
  expandMore()
  button('Local agent').props.onClick()
  cliListProps.onPick({ route: 'local-codex-cli' })
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 4)
  assert.equal('workMode' in created[3], false)
})

test('kept-alive overlay CreateBot invalidates deleted or newly needsKey API model and effort while preserving explicit needsKey picks', async () => {
  const providerA = { ref: 'providerA/m1', provider: 'providerA', providerName: 'Provider A' }
  const providerB = { ref: 'providerB/m2', provider: 'providerB', providerName: 'Provider B' }
  const providerCNeedsKey = { ref: 'providerC/m3', provider: 'providerC', providerName: 'Provider C', needsKey: true }

  // 1. Provider A is removed and Provider B is added while CreateBot stays mounted:
  // activeModel switches to providerB/m2 and stale effort is cleared before Create submits.
  const created1 = []
  render({ models: [providerA] }, { actions: { openModels() {}, createBot: async payload => { created1.push(payload); return { id: 'b1' } } } })
  modelMenuProps.onPickEffort('high')
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')
  assert.equal(modelMenuProps.bot.effort, 'high')

  props.roster = { ...props.roster, models: [providerB] }
  rerender()
  assert.equal(modelMenuProps.bot.model, 'providerB/m2')
  assert.equal(modelMenuProps.bot.effort, undefined)
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created1.length, 1)
  assert.equal(created1[0].model, 'providerB/m2')
  assert.equal('effort' in created1[0], false)

  // 2. Provider A's API key is cleared (needsKey: true) with no other usable models:
  // activeModel and effort reset, Configure a model appears, and Create omits model/effort.
  const created2 = []
  render({ models: [providerA] }, { actions: { openModels() {}, createBot: async payload => { created2.push(payload); return { id: 'b2' } } } })
  modelMenuProps.onPickEffort('low')
  props.roster = { ...props.roster, models: [{ ...providerA, needsKey: true }] }
  rerender()
  assert.equal(modelMenuProps.bot.model, undefined)
  assert.equal(modelMenuProps.bot.effort, undefined)
  assert.ok(button('Configure a model'))
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created2.length, 1)
  assert.equal('model' in created2[0], false)
  assert.equal('effort' in created2[0], false)

  // 3. Explicitly picking a needsKey model is preserved across re-renders until it is removed.
  render({ models: [providerA, providerCNeedsKey] }, { actions: { openModels() {} } })
  modelMenuProps.onPick('providerC/m3')
  assert.equal(modelMenuProps.bot.model, 'providerC/m3')
  // Deleting providerC resets back to defaultModel (providerA/m1).
  props.roster = { ...props.roster, models: [providerA] }
  rerender()
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')

  // 4. Starting with empty catalog -> configuring Provider B -> picking effort -> deleting Provider B clears effort too.
  render({ models: [] }, { actions: { openModels() {} } })
  props.roster = { ...props.roster, models: [providerB] }
  rerender()
  modelMenuProps.onPickEffort('high')
  assert.equal(modelMenuProps.bot.model, 'providerB/m2')
  assert.equal(modelMenuProps.bot.effort, 'high')
  props.roster = { ...props.roster, models: [] }
  rerender()
  assert.equal(modelMenuProps.bot.model, undefined)
  assert.equal(modelMenuProps.bot.effort, undefined)
  assert.ok(button('Configure a model'))

  // 5. Router mode: explicitly picking a needsKey API workerModel stays selected until removed,
  // while a previously usable workerModel whose key is later cleared resets to Same as Bot.
  const createdWorker = []
  render({ models: [providerA, providerCNeedsKey] }, {
    actions: { openModels() {}, createBot: async payload => { createdWorker.push(payload); return { id: 'b-wk' } } },
  })
  expandMore()
  button('Router').props.onClick()
  workerMenuProps.onPick('providerC/m3')
  assert.equal(workerMenuProps.bot.model, 'providerC/m3')
  button('Create').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(createdWorker.length, 1)
  assert.equal(createdWorker[0].workMode, 'router')
  assert.equal(createdWorker[0].workerModel, 'providerC/m3')

  // Removing providerC clears the explicitly picked needsKey workerModel.
  props.roster = { ...props.roster, models: [providerA] }
  rerender()
  assert.equal(workerMenuProps.bot.model, undefined)

  // Picking a usable workerModel and then clearing its key resets workerModel.
  render({ models: [providerA, providerB] }, { actions: { openModels() {} } })
  expandMore()
  button('Router').props.onClick()
  workerMenuProps.onPick('providerB/m2')
  assert.equal(workerMenuProps.bot.model, 'providerB/m2')
  props.roster = { ...props.roster, models: [providerA, { ...providerB, needsKey: true }] }
  rerender()
  assert.equal(workerMenuProps.bot.model, undefined)
})

test('inline CreateBot draft round-trip preserves explicitly picked needsKey model and workerModel', () => {
  const providerA = { ref: 'providerA/m1', provider: 'providerA', providerName: 'Provider A' }
  const providerCNeedsKey = { ref: 'providerC/m3', provider: 'providerC', providerName: 'Provider C', needsKey: true }
  let stashedDraft = null

  render({ models: [providerA, providerCNeedsKey] }, {
    inline: true,
    actions: { openModels() {} },
    onDraftChange: (draft) => { stashedDraft = draft },
  })
  modelMenuProps.onPick('providerC/m3')
  expandMore()
  button('Router').props.onClick()
  workerMenuProps.onPick('providerC/m3')
  assert.equal(modelMenuProps.bot.model, 'providerC/m3')
  assert.equal(workerMenuProps.bot.model, 'providerC/m3')

  // Leave to Models via ModelMenu footer, capturing the inline draft snapshot.
  modelMenuProps.actions.openModels()
  assert.equal(stashedDraft?.model, 'providerC/m3')
  assert.equal(stashedDraft?.modelPickedNeedsKey, true)
  assert.equal(stashedDraft?.routing?.workerModel, 'providerC/m3')
  assert.equal(stashedDraft?.workerModelPickedNeedsKey, true)

  // Returning without adding the key preserves both explicit needsKey selections.
  render({ models: [providerA, providerCNeedsKey] }, {
    inline: true,
    initialDraft: stashedDraft,
    actions: { openModels() {} },
  })
  assert.equal(modelMenuProps.bot.model, 'providerC/m3')
  assert.equal(workerMenuProps.bot.model, 'providerC/m3')

  // Returning after deleting providerC falls back cleanly.
  render({ models: [providerA] }, {
    inline: true,
    initialDraft: stashedDraft,
    actions: { openModels() {} },
  })
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')
  assert.equal(workerMenuProps.bot.model, undefined)

  // Returning after adding the key keeps providerC/m3 and clears the needsKey override so a later key removal invalidates.
  render({ models: [providerA, { ...providerCNeedsKey, needsKey: false }] }, {
    inline: true,
    initialDraft: stashedDraft,
    actions: { openModels() {} },
  })
  assert.equal(modelMenuProps.bot.model, 'providerC/m3')
  assert.equal(workerMenuProps.bot.model, 'providerC/m3')
  props.roster = { ...props.roster, models: [providerA, providerCNeedsKey] }
  rerender()
  assert.equal(modelMenuProps.bot.model, 'providerA/m1')
  assert.equal(workerMenuProps.bot.model, undefined)
})

test('local-agents Refresh after scan failure preserves selected route while in flight, and mergeLocalAgents routes stay valid in Router mode', async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const runAsync = async ({ roster, initialDraft, actions = {}, fetchImpl }) => {
    const localSlots = new Map()
    const effectSlots = new Map()
    const pendingEffects = []
    let path = 'root'
    let i = 0
    let tree = null
    let lastWorkerMenu = null
    const walk = (node, p = 'root') => {
      if (node === null || node === undefined || node === false || node === true) return node
      if (Array.isArray(node)) return node.map((child, idx2) => walk(child, `${p}[${idx2}]`))
      if (typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const prevPath = path
        const prevI = i
        path = `${p}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
        i = 0
        const out = walk(node.type(node.props), path)
        path = prevPath
        i = prevI
        return out
      }
      return { ...node, props: { ...node.props, children: walk(node.props?.children, p) } }
    }
    const draw = () => {
      path = 'root/CreateBot'
      i = 0
      tree = walk(localMod.exports.CreateBot({ roster: { bots: [], rooms: [], prefs: {}, ...roster }, actions, onBack() {}, onCreated() {}, inline: true, initialDraft }), path)
      while (pendingEffects.length > 0) {
        const run = pendingEffects.shift()
        run()
      }
    }
    const localReact = {
      createElement: (type, p, ...children) => {
        if (typeof type === 'function' && type.name === 'ModelMenu' && p.bot.id === 'worker-model') lastWorkerMenu = p
        return { type, props: { ...p, children } }
      },
      Fragment: 'fragment',
      useCallback: (fn, deps) => {
        const key = `${path}#${i++}`
        const prev = localSlots.get(key)
        if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
        localSlots.set(key, { deps, value: fn })
        return fn
      },
      useId: () => 'bt-id-refresh',
      useMemo: (make, deps) => {
        const key = `${path}#${i++}`
        const prev = localSlots.get(key)
        if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
        const value = make()
        localSlots.set(key, { deps, value })
        return value
      },
      useEffect: (fn, deps) => {
        const key = `${path}#${i++}`
        const prev = effectSlots.get(key)
        const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps) || deps.length !== prev.deps.length || deps.some((v, k) => !Object.is(v, prev.deps[k]))
        if (changed) {
          effectSlots.set(key, { deps, cleanup: prev?.cleanup })
          pendingEffects.push(() => {
            prev?.cleanup?.()
            const cleanup = fn()
            effectSlots.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
          })
        }
      },
      useLayoutEffect: fn => { fn() },
      useState: (init) => {
        const key = `${path}#${i++}`
        if (!localSlots.has(key)) localSlots.set(key, typeof init === 'function' ? init() : init)
        return [localSlots.get(key), (value) => {
          const prev = localSlots.get(key)
          const next = typeof value === 'function' ? value(prev) : value
          if (Object.is(next, prev)) return
          localSlots.set(key, next)
          draw()
        }]
      },
      useRef: (current) => {
        const key = `${path}#${i++}`
        if (!localSlots.has(key)) localSlots.set(key, { current })
        return localSlots.get(key)
      },
    }
    const localMod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: localMod, exports: localMod.exports, btoa, atob, TextEncoder, fetch: fetchImpl,
      setTimeout, clearTimeout,
      document: dom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      require: name => (name === 'react' ? localReact : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    draw()
    await flush()
    await flush()
    const find = (match) => {
      const out = []
      const visit = (node) => {
        if (node === null || node === undefined || node === false || node === true) return
        if (Array.isArray(node)) { node.forEach(visit); return }
        if (typeof node !== 'object') return
        if (match(node)) out.push(node)
        visit(node.props?.children)
      }
      visit(tree)
      return out
    }
    return {
      button: text => find(n => n.type === 'button' && flatten(n).join('') === text)[0],
      workerMenu: () => lastWorkerMenu,
    }
  }

  // 1. After an initial scan failure, clicking Refresh must NOT clear the preserved agentModel while scanning is in flight.
  let resolveRefresh
  let calls = 0
  const created = []
  const view = await runAsync({
    roster: { models: MODELS },
    initialDraft: { name: 'RetryBot', mode: 'local', agentModel: 'local-acp-live/default', agentEffort: 'high', moreOpen: true },
    actions: { createBot: async payload => { created.push(payload); return { id: 'b-retry' } } },
    fetchImpl: () => {
      calls += 1
      if (calls === 1) return Promise.reject(new Error('offline'))
      return new Promise((resolve) => { resolveRefresh = resolve })
    },
  })
  assert.equal(view.button('Create').props.disabled, false)
  // Trigger Refresh in CliList — request stays pending.
  view.button('Refresh').props.onClick()
  await flush()
  assert.equal(calls, 2)
  assert.equal(view.button('Create').props.disabled, false)
  // Resolve Refresh with the live agent — selection and effort stay intact and submit cleanly.
  resolveRefresh({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [{ route: 'local-acp-live', name: 'Live ACP', available: true }] } }) })
  await flush()
  await flush()
  assert.equal(view.button('Create').props.disabled, false)
  view.button('Create').props.onClick()
  await flush()
  assert.equal(created.length, 1)
  assert.equal(created[0].model, 'local-acp-live/default')
  assert.equal(created[0].effort, 'high')

  // 2. Router mode: a local workerModel present in roster.models (from mergeLocalAgents) stays selected
  // even when local-agents returns an empty list.
  const createdMerged = []
  const mergedView = await runAsync({
    roster: {
      models: [
        ...MODELS,
        { ref: 'local-codex-cli/default', id: 'default', name: 'CLI default', provider: 'local-codex-cli', providerName: 'Codex' },
      ],
    },
    initialDraft: { name: 'MergedWorkerBot', mode: 'model', moreOpen: true, routing: { workMode: 'router' } },
    actions: { createBot: async payload => { createdMerged.push(payload); return { id: 'b-merged' } } },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) }),
  })
  mergedView.workerMenu().onStageEngineSwitch({ target: 'local-codex-cli/default' })
  await flush()
  await flush()
  assert.equal(mergedView.workerMenu().bot.model, 'local-codex-cli/default')
  mergedView.button('Create').props.onClick()
  await flush()
  assert.equal(createdMerged.length, 1)
  assert.equal(createdMerged[0].workMode, 'router')
  assert.equal(createdMerged[0].workerModel, 'local-codex-cli/default')
})

test('stale useLocalAgents snapshot does not clear freshly picked local workerModel when wanted re-activates or changes route', async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const localSlots = new Map()
  const effectSlots = new Map()
  const pendingEffects = []
  let path = 'root'
  let i = 0
  let tree = null
  let lastWorkerMenu = null
  let flushingEffects = false
  let needsRedraw = false
  const created = []
  let scanCount = 0
  const pendingScans = []

  const walk = (node, p = 'root') => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map((child, idx2) => walk(child, `${p}[${idx2}]`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevI = i
      path = `${p}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      i = 0
      const out = walk(node.type(node.props), path)
      path = prevPath
      i = prevI
      return out
    }
    return { ...node, props: { ...node.props, children: walk(node.props?.children, p) } }
  }
  // Faithful React commit ordering: all effects from a render run against that
  // render's closed-over values before any state updates they enqueue re-render.
  const draw = () => {
    if (flushingEffects) {
      needsRedraw = true
      return
    }
    do {
      needsRedraw = false
      path = 'root/CreateBot'
      i = 0
      tree = walk(localMod.exports.CreateBot({
        roster: { bots: [], rooms: [], prefs: {}, models: MODELS },
        actions: { createBot: async payload => { created.push(payload); return { id: `b-${created.length}` } } },
        onBack() {},
        onCreated() {},
        inline: true,
        initialDraft: { name: 'RaceBot', mode: 'local', moreOpen: true },
      }), path)
      flushingEffects = true
      const batch = pendingEffects.splice(0, pendingEffects.length)
      for (const run of batch) run()
      flushingEffects = false
    } while (needsRedraw)
  }
  const localReact = {
    createElement: (type, p, ...children) => {
      if (typeof type === 'function' && type.name === 'ModelMenu' && p.bot.id === 'worker-model') lastWorkerMenu = p
      return { type, props: { ...p, children } }
    },
    Fragment: 'fragment',
    useCallback: (fn, deps) => {
      const key = `${path}#${i++}`
      const prev = localSlots.get(key)
      if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
      localSlots.set(key, { deps, value: fn })
      return fn
    },
    useId: () => 'bt-id-race',
    useMemo: (make, deps) => {
      const key = `${path}#${i++}`
      const prev = localSlots.get(key)
      if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
      const value = make()
      localSlots.set(key, { deps, value })
      return value
    },
    useEffect: (fn, deps) => {
      const key = `${path}#${i++}`
      const prev = effectSlots.get(key)
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps) || deps.length !== prev.deps.length || deps.some((v, k) => !Object.is(v, prev.deps[k]))
      if (changed) {
        effectSlots.set(key, { deps, cleanup: prev?.cleanup })
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effectSlots.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
        })
      }
    },
    useLayoutEffect: fn => { fn() },
    useState: (init) => {
      const key = `${path}#${i++}`
      if (!localSlots.has(key)) localSlots.set(key, typeof init === 'function' ? init() : init)
      return [localSlots.get(key), (value) => {
        const prev = localSlots.get(key)
        const next = typeof value === 'function' ? value(prev) : value
        if (Object.is(next, prev)) return
        localSlots.set(key, next)
        draw()
      }]
    },
    useRef: (current) => {
      const key = `${path}#${i++}`
      if (!localSlots.has(key)) localSlots.set(key, { current })
      return localSlots.get(key)
    },
  }
  const localMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: localMod, exports: localMod.exports, btoa, atob, TextEncoder,
    fetch: () => {
      scanCount += 1
      return new Promise((resolve) => { pendingScans.push(resolve) })
    },
    setTimeout, clearTimeout,
    document: dom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? localReact : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const find = (match) => {
    const out = []
    const visit = (node) => {
      if (node === null || node === undefined || node === false || node === true) return
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (typeof node !== 'object') return
      if (match(node)) out.push(node)
      visit(node.props?.children)
    }
    visit(tree)
    return out
  }
  const btn = text => find(n => n.type === 'button' && flatten(n).join('') === text)[0]

  // 1. Initial scan in Local agent mode settles with only Claude.
  draw()
  assert.equal(scanCount, 1)
  pendingScans.shift()({ ok: true, json: async () => ({ ok: true, value: { detected: [{ route: 'local-claude', name: 'Claude' }], profiles: [], custom: [] } }) })
  await flush()
  await flush()

  // 2. Switch back to Model API (wanted -> false), enable Router, and pick a newly discovered local CLI.
  btn('Model API').props.onClick()
  btn('Router').props.onClick()
  lastWorkerMenu.onStageEngineSwitch({ target: 'local-codex-cli/default' })
  assert.equal(scanCount, 2)
  // Before the fresh scan resolves, the stale Claude-only snapshot must NOT strip the newly picked workerModel.
  assert.equal(lastWorkerMenu.bot.model, 'local-codex-cli/default')

  // 3. Fresh scan confirms Codex; selection stays intact and submits cleanly.
  pendingScans.shift()({
    ok: true,
    json: async () => ({
      ok: true,
      value: {
        detected: [{ route: 'local-claude', name: 'Claude' }, { route: 'local-codex-cli', name: 'Codex' }],
        profiles: [],
        custom: [],
      },
    }),
  })
  await flush()
  await flush()
  assert.equal(lastWorkerMenu.bot.model, 'local-codex-cli/default')

  // 4. Switching directly to another newly discovered local CLI while Router mode is already active
  // triggers a fresh scan instead of clearing against the previous settled snapshot.
  lastWorkerMenu.onStageEngineSwitch({ target: 'local-acp-new/default' })
  assert.equal(scanCount, 3)
  assert.equal(lastWorkerMenu.bot.model, 'local-acp-new/default')
  pendingScans.shift()({
    ok: true,
    json: async () => ({
      ok: true,
      value: {
        detected: [{ route: 'local-claude', name: 'Claude' }, { route: 'local-codex-cli', name: 'Codex' }],
        profiles: [],
        custom: [{ route: 'local-acp-new', name: 'New ACP', available: true }],
      },
    }),
  })
  await flush()
  await flush()
  assert.equal(lastWorkerMenu.bot.model, 'local-acp-new/default')

  // 5. Picking a local route that is genuinely absent after the fresh scan resolves still clears cleanly.
  lastWorkerMenu.onStageEngineSwitch({ target: 'local-acp-missing/default' })
  assert.equal(scanCount, 4)
  assert.equal(lastWorkerMenu.bot.model, 'local-acp-missing/default')
  pendingScans.shift()({
    ok: true,
    json: async () => ({
      ok: true,
      value: {
        detected: [{ route: 'local-claude', name: 'Claude' }],
        profiles: [],
        custom: [],
      },
    }),
  })
  await flush()
  await flush()
  assert.equal(lastWorkerMenu.bot.model, undefined)
})

test('kept-alive overlay CreateBot re-fetches local agents when modal returns from Settings', async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const localSlots = new Map()
  const effectSlots = new Map()
  const pendingEffects = []
  let path = 'root'
  let i = 0
  let tree = null
  let lastWorkerMenu = null
  let lastCliList = null
  let flushingEffects = false
  let needsRedraw = false
  let currentModal = true
  let scanCount = 0
  const pendingScans = []
  const created = []

  const walk = (node, p = 'root') => {
    if (node === null || node === undefined || node === false || node === true) return node
    if (Array.isArray(node)) return node.map((child, idx2) => walk(child, `${p}[${idx2}]`))
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevI = i
      path = `${p}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      i = 0
      const out = walk(node.type(node.props), path)
      path = prevPath
      i = prevI
      return out
    }
    return { ...node, props: { ...node.props, children: walk(node.props?.children, p) } }
  }
  const draw = () => {
    if (flushingEffects) {
      needsRedraw = true
      return
    }
    do {
      needsRedraw = false
      path = 'root/CreateBot'
      i = 0
      tree = walk(localMod.exports.CreateBot({
        roster: { bots: [], rooms: [], prefs: {}, models: MODELS },
        actions: { createBot: async payload => { created.push(payload); return { id: `b-${created.length}` } }, agentModels() {} },
        onBack() {},
        onCreated() {},
        inline: false,
        modal: currentModal,
      }), path)
      flushingEffects = true
      const batch = pendingEffects.splice(0, pendingEffects.length)
      for (const run of batch) run()
      flushingEffects = false
    } while (needsRedraw)
  }
  const localReact = {
    createElement: (type, p, ...children) => {
      if (typeof type === 'function' && type.name === 'ModelMenu' && p.bot.id === 'worker-model') lastWorkerMenu = p
      if (typeof type === 'function' && type.name === 'CliList') lastCliList = p
      return { type, props: { ...p, children } }
    },
    Fragment: 'fragment',
    useCallback: (fn, deps) => {
      const key = `${path}#${i++}`
      const prev = localSlots.get(key)
      if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
      localSlots.set(key, { deps, value: fn })
      return fn
    },
    useId: () => 'bt-id-modal-return',
    useMemo: (make, deps) => {
      const key = `${path}#${i++}`
      const prev = localSlots.get(key)
      if (prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length && deps.every((v, k) => Object.is(v, prev.deps[k]))) return prev.value
      const value = make()
      localSlots.set(key, { deps, value })
      return value
    },
    useEffect: (fn, deps) => {
      const key = `${path}#${i++}`
      const prev = effectSlots.get(key)
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps) || deps.length !== prev.deps.length || deps.some((v, k) => !Object.is(v, prev.deps[k]))
      if (changed) {
        effectSlots.set(key, { deps, cleanup: prev?.cleanup })
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effectSlots.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
        })
      }
    },
    useLayoutEffect: fn => { fn() },
    useState: (init) => {
      const key = `${path}#${i++}`
      if (!localSlots.has(key)) localSlots.set(key, typeof init === 'function' ? init() : init)
      return [localSlots.get(key), (value) => {
        const prev = localSlots.get(key)
        const next = typeof value === 'function' ? value(prev) : value
        if (Object.is(next, prev)) return
        localSlots.set(key, next)
        draw()
      }]
    },
    useRef: (current) => {
      const key = `${path}#${i++}`
      if (!localSlots.has(key)) localSlots.set(key, { current })
      return localSlots.get(key)
    },
  }
  const localMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: localMod, exports: localMod.exports, btoa, atob, TextEncoder,
    fetch: () => {
      scanCount += 1
      return new Promise((resolve) => { pendingScans.push(resolve) })
    },
    setTimeout, clearTimeout,
    document: dom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? localReact : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const find = (match) => {
    const out = []
    const visit = (node) => {
      if (node === null || node === undefined || node === false || node === true) return
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (typeof node !== 'object') return
      if (match(node)) out.push(node)
      visit(node.props?.children)
    }
    visit(tree)
    return out
  }
  const btn = text => find(n => n.type === 'button' && flatten(n).join('') === text)[0]
  const moreToggle = () => find(n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-create-more-toggle'))[0]

  // 1. In Model API mode without local workerModel, toggling modal false -> true does NOT fetch local-agents.
  draw()
  assert.equal(scanCount, 0)
  currentModal = false
  draw()
  currentModal = true
  draw()
  assert.equal(scanCount, 0)

  // 2. Switch to Local agent; initial scan returns zero CLIs.
  moreToggle().props.onClick()
  btn('Local agent').props.onClick()
  assert.equal(scanCount, 1)
  pendingScans.shift()({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) })
  await flush()
  await flush()
  assert.equal(lastCliList.agents.length, 0)
  assert.equal(btn('Create').props.disabled, true)

  // 3. Open Settings -> Local agents (modal: false), add a custom CLI, close Settings (modal: true).
  currentModal = false
  draw()
  assert.equal(scanCount, 1)
  currentModal = true
  draw()
  assert.equal(scanCount, 2)
  assert.equal(lastCliList.scanning, true)
  pendingScans.shift()({
    ok: true,
    json: async () => ({
      ok: true,
      value: { detected: [], profiles: [], custom: [{ route: 'local-acp-custom', name: 'Custom ACP', available: true }] },
    }),
  })
  await flush()
  await flush()
  assert.equal(lastCliList.scanning, false)
  assert.deepEqual([...lastCliList.agents.map(a => a.route)], ['local-acp-custom'])

  // Pick the newly added custom CLI -> Create becomes enabled.
  lastCliList.onPick({ route: 'local-acp-custom' })
  assert.equal(btn('Create').props.disabled, false)

  // 4. Open Settings -> Local agents again, delete/disable the selected custom CLI, close Settings.
  currentModal = false
  draw()
  currentModal = true
  draw()
  assert.equal(scanCount, 3)
  pendingScans.shift()({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) })
  await flush()
  await flush()
  assert.equal(btn('Create').props.disabled, true)
  assert.equal(lastCliList.selected, '')

  // 5. Switch to Model API + Router mode with a custom local workerModel, then delete it in Settings.
  btn('Model API').props.onClick()
  btn('Router').props.onClick()
  lastWorkerMenu.onStageEngineSwitch({ target: 'local-acp-worker/default' })
  assert.equal(scanCount, 4)
  pendingScans.shift()({
    ok: true,
    json: async () => ({
      ok: true,
      value: { detected: [], profiles: [], custom: [{ route: 'local-acp-worker', name: 'Worker ACP', available: true }] },
    }),
  })
  await flush()
  await flush()
  assert.equal(lastWorkerMenu.bot.model, 'local-acp-worker/default')

  currentModal = false
  draw()
  currentModal = true
  draw()
  assert.equal(scanCount, 5)
  pendingScans.shift()({ ok: true, json: async () => ({ ok: true, value: { detected: [], profiles: [], custom: [] } }) })
  await flush()
  await flush()
  assert.equal(lastWorkerMenu.bot.model, undefined)
  btn('Create').props.onClick()
  await flush()
  assert.equal(created.length, 1)
  assert.equal('workerModel' in created[0], false)
})
