import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/capability-settings.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [initial, () => {}], useEffect() {}, useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, useRef: current => ({ current }), useId: () => 'id-1', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, require: () => react,
  setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer),
})
const { BotCapabilitiesCard, CapabilitiesPage } = module.exports
const Card = () => {}
const items = [{ name: 'echo', kind: 'mcp' }, { name: 'guide', kind: 'skill' }, { name: 'bundle', kind: 'pack' }]
const walk = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
  ? node.flatMap(walk) : [node, ...walk(node.props?.children)]
const textOf = node => typeof node === 'string' ? node : Array.isArray(node)
  ? node.map(textOf).join('') : textOf(node?.props?.children ?? '')
const render = (bot = {}, extra = {}) => BotCapabilitiesCard({
  bot: { id: 'writer', ...bot }, roster: { capabilities: items }, Card,
  actions: { setBotCapability() {} }, run: promise => promise, ...extra,
})
const groups = tree => walk(tree).filter(node => node.type?.name === 'Segmented')

test('each capability kind renders Always on, In catalog and Off from the saved Bot lists', () => {
  for (const item of items) {
    for (const [mode, fields] of [['always', { capabilities: [item.name] }], ['catalog', { packs: [item.name] }], ['off', {}]]) {
      const group = groups(render(fields)).find(node => node.props.label === item.name)
      assert.equal(group.props.value, mode)
      assert.deepEqual(Array.from(group.props.children, textOf), ['Always on', 'In catalog', 'Off'])
      assert.deepEqual(Array.from(group.props.children, node => node.props['aria-pressed']), ['always', 'catalog', 'off'].map(value => value === mode))
    }
  }
})

test('Shared capabilities hides Edit and Delete only for built-in rows', () => {
  const builtin = { name: 'built-in-guide', kind: 'skill', builtin: true }
  const builtinPack = { name: 'built-in-pack', kind: 'pack', items: [builtin.name], builtin: true }
  const savedPack = { name: 'saved-pack', kind: 'pack', items: [builtin.name] }
  const guide = items[1]
  const tree = CapabilitiesPage({ roster: { capabilities: [builtin, builtinPack, savedPack, guide] } })
  const rows = walk(tree).filter(node => node.props.item)
  for (const item of [builtin, builtinPack, savedPack, guide]) {
    const row = rows.find(node => node.props.item === item)
    const labels = walk(row.type(row.props)).filter(node => node.type === 'button').map(textOf)
    assert.deepEqual(labels, item.builtin ? [] : ['Edit', 'Delete'], item.name)
  }
})

test('the Bot picker omits Always on for built-ins and for packs with a built-in member', () => {
  const builtin = { name: 'built-in-guide', kind: 'skill', builtin: true }
  const builtinPack = { name: 'built-in-pack', kind: 'pack', items: [], builtin: true }
  const savedPack = { name: 'saved-pack', kind: 'pack', items: ['guide', builtin.name] }
  const roster = { capabilities: [...items, builtin, builtinPack, savedPack] }
  const options = (tree, name) => Array.from(groups(tree).find(node => node.props.label === name).props.children, textOf)
  const tree = render({}, { roster })
  for (const item of [builtin, builtinPack, savedPack]) {
    assert.deepEqual(options(tree, item.name), ['In catalog', 'Off'], item.name)
  }
  const shadowed = { capabilities: roster.capabilities.map(item => item === builtin ? { ...item, builtin: false } : item) }
  assert.deepEqual(options(render({}, { roster: shadowed }), savedPack.name), ['Always on', 'In catalog', 'Off'])
})

test('a capability choice changes only that Bot and item, and reselecting the current mode does nothing', async () => {
  const calls = []
  const pending = []
  const tree = render({ capabilities: ['echo'], packs: ['guide'] }, {
    actions: { setBotCapability: (...args) => calls.push(args) },
    run: promise => { pending.push(promise); return promise },
  })
  const group = groups(tree).find(node => node.props.label === 'echo')
  for (const button of group.props.children) button.props.onClick()
  await Promise.all(pending)
  assert.deepEqual(calls, [['writer', 'echo', true, 'catalog'], ['writer', 'echo', false, 'always']])
  const off = groups(render({}, { actions: { setBotCapability: (...args) => calls.push(args) } })).find(node => node.props.label === 'echo')
  off.props.children[0].props.onClick()
  assert.deepEqual(calls.at(-1), ['writer', 'echo', true, 'always'])
})

function deferredRow(initial = {}, library = items) {
  const refs = []
  const calls = []
  const saves = []
  const errors = []
  let bot = initial
  const tree = () => {
    const original = react.useRef
    let slot = 0
    react.useRef = value => { const index = slot++; return refs[index] ??= { current: value } }
    try {
      return render(bot, {
        roster: { capabilities: library },
        actions: { setBotCapability: (id, name, attached, mode) => {
          calls.push([id, name, attached, mode])
          const gate = Promise.withResolvers()
          saves.push(gate)
          return gate.promise.then(() => {
            bot = {
              ...bot,
              capabilities: [...(bot.capabilities ?? []).filter(value => value !== name), ...(attached && mode === 'always' ? [name] : [])],
              packs: [...(bot.packs ?? []).filter(value => value !== name), ...(attached && mode === 'catalog' ? [name] : [])],
            }
          })
        } },
        run: promise => promise.catch(error => errors.push(error)),
      })
    } finally { react.useRef = original }
  }
  const group = (name = 'echo') => groups(tree()).find(node => node.props.label === name)
  return {
    calls, errors,
    text: () => textOf(tree()),
    mode: name => group(name).props.value,
    click: (label, name) => group(name).props.children.find(button => textOf(button) === label).props.onClick(),
    settle: async (index, error) => {
      if (error) saves[index].reject(error)
      else saves[index].resolve()
      await new Promise(resolve => setImmediate(resolve))
    },
  }
}

test('Off → Always on → Off queues detachment while the first save and refresh are pending', async () => {
  const row = deferredRow()
  row.click('Always on')
  assert.equal(row.mode(), 'always')
  row.click('Off')
  assert.equal(row.mode(), 'off')
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'always']])
  await row.settle(0)
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'always'], ['writer', 'echo', false, 'always']])
  assert.equal(row.mode(), 'off')
  await row.settle(1)
  assert.equal(row.mode(), 'off')
})

test('Always on → In catalog → Off sends only the latest queued choice', async () => {
  const row = deferredRow({ capabilities: ['echo'] })
  row.click('In catalog')
  assert.equal(row.mode(), 'catalog')
  row.click('Always on')
  row.click('Off')
  assert.equal(row.mode(), 'off')
  assert.equal(row.calls.length, 1)
  await row.settle(0)
  assert.deepEqual(row.calls, [['writer', 'echo', true, 'catalog'], ['writer', 'echo', false, 'always']])
  await row.settle(1)
  assert.equal(row.mode(), 'off')
})

test('returning to the in-flight choice avoids a redundant queued save', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('In catalog')
  row.click('Always on')
  await row.settle(0)
  assert.equal(row.mode(), 'always')
  assert.equal(row.calls.length, 1)
})

test('a queued save failure restores the latest roster state and reports the error', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('Off')
  await row.settle(0)
  const failure = new Error('Read-only team')
  await row.settle(1, failure)
  assert.equal(row.mode(), 'always')
  assert.deepEqual(row.errors, [failure])
  assert.equal(row.calls.length, 2)
})

test('an initial save failure discards the queued choice and restores the roster', async () => {
  const row = deferredRow()
  row.click('Always on')
  row.click('In catalog')
  const failure = new Error('Read-only team')
  await row.settle(0, failure)
  assert.equal(row.mode(), 'off')
  assert.deepEqual(row.errors, [failure])
  assert.equal(row.calls.length, 1)
})

test('empty libraries omit the card, and old Bot data without packs still renders', () => {
  assert.equal(render({}, { roster: {} }), null)
  assert.ok(groups(render({ capabilities: ['echo'] })).some(node => node.props.label === 'echo' && node.props.value === 'always'))
  assert.ok(textOf(render()).includes('In catalog: the Bot loads this only when it needs it.'))
})

test('Off items show every active pack source without changing or disabling the direct choice', () => {
  const library = [
    ...items,
    { name: 'research-tools', kind: 'pack', items: ['echo', 'guide'] },
    { name: 'writing-tools', kind: 'pack', items: ['guide'] },
    { name: 'unused-tools', kind: 'pack', items: ['guide'] },
  ]
  const calls = []
  const tree = render({ capabilities: ['research-tools'], packs: ['writing-tools'] }, {
    roster: { capabilities: library }, actions: { setBotCapability: (...args) => calls.push(args) },
  })
  const rows = walk(tree).filter(node => node.props?.className === 'bt-set-row bt-bs-row bt-bs-stack')
  const guide = rows.find(node => textOf(node).startsWith('guide'))
  assert.ok(textOf(guide).includes('Off · Always on via research-tools'))
  assert.ok(textOf(guide).includes('Off · In catalog via writing-tools'))
  assert.ok(!textOf(guide).includes('unused-tools'))
  assert.ok(textOf(rows.find(node => textOf(node).startsWith('echo'))).includes('Always on via research-tools'))
  const group = groups(guide)[0]
  assert.equal(group.props.value, 'off')
  assert.ok(group.props.children.every(button => !button.props.disabled))
  group.props.children[1].props.onClick()
  assert.deepEqual(calls, [['writer', 'guide', true, 'catalog']])
})

test('inactive packs and direct attachments do not show inherited Off hints', () => {
  const library = [...items, { name: 'research-tools', kind: 'pack', items: ['echo'] }]
  const extra = { roster: { capabilities: library } }
  assert.ok(!textOf(render({}, extra)).includes('via research-tools'))
  assert.ok(!textOf(render({ capabilities: ['echo', 'research-tools'] }, extra)).includes('via research-tools'))
  const catalog = render({ capabilities: ['research-tools'], packs: ['echo'] }, extra)
  assert.ok(textOf(catalog).includes('Always on via research-tools'))
  assert.ok(!textOf(catalog).includes('Off · Always on via research-tools'))
  assert.equal(groups(catalog).find(node => node.props.label === 'echo').props.value, 'catalog')
  assert.ok(!textOf(render({ packs: ['research-tools', 'echo'] }, extra)).includes('via research-tools'))
})

test('Off → In catalog keeps an Always-on pack source before and after saving', async () => {
  const library = [
    { name: 'writing-guide', kind: 'skill' },
    { name: 'research-tools', kind: 'pack', items: ['writing-guide'] },
  ]
  const row = deferredRow({ capabilities: ['research-tools'] }, library)
  assert.ok(row.text().includes('Off · Always on via research-tools'))
  row.click('In catalog', 'writing-guide')
  assert.equal(row.mode('writing-guide'), 'catalog')
  assert.ok(row.text().includes('Always on via research-tools'))
  assert.ok(!row.text().includes('Off · Always on via research-tools'))
  await row.settle(0)
  assert.equal(row.mode('writing-guide'), 'catalog')
  assert.ok(row.text().includes('Always on via research-tools'))
  assert.deepEqual(row.calls, [['writer', 'writing-guide', true, 'catalog']])
})

test('inherited sources follow pending pack choices immediately and restore on failure', async () => {
  const row = deferredRow({}, [...items, { name: 'research-tools', kind: 'pack', items: ['echo'] }])
  row.click('Always on', 'research-tools')
  assert.ok(row.text().includes('Off · Always on via research-tools'))
  row.click('In catalog', 'research-tools')
  assert.ok(row.text().includes('Off · In catalog via research-tools'))
  assert.ok(!row.text().includes('Always on via research-tools'))
  await row.settle(0, new Error('Read-only team'))
  assert.ok(!row.text().includes('via research-tools'))
})

test('configured local MCPs show library approval guidance separately from connection status', () => {
  const local = { name: 'local-server', kind: 'mcp', transport: 'stdio', approved: false }
  const library = [local, { name: 'research-tools', kind: 'pack', items: [local.name] }]
  const extra = { roster: { capabilities: library, capabilityStatuses: { writer: { [local.name]: { state: 'ready' } } } } }
  for (const bot of [{ packs: [local.name] }, { capabilities: [local.name] }, { capabilities: ['research-tools'] }, { packs: ['research-tools'] }]) {
    const tree = render(bot, extra)
    assert.ok(textOf(tree).includes('Needs approval · Allow it in Shared capabilities.'))
    assert.ok(!textOf(tree).includes('Ready'))
  }
  assert.ok(!textOf(render({}, extra)).includes('Needs approval'))
  for (const item of [{ ...local, approved: true }, { ...local, transport: 'streamable-http' }]) {
    assert.ok(!textOf(render({ packs: [local.name] }, { roster: { capabilities: [item] } })).includes('Needs approval'))
  }
})

test('catalog helper uses plain copy and the standard secondary text color', () => {
  const helper = walk(render()).find(node => textOf(node) === 'In catalog: the Bot loads this only when it needs it.')
  const hint = walk(helper).find(node => node.type === 'span')
  assert.ok(hint.props.className.includes('bt-capability-hint'))
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-set-hint\.bt-capability-hint\{color:var\(--bt-ink-2\)\}/)
})

test('connection status belongs only to always-on items, not inactive catalog entries', () => {
  const tree = render({ capabilities: ['echo'], packs: ['guide'] }, {
    roster: { capabilities: items, capabilityStatuses: { writer: { echo: { state: 'error', error: 'Offline' }, guide: { state: 'ready' } } } },
  })
  assert.ok(textOf(tree).includes('Could not connect: Offline'))
  assert.ok(!textOf(tree).includes('Ready'))
})

test('private and ordinary Bots keep the same user-facing attachment controls', () => {
  for (const fields of [{ private: true }, {}]) {
    const buttons = groups(render(fields)).flatMap(node => node.props.children)
    assert.equal(buttons.length, 9)
    assert.ok(buttons.every(button => !button.props.disabled))
  }
})

test('a refused change goes through the existing error runner without changing the selected mode', async () => {
  const errors = []
  const pending = []
  const failure = new Error('Read-only team')
  const tree = render({ packs: ['echo'] }, {
    actions: { setBotCapability: () => Promise.reject(failure) },
    run: promise => { const result = promise.catch(error => errors.push(error)); pending.push(result); return result },
  })
  const group = groups(tree).find(node => node.props.label === 'echo')
  group.props.children[0].props.onClick()
  await Promise.all(pending)
  assert.deepEqual(errors, [failure])
  assert.equal(group.props.value, 'catalog')
})

test('CapabilitiesPage supports adding and re-importing Skill folder capabilities with immutable actions', async (t) => {
  const states = []
  const savedPayloads = []
  const deletedNames = []
  const directoryItem = { name: 'folder-guide', kind: 'skill', source: 'directory', description: 'Original desc', directory: '/tmp/skills/folder-guide' }
  // Effects run where renderPage renders, so a form that previews on open is exercised.
  let effects = []
  t.after(() => { for (const cleanup of effects) cleanup() })
  const renderPage = (caps = [directoryItem]) => {
    for (const cleanup of effects) cleanup()
    effects = []
    const origUseState = react.useState
    const origUseEffect = react.useEffect
    react.useEffect = effect => {
      const cleanup = effect()
      if (typeof cleanup === 'function') effects.push(cleanup)
    }
    let slot = 0
    react.useState = (initial) => {
      const idx = slot++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    }
    try {
      const renderTree = node => {
        if (!node || typeof node !== 'object') return node
        if (Array.isArray(node)) return node.map(renderTree)
        if (typeof node.type === 'function' && ['CapabilitiesPage', 'CapabilityForm', 'CapabilityRow', 'Field'].includes(node.type.name)) {
          return renderTree(node.type(node.props ?? {}))
        }
        return node.props?.children ? { ...node, props: { ...node.props, children: renderTree(node.props.children) } } : node
      }
      return renderTree(CapabilitiesPage({
        roster: { capabilities: caps },
        actions: {
          previewSkillDirectory: async directory => {
            if (directory === '/tmp/moved') throw new Error('The selected skill folder does not exist.')
            return { name: 'folder-guide', description: 'Preview desc', directory }
          },
          saveCapability: async payload => { savedPayloads.push(payload); return payload },
          deleteCapability: async name => { deletedNames.push(name) },
          folders: async () => ({ folders: [], team: null, picker: 'browse' }),
        },
        run: promise => promise,
      }))
    } finally {
      react.useState = origUseState
      react.useEffect = origUseEffect
    }
  }

  let tree = renderPage()
  const rowButtons = walk(tree).filter(node => node.type === 'button').map(textOf)
  assert.equal(rowButtons.includes('Re-import from folder'), true, 'directory skill row shows Re-import from folder')
  assert.equal(rowButtons.includes('Remove'), true, 'directory skill row shows Remove')
  assert.equal(rowButtons.includes('Edit'), false, 'directory skill row hides text Edit')
  assert.ok(textOf(tree).includes('Skill folder'))

  // Open new capability form via Add capability button.
  walk(tree).find(node => node.type === 'button' && textOf(node).includes('Add capability')).props.onClick()
  tree = renderPage([])
  const selects = () => walk(tree).filter(node => node.props?.options && typeof node.props.onChange === 'function')
  selects()[0].props.onChange('skill')
  tree = renderPage([])
  const sourceSelect = selects().find(node => node.props.options.some(opt => opt.value === 'directory'))
  assert.ok(sourceSelect, 'Skill source selector must use SelectMenu with directory option')
  sourceSelect.props.onChange('directory')
  tree = renderPage([])

  const form = walk(tree).find(node => node.type === 'form')
  assert.equal(walk(form).some(node => node.type === 'textarea'), false, 'directory skill omits free-text instructions textarea')
  const fm = walk(form).find(node => node.type?.name === 'FolderMenu')
  assert.ok(fm, 'form renders FolderMenu for Skill folder selection')
  assert.equal(fm.props.chooseLabel, 'Choose a skill folder')
  await fm.props.onPick('/tmp/new-skill')
  await new Promise(resolve => setImmediate(resolve))

  tree = renderPage([])
  const submitBtn = walk(tree).find(node => node.type === 'button' && node.props.type === 'submit')
  assert.equal(submitBtn.props.disabled, false)
  walk(tree).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual({ ...savedPayloads.at(-1) }, {
    name: 'folder-guide',
    kind: 'skill',
    description: 'Preview desc',
    source: 'directory',
    originalName: undefined,
    directory: '/tmp/new-skill',
  })

  // Re-import opens on the folder already saved, previews it once, and is ready to save.
  states.length = 0
  tree = renderPage([directoryItem])
  walk(tree).find(node => node.type === 'button' && textOf(node) === 'Re-import from folder').props.onClick()
  tree = renderPage([directoryItem])
  await new Promise(resolve => setImmediate(resolve))
  tree = renderPage([directoryItem])
  const reimportSubmit = walk(tree).find(node => node.type === 'button' && node.props.type === 'submit')
  assert.equal(textOf(reimportSubmit), 'Re-import from folder')
  assert.equal(reimportSubmit.props.disabled, false, 'opening a re-import previews its current folder')
  assert.equal(walk(tree).find(node => node.type?.name === 'FolderMenu').props.value, '/tmp/skills/folder-guide', 'the saved folder is shown while previewing')

  // A folder that moved fails the preview, says so, and waits for the picker instead.
  states.length = 0
  const movedItem = { ...directoryItem, directory: '/tmp/moved' }
  tree = renderPage([movedItem])
  walk(tree).find(node => node.type === 'button' && textOf(node) === 'Re-import from folder').props.onClick()
  tree = renderPage([movedItem])
  await new Promise(resolve => setImmediate(resolve))
  tree = renderPage([movedItem])
  assert.equal(walk(tree).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, true, 'a moved folder does not make Save ready')
  assert.ok(textOf(tree).includes('The selected skill folder does not exist.'), 'the preview error is shown')

  // Open the re-import form again on a folder that still exists.
  states.length = 0
  tree = renderPage([directoryItem])
  walk(tree).find(node => node.type === 'button' && textOf(node) === 'Re-import from folder').props.onClick()
  tree = renderPage([directoryItem])
  await new Promise(resolve => setImmediate(resolve))
  tree = renderPage([directoryItem])

  // Pick replacement folder during re-import, verify submit sends originalName + new directory.
  const reimportForm = walk(tree).find(node => node.type === 'form')
  const reimportFm = walk(reimportForm).find(node => node.type?.name === 'FolderMenu')
  assert.ok(reimportFm, 're-import form renders FolderMenu')
  assert.equal(reimportFm.props.chooseLabel, 'Re-import from folder')
  await reimportFm.props.onPick('/tmp/reimported-skill')
  await new Promise(resolve => setImmediate(resolve))
  tree = renderPage([directoryItem])
  assert.equal(walk(tree).find(node => node.type === 'button' && node.props.type === 'submit').props.disabled, false)
  walk(tree).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual({ ...savedPayloads.at(-1) }, {
    name: 'folder-guide',
    kind: 'skill',
    description: 'Preview desc',
    source: 'directory',
    originalName: 'folder-guide',
    directory: '/tmp/reimported-skill',
  })

  // Verify Remove action requires confirm click and deletes folder-guide.
  states.length = 0
  tree = renderPage([directoryItem])
  walk(tree).find(node => node.type === 'button' && textOf(node) === 'Remove').props.onClick()
  tree = renderPage([directoryItem])
  const confirmBtn = walk(tree).find(node => node.type === 'button' && textOf(node) === 'Click again to delete.')
  assert.ok(confirmBtn, 'first Remove click reveals confirm prompt')
  confirmBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...deletedNames], ['folder-guide'])
})

// React keeps one component instance where the element type and key match, so an effect only
// runs again when its dependencies change. This runtime models that: instances are keyed by
// type, position and key, state survives a re-render, and effects run on mount and whenever a
// dependency is not Object.is-equal to the previous one.
// Only the page and the components under test are invoked; widgets such as SelectMenu keep
// their element so tests can read their props without a DOM.
const EXPANDED = new Set(['CapabilitiesPage', 'CapabilityForm', 'CapabilityRow', 'Field'])
const liveRuntime = () => {
  const instances = new Map()
  let current = null
  const useState = (initial) => {
    const instance = current
    const index = instance.slot++
    if (!(index in instance.states)) instance.states[index] = typeof initial === 'function' ? initial() : initial
    return [instance.states[index], next => { instance.states[index] = typeof next === 'function' ? next(instance.states[index]) : next }]
  }
  const useEffect = (effect, deps) => {
    const instance = current
    const index = instance.effectSlot++
    const previous = instance.effects[index]
    const unchanged = previous !== undefined && Array.isArray(deps) && Array.isArray(previous.deps)
      && deps.length === previous.deps.length && deps.every((dep, at) => Object.is(dep, previous.deps[at]))
    if (unchanged) return
    if (previous?.cleanup) previous.cleanup()
    const cleanup = effect()
    instance.effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
  const useRef = (initial) => {
    const instance = current
    const index = instance.refSlot++
    if (!(index in instance.refs)) instance.refs[index] = { current: initial }
    return instance.refs[index]
  }
  const renderNode = (node, path) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, at) => renderNode(child, `${path}/${at}`))
    if (typeof node.type !== 'function' || !EXPANDED.has(node.type.name)) {
      return node.props?.children === undefined ? node : { ...node, props: { ...node.props, children: renderNode(node.props.children, `${path}/${node.type.name ?? String(node.type)}`) } }
    }
    const id = `${node.type.name}|${path}|${node.props?.key ?? ''}`
    const instance = instances.get(id) ?? { states: [], slot: 0, effects: [], effectSlot: 0, refs: [], refSlot: 0 }
    instances.set(id, instance)
    instance.slot = 0
    instance.effectSlot = 0
    instance.refSlot = 0
    const parent = current
    current = instance
    let rendered
    try {
      rendered = node.type(node.props ?? {})
    } finally {
      current = parent
    }
    instance.effects.length = instance.effectSlot
    return renderNode(rendered, path)
  }
  return element => {
    const origUseState = react.useState
    const origUseEffect = react.useEffect
    const origUseRef = react.useRef
    react.useState = useState
    react.useEffect = useEffect
    react.useRef = useRef
    try {
      return renderNode(element, '')
    } finally {
      react.useState = origUseState
      react.useEffect = origUseEffect
      react.useRef = origUseRef
    }
  }
}

const directoryActions = previews => ({
  previewSkillDirectory: async directory => {
    previews.push(directory)
    if (directory === '/tmp/moved') throw new Error('The selected skill folder does not exist.')
    return { name: directory.split('/').at(-1), description: `Preview of ${directory}`, directory }
  },
  saveCapability: async payload => payload,
  deleteCapability: async () => {},
})
const directoryCapability = name => ({ name, kind: 'skill', source: 'directory', description: `${name} desc`, directory: `/tmp/skills/${name}` })
const clickButton = (tree, label) => {
  const button = walk(tree).find(node => node.type === 'button' && textOf(node) === label)
  assert.ok(button, `expected a ${label} button`)
  button.props.onClick()
}
const rowOf = (tree, name) => walk(tree).find(node => node.props?.className === 'bt-connector' && textOf(node).includes(name))
const rowButton = (tree, name, label) => {
  const row = rowOf(tree, name)
  assert.ok(row, `expected a ${name} row`)
  return walk(row).find(node => node.type === 'button' && textOf(node) === label)
}
const submitOf = tree => walk(tree).find(node => node.type === 'button' && node.props.type === 'submit')
const selectOf = (tree, label) => walk(tree).find(node => node.type?.name === 'SelectMenu' && node.props?.['aria-label'] === label)
const folderMenuOf = tree => walk(tree).find(node => node.type?.name === 'FolderMenu')
const settle = () => new Promise(resolve => setImmediate(resolve))

test('a new capability form that turns into a re-import previews the picked folder', async () => {
  const previews = []
  const render = liveRuntime()
  const caps = [directoryCapability('alpha'), { name: 'echo', kind: 'mcp', transport: 'stdio' }]
  const page = () => render({ type: CapabilitiesPage, props: { roster: { capabilities: caps }, actions: directoryActions(previews), run: promise => promise } })
  let tree = page()
  clickButton(tree, 'Add capability')
  tree = page()
  // An unfinished new Skill folder form has no preview, so it cannot be saved yet.
  selectOf(tree, 'Type').props.onChange('skill')
  tree = page()
  selectOf(tree, 'Skill source').props.onChange('directory')
  tree = page()
  assert.equal(submitOf(tree).props.disabled, true, 'a new Skill folder form waits for a folder')
  // The row stays clickable while the add form is open, which switches the same form to a target.
  rowButton(tree, 'alpha', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.equal(textOf(submitOf(tree)), 'Re-import from folder')
  assert.equal(submitOf(tree).props.disabled, false, 'the re-import previews the saved folder')
  assert.equal(folderMenuOf(tree).props.value, '/tmp/skills/alpha')
  assert.deepEqual(previews, ['/tmp/skills/alpha'])
})

test('switching between two directory skills previews the second one', async () => {
  const previews = []
  const render = liveRuntime()
  const caps = [directoryCapability('alpha'), directoryCapability('beta')]
  const page = () => render({ type: CapabilitiesPage, props: { roster: { capabilities: caps }, actions: directoryActions(previews), run: promise => promise } })
  let tree = page()
  rowButton(tree, 'alpha', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.equal(submitOf(tree).props.disabled, false)
  rowButton(tree, 'beta', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.equal(folderMenuOf(tree).props.value, '/tmp/skills/beta', 'the second target replaces the first')
  assert.equal(submitOf(tree).props.disabled, false, 'the second target is previewed too')
  assert.deepEqual(previews, ['/tmp/skills/alpha', '/tmp/skills/beta'])
})

test('a preview error from one directory skill does not follow the next target', async () => {
  const previews = []
  const render = liveRuntime()
  const caps = [{ ...directoryCapability('alpha'), directory: '/tmp/moved' }, directoryCapability('beta')]
  const page = () => render({ type: CapabilitiesPage, props: { roster: { capabilities: caps }, actions: directoryActions(previews), run: promise => promise } })
  let tree = page()
  rowButton(tree, 'alpha', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.ok(textOf(tree).includes('The selected skill folder does not exist.'), 'the moved folder reports why')
  assert.equal(submitOf(tree).props.disabled, true)
  rowButton(tree, 'beta', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.ok(!textOf(tree).includes('The selected skill folder does not exist.'), 'the old error goes with the old target')
  assert.equal(submitOf(tree).props.disabled, false)
  assert.equal(folderMenuOf(tree).props.value, '/tmp/skills/beta')
})

test('clicking Re-import from folder again on the same row previews it again', async () => {
  const previews = []
  const render = liveRuntime()
  const caps = [directoryCapability('alpha')]
  const page = () => render({ type: CapabilitiesPage, props: { roster: { capabilities: caps }, actions: directoryActions(previews), run: promise => promise } })
  let tree = page()
  rowButton(tree, 'alpha', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.equal(submitOf(tree).props.disabled, false)
  assert.equal(folderMenuOf(tree).props.value, '/tmp/skills/alpha')

  rowButton(tree, 'alpha', 'Re-import from folder').props.onClick()
  tree = page()
  await settle()
  tree = page()
  assert.equal(folderMenuOf(tree).props.value, '/tmp/skills/alpha', 'the same folder is shown again')
  assert.equal(submitOf(tree).props.disabled, false, 'the second click previews the folder again')
  assert.deepEqual(previews, ['/tmp/skills/alpha', '/tmp/skills/alpha'])
})
