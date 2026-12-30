import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

// #1300: the group chat's member panel moves every member, and the group's own Session
// that no Bot owns, to one model; the picked model's thinking level then applies to all.

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/client/group-model.js'\nexport { EffortBar } from './src/client/model-menu.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
let hooks
let slot
let layoutEffects
const stateSlot = (init) => {
  const index = slot++
  if (!(index in hooks)) hooks[index] = init()
  return index
}
const mount = Component => {
  const slots = []
  return props => {
    hooks = slots
    slot = 0
    layoutEffects = []
    const tree = Component(props)
    for (const effect of layoutEffects) effect()
    return tree
  }
}
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => {
    const index = stateSlot(() => typeof initial === 'function' ? initial() : initial)
    const slots = hooks
    return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
  },
  useEffect() {}, useLayoutEffect: effect => layoutEffects.push(effect), useMemo: make => make(), useCallback: fn => fn,
  useRef: current => hooks[stateSlot(() => ({ current }))], useId: () => 'id', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { EffortBar, GroupModelPicker, groupChangeLine } = module.exports
// Values from the bundle's realm compare by content only.
const plain = value => JSON.parse(JSON.stringify(value))

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

const MODELS = [{ ref: 'official/flash', provider: 'official', providerName: 'DeepSeek', name: 'Flash' }]
const members = [{ id: 'chief', name: 'Chief', model: 'official/pro' }, { id: 'writer', name: 'Writer' }]
const room = { id: 'r1', name: 'Pair', members: ['chief', 'writer'] }
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function picker(overrides = {}) {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]) },
    reportError: (error, where) => { calls.push(['error', where, error.message]) },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])), ...overrides.roster }
  const tree = mount(GroupModelPicker)({ room: overrides.room ?? room, members: overrides.members ?? members, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPick === 'function')
  return { tree, menu, calls }
}

test('the picker names itself for the whole group and shows the model the group itself runs on', () => {
  const { menu } = picker({ room: { ...room, model: 'official/flash', effort: 'high' } })
  assert.equal(menu.props.label, "Change every member's model")
  assert.equal(menu.props.compact, true)
  assert.equal(menu.props.disabled, false)
  assert.deepEqual({ model: menu.props.bot.model, effort: menu.props.bot.effort }, { model: 'official/flash', effort: 'high' })
})

test('picking a model writes the group before its members, and no level comes with it', async () => {
  const { menu, calls } = picker()
  menu.props.onPick('official/flash')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash' }],
    ['bot', 'chief', { model: 'official/flash' }],
    ['bot', 'writer', { model: 'official/flash' }],
  ])
})

test('the thinking level of the picked model goes to the group and every member; Default clears it', async () => {
  const { menu, calls } = picker({ room: { ...room, model: 'official/flash' } })
  menu.props.onPickEffort('high')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
  ])
  // Default clears every member's level, and the group the first run moved to high too.
  calls.length = 0
  menu.props.onPickEffort(undefined)
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: null }],
    ['bot', 'chief', { model: 'official/flash', effort: null }],
    ['bot', 'writer', { model: 'official/flash', effort: null }],
  ])
})

test('the picker keeps its group-wide scope cue inline once the group runs on a model', () => {
  const { tree, menu } = picker({ room: { ...room, model: 'official/flash' } })
  const hint = walk(tree).find(node => node.props?.className === 'bt-gm-hint')
  assert.equal(hint, undefined)
  const scope = walk(menu.props.leading).find(node => node.props?.className === 'bt-gm-scope')
  assert.deepEqual(plain(scope?.props.children), ['All'])
  assert.equal(menu.props.label, "Change every member's model")
})

// `EffortBar` hands back the save it started and queues its next stop behind it, so a pick
// that lands while a run is out must follow that run instead of being dropped.
test('a level picked while a run is out follows it instead of being dropped', async () => {
  const calls = []
  const gates = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) }
  const props = { room: { ...room, model: 'official/flash' }, members, roster, actions }
  const render = mount(GroupModelPicker)
  const tree = render(props)
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  const first = menu.props.onPickEffort('high')
  const second = walk(render(props)).find(node => typeof node.props?.onPickEffort === 'function').props.onPickEffort('low')
  await settle()
  assert.equal(gates.length, 1, 'the second run waits for the first one to finish')
  gates.shift()()
  await first
  await settle()
  assert.equal(gates.length, 1, 'the second run starts once the first one is done')
  gates.shift()()
  await second
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'low' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'low' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'low' }],
  ])
})

// `EffortBar` calls its next pick before React commits the render that carries the first
// run's writes, so a drag back to the stop the group started on must be written again
// instead of looking unchanged against the props the first run rendered.
test('a pick that returns to the starting stop while a run is out is written again', async () => {
  const calls = []
  const gates = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const onPick = [{ id: 'chief', name: 'Chief', model: 'official/flash' }, { id: 'writer', name: 'Writer', model: 'official/flash' }]
  const roster = { models: MODELS, byId: Object.fromEntries(onPick.map(bot => [bot.id, bot])) }
  const props = { room: { ...room, model: 'official/flash' }, members: onPick, roster, actions }
  const render = mount(GroupModelPicker)
  const tree = render(props)
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  const first = menu.props.onPickEffort('high')
  await settle()
  assert.equal(gates.length, 1, 'the first run is out')
  const second = menu.props.onPickEffort(undefined)
  gates.shift()()
  await first
  await settle()
  assert.equal(gates.length, 1, 'the second run follows the first one')
  gates.shift()()
  await second
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: null }],
    ['bot', 'chief', { model: 'official/flash', effort: null }],
    ['bot', 'writer', { model: 'official/flash', effort: null }],
  ])
  calls.length = 0
  render(props)
  const current = render({ ...props, room: { ...props.room, effort: 'low' }, members: onPick.map(bot => ({ ...bot, effort: 'low' })) })
  await walk(current).find(node => typeof node.props?.onPickEffort === 'function').props.onPickEffort('low')
  assert.deepEqual(calls, [], 'after draining, the next render uses fresh props rather than the old overlay')
})

test('a completed batch still shows its writes and accepts a reversal before the roster catches up', async () => {
  const calls = []
  const model = MODELS[0].ref
  const props = {
    room: { ...room, model },
    members: [{ ...members[0], model }],
    roster: { models: MODELS, revision: 10 },
    actions: {
      sideCall: async (name, body) => {
        calls.push([name, body])
        return { ref: body.ref, effort: body.effort, revision: 12 }
      },
      updateBot: async (id, patch) => { calls.push(['bot', id, patch]); return { revision: 13 } },
    },
  }
  const render = mount(GroupModelPicker)
  const menu = props => walk(render(props)).find(node => typeof node.props?.onPickEffort === 'function').props
  await menu(props).onPickEffort('high')
  calls.length = 0
  const stale = menu(props)
  assert.equal(stale.disabled, false)
  assert.equal(stale.bot.effort, 'high')
  const partial = menu({
    ...props,
    roster: { ...props.roster, revision: 11 },
    members: props.members.map(bot => ({ ...bot, effort: 'high' })),
  })
  await partial.onPickEffort(undefined)
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: model, effort: null }],
    ['bot', 'chief', { model, effort: null }],
  ])
})

test('a newer roster supersedes successful writes that were never displayed in a roster snapshot', async () => {
  const calls = []
  const model = MODELS[0].ref
  const other = 'official/pro'
  const render = mount(GroupModelPicker)
  const menu = props => walk(render(props)).find(node => typeof node.props?.onPickEffort === 'function').props
  let superseded = false
  let requestedRevision
  const props = {
    room: { ...room, model: other },
    members: [{ ...members[0], model: other }],
    roster: { models: [...MODELS, { ...MODELS[0], ref: other }], revision: 10 },
    actions: {
      sideCall: async (name, body) => {
        calls.push([name, body])
        return { ref: body.ref, effort: body.effort, revision: 11 }
      },
      updateBot: async (id, patch, options) => {
        requestedRevision = options?.withRevision
        calls.push(['bot', id, patch])
        if (!superseded) {
          superseded = true
          menu(newerProps)
        }
        return { revision: 12 }
      },
    },
  }
  const newerProps = {
    ...props,
    roster: { ...props.roster, revision: 13 },
    room: { ...props.room, effort: 'low' },
    members: props.members.map(bot => ({ ...bot, effort: 'low' })),
  }
  menu(props).onPick(model)
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: model }],
    ['bot', 'chief', { model }],
  ])
  const newer = menu(newerProps)
  assert.equal(newer.bot.model, other)
  calls.length = 0
  newer.onPick(model)
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: model }],
    ['bot', 'chief', { model }],
  ])
  assert.equal(requestedRevision, true)
})

test('a mixed group can commit its current Thinking level or reset to its current Default', async () => {
  const reasoning = { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
  for (const [effort, memberModel, memberEffort] of [
    ['high', 'official/flash', 'low'],
    [undefined, 'official/flash', 'low'],
    ['high', 'official/pro', 'high'],
  ]) {
    const { menu, calls } = picker({
      room: { ...room, model: 'official/flash', effort },
      members: [
        { ...members[0], model: memberModel, effort: memberEffort },
        { ...members[1], model: 'official/flash', effort },
      ],
    })
    assert.equal(menu.props.reapplyEffort, true)
    const slider = mount(EffortBar)({ reasoning, current: effort, onPick: menu.props.onPickEffort, reapply: menu.props.reapplyEffort })
    const nodes = walk(mount(slider.type)(slider.props))
    if (effort === 'high') {
      const track = nodes.find(node => node.props?.role === 'slider')
      const press = key => track.props.onKeyDown({ key, preventDefault() {}, stopPropagation() {} })
      press('ArrowRight')
      await settle()
      assert.deepEqual(calls, [])
      press('End')
    } else {
      const reset = nodes.find(node => node.props?.['aria-label'] === 'Default')
      assert.equal(reset.props.disabled, false)
      reset.props.onClick({ preventDefault() {}, stopPropagation() {} })
    }
    await settle()
    assert.deepEqual(plain(calls), [['bot', 'chief', { model: 'official/flash', effort: effort ?? null }]])
  }
})

test('a model the catalog stopped serving rejects too, so the slider falls back', async () => {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]) },
  }
  const tree = mount(GroupModelPicker)({ room: { ...room, model: 'official/flash' }, members, roster: { models: [], byId: {} }, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  await assert.rejects(menu.props.onPickEffort('high'), /not available now/)
  assert.deepEqual(plain(calls), [])
})

test('a group write the host refuses rejects, so the slider falls back, and no member is written', async () => {
  const calls = []
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async () => { throw new Error('Choose a model API for a group chat') },
  }
  const roster = { models: MODELS, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) }
  const tree = mount(GroupModelPicker)({ room: { ...room, model: 'official/flash' }, members, roster, actions })
  const menu = walk(tree).find(node => typeof node.props?.onPickEffort === 'function')
  await assert.rejects(menu.props.onPickEffort('high'), /Choose a model API for a group chat/)
  assert.deepEqual(plain(calls), [])
})

test('a read-only team gets a disabled picker that writes nothing', async () => {
  const { menu, calls } = picker({ roster: { readOnly: true } })
  assert.equal(menu.props.disabled, true)
  menu.props.onPick('official/flash')
  await settle()
  assert.deepEqual(calls, [])
})

test('the status line names the tally, every failure with its reason, and the group itself', () => {
  assert.equal(groupChangeLine([
    { id: 'r1', name: 'Pair', group: true, status: 'updated' },
    { id: 'chief', name: 'Chief', status: 'updated' },
    { id: 'writer', name: 'Writer', status: 'failed', message: 'The model is not available' },
  ]), 'Changed 1 of 2 Bots. · Failed: 1 · Writer: Could not change: The model is not available · This group: Changed')
  assert.equal(groupChangeLine([{ id: 'r1', name: 'Pair', group: true, status: 'failed', message: 'Unknown group chat' }]),
    'This group: Could not change: Unknown group chat')
})

test('a model picked from an open menu while an effort batch is busy queues instead of being disabled/dropped', async () => {
  const calls = []
  const gates = []
  const allModels = [...MODELS, { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro' }]
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const props = {
    room: { ...room, model: 'official/flash' },
    members,
    roster: { models: allModels, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) },
    actions,
  }
  const render = mount(GroupModelPicker)
  const menu = p => walk(render(p)).find(node => typeof node.props?.onPick === 'function').props
  const first = menu(props).onPickEffort('high')
  await settle()
  // While busy, the group menu itself stays enabled so selecting another model queues behind the first run.
  const whileBusy = menu(props)
  assert.equal(whileBusy.disabled, false)
  whileBusy.onPick('official/pro')
  gates.shift()()
  await first
  await settle()
  assert.equal(gates.length, 1)
  gates.shift()()
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'high' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
    ['room-model', { roomId: 'r1', ref: 'official/pro' }],
    ['bot', 'chief', { model: 'official/pro' }],
    ['bot', 'writer', { model: 'official/pro' }],
  ])
})

test('a superseded slider commit from an older model cannot revert a newer model pick', async () => {
  const calls = []
  const gates = []
  const allModels = [...MODELS, { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro' }]
  const reasoning = {
    defaultEffort: 'low',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
  }
  const actions = {
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    sideCall: async (name, body) => { calls.push([name, body]); await new Promise(resolve => gates.push(resolve)) },
  }
  const props = {
    room: { ...room, model: 'official/flash', effort: 'high' },
    members: members.map(bot => ({ ...bot, model: 'official/flash', effort: 'high' })),
    roster: { models: allModels, byId: Object.fromEntries(members.map(bot => [bot.id, bot])) },
    actions,
  }
  const renderPicker = mount(GroupModelPicker)
  const renderEffort = mount(EffortBar)
  const menu = walk(renderPicker(props)).find(node => typeof node.props?.onPick === 'function').props
  const sliderProps = { reasoning, current: 'high', onPick: menu.props?.onPickEffort ?? menu.onPickEffort }
  const sliderEl = renderEffort(sliderProps)
  const slider = sliderEl.props
  // 1. Move slider to low (starts Run #1 on Flash).
  slider.onCommit('low')
  await settle()
  assert.equal(gates.length, 1)
  // 2. While Run #1 is saving, move slider to medium (queued inside EffortBar).
  slider.onCommit('medium')
  // 3. Before Run #1 finishes, pick Pro in the open menu (queues Run #2 on Pro).
  menu.onPick('official/pro')
  // 4. Finish Run #1 (Flash low) -> EffortBar wakes up to drain medium, which must NOT revert Pro back to Flash.
  gates.shift()()
  await settle()
  assert.equal(gates.length, 1, 'Pro batch starts next')
  gates.shift()()
  await settle()
  assert.equal(gates.length, 0, 'no stale Flash medium batch is queued after Pro')
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'r1', ref: 'official/flash', effort: 'low' }],
    ['bot', 'chief', { model: 'official/flash', effort: 'low' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'low' }],
    ['room-model', { roomId: 'r1', ref: 'official/pro' }],
    ['bot', 'chief', { model: 'official/pro' }],
    ['bot', 'writer', { model: 'official/pro' }],
  ])
})

test('unmounting mid-batch stops remaining stale member writes and remount reattaches busy', async () => {
  const prevUseEffect = react.useEffect
  const prevUseLayoutEffect = react.useLayoutEffect
  try {
    const allModels = [...MODELS, { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro' }]
    let release
    const gate = new Promise(resolve => { release = resolve })
    const writes = []
    const actions = {
      updateBot: async (id, patch) => { writes.push([id, patch]); if (id === 'm1') await gate },
      sideCall: async () => ({}),
      reportError: () => {},
    }
    const people = [
      { id: 'm1', name: 'One', model: 'official/pro' },
      { id: 'm2', name: 'Two', model: 'official/pro' },
      { id: 'm3', name: 'Three', model: 'official/pro' },
    ]
    const props = {
      room: { id: 'room-unmount', name: 'G', members: ['m1', 'm2', 'm3'], model: 'official/pro' },
      members: people,
      roster: { models: allModels, byId: Object.fromEntries(people.map(b => [b.id, b])) },
      actions,
    }
    const mountInstance = (onBusyChange) => {
      const inst = { slots: [], effects: [] }
      const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
      const render = () => {
        const savedHooks = hooks; const savedSlot = slot; const savedLayout = layoutEffects
        const nextEffects = []
        hooks = inst.slots; slot = 0; layoutEffects = []
        react.useEffect = (fn, deps) => { nextEffects.push({ fn, deps }) }
        const tree = GroupModelPicker({ ...props, onBusyChange })
        for (const le of layoutEffects) le()
        hooks = savedHooks; slot = savedSlot; layoutEffects = savedLayout
        nextEffects.forEach((entry, index) => {
          const prev = inst.effects[index]
          if (!prev || !sameDeps(prev.deps, entry.deps)) {
            if (typeof prev?.cleanup === 'function') prev.cleanup()
            inst.effects[index] = { deps: entry.deps, cleanup: entry.fn() }
          }
        })
        return tree
      }
      const tree = render()
      return {
        tree, rerender: render, slots: inst.slots,
        unmount() { for (const entry of inst.effects.splice(0)) if (typeof entry?.cleanup === 'function') entry.cleanup() },
      }
    }
    const events = []
    const first = mountInstance(b => events.push(b))
    const menuOf = tree => walk(tree).find(node => typeof node.props?.onPick === 'function')
    menuOf(first.tree).props.onPick('official/flash')
    await settle()
    assert.deepEqual(writes.map(w => w[0]), ['m1'], 'only first member write in flight before unmount')
    first.unmount()
    const second = mountInstance(b => events.push(b))
    assert.ok(JSON.stringify(menuOf(second.tree).props.leading).includes('bt-gm-spin'), 'remounted picker renders busy spinner from shared batch state')
    // While mounted, releasing the in-flight RPC must broadcast busy=false to the remounted picker
    // instead of stranding busy=true on the unmounted first instance.
    release()
    await new Promise(resolve => setTimeout(resolve, 30))
    const afterSettle = second.rerender()
    assert.equal(JSON.stringify(menuOf(afterSettle).props.leading).includes('bt-gm-spin'), false, 'remounted picker clears busy spinner once in-flight batch settles')
    assert.equal(events.at(-1), false, 'remounted picker notifies onBusyChange(false) to re-enable member menus')
    const statusNode = walk(afterSettle).find(node => node.props?.className === 'bt-gm-status')
    assert.ok(statusNode !== undefined, 'remounted picker displays partial/skipped result summary instead of silently clearing spinner')
    assert.match(String(statusNode.props.children), /1 of 3/)
    const settledEntries = plain(second.slots.find(Array.isArray))
    assert.deepEqual(
      settledEntries.filter(entry => !entry.group).map(entry => [entry.id, entry.status, entry.reason]),
      [['m1', 'updated', undefined], ['m2', 'skipped', 'cancelled'], ['m3', 'skipped', 'cancelled']],
      'unmount-aborted members record cancelled rather than concurrent conflict',
    )
    second.unmount()
    // Closing the drawer once no run is active must drop batch.lastResults so reopening later starts clean.
    const third = mountInstance(b => events.push(b))
    assert.equal(walk(third.tree).find(node => node.props?.className === 'bt-gm-status'), undefined, 'reopening after idle close does not show stale batch status')
    third.unmount()
    assert.deepEqual(writes.map(w => w[0]), ['m1'], 'unmounted loop issues no remaining member writes')
  } finally {
    react.useEffect = prevUseEffect
    react.useLayoutEffect = prevUseLayoutEffect
  }
})

test('a legacy local-agent room.model is sanitized so GroupModelPicker never locks onto CLI models', async () => {
  const { tree, menu, calls } = picker({
    room: { ...room, id: 'room-legacy-cli', model: 'local-claude-code/default', effort: 'high' },
    roster: {
      models: [
        ...MODELS,
        { ref: 'local-claude-code/default', provider: 'local-claude-code', providerName: 'Claude Code', name: 'Default' },
      ],
    },
  })
  assert.equal(menu.props.bot.model, undefined, 'legacy local-agent room.model is treated as unset')
  assert.equal(menu.props.bot.effort, undefined, 'effort from a legacy local-agent room.model is cleared')
  assert.equal(menu.props.reapplyEffort, false)
  assert.equal(walk(menu.props.leading).find(node => node.props?.className === 'bt-gm-scope'), undefined)
  assert.equal(walk(tree).find(node => node.props?.className === 'bt-gm-status'), undefined)
  menu.props.onPick('official/flash')
  await settle()
  assert.deepEqual(plain(calls), [
    ['room-model', { roomId: 'room-legacy-cli', ref: 'official/flash' }],
    ['bot', 'chief', { model: 'official/flash' }],
    ['bot', 'writer', { model: 'official/flash' }],
  ])
})

test('closing the drawer before or after a batch settles clears stale status for the next visit', async () => {
  const prevUseEffect = react.useEffect
  const prevUseLayoutEffect = react.useLayoutEffect
  try {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const actions = {
      updateBot: async (id) => { if (id === 'chief') await gate; return { revision: 2 } },
      sideCall: async () => ({ ref: 'official/flash', effort: null, revision: 2 }),
      reportError: () => {},
    }
    const props = {
      room: { ...room, id: 'room-stale-banner' },
      members,
      roster: { models: MODELS, byId: Object.fromEntries(members.map(b => [b.id, b])) },
      actions,
    }
    const mountInstance = () => {
      const inst = { slots: [], cleanups: [] }
      const render = () => {
        const savedHooks = hooks; const savedSlot = slot; const savedLayout = layoutEffects
        const fns = []
        hooks = inst.slots; slot = 0; layoutEffects = []
        react.useEffect = fn => { fns.push(fn) }
        const tree = GroupModelPicker(props)
        for (const le of layoutEffects) le()
        hooks = savedHooks; slot = savedSlot; layoutEffects = savedLayout
        for (const c of inst.cleanups.splice(0)) c()
        inst.cleanups = fns.map(fn => fn()).filter(c => typeof c === 'function')
        return tree
      }
      const tree = render()
      return { tree, rerender: render, slots: inst.slots, unmount() { for (const c of inst.cleanups.splice(0)) c() } }
    }
    const first = mountInstance()
    walk(first.tree).find(node => typeof node.props?.onPick === 'function').props.onPick('official/flash')
    await settle()
    // Unmount while in flight and let it settle with zero viewers mounted.
    first.unmount()
    release()
    await new Promise(resolve => setTimeout(resolve, 30))
    const reopened = mountInstance()
    assert.equal(walk(reopened.tree).find(node => node.props?.className === 'bt-gm-status'), undefined, 'unobserved settlement leaves no stale banner on next visit')
    reopened.unmount()
  } finally {
    react.useEffect = prevUseEffect
    react.useLayoutEffect = prevUseLayoutEffect
  }
})

test('effort slider is hidden while a model change is in flight and restored once the switch finishes', async () => {
  const allModels = [...MODELS, { ref: 'official/pro', provider: 'official', providerName: 'DeepSeek', name: 'Pro' }]
  let releaseRoom
  const actions = {
    updateBot: async () => ({}),
    sideCall: async () => { await new Promise(resolve => { releaseRoom = resolve }); return { ref: 'official/pro', effort: null } },
    reportError: () => {},
  }
  const props = {
    room: { ...room, id: 'room-effort-pending', model: 'official/flash' },
    members,
    roster: { models: allModels, byId: Object.fromEntries(members.map(b => [b.id, b])) },
    actions,
  }
  const render = mount(GroupModelPicker)
  const menu = () => walk(render(props)).find(node => typeof node.props?.onPick === 'function').props
  assert.equal(menu().withEfforts, true)
  menu().onPick('official/pro')
  assert.equal(menu().withEfforts, false, 'stale model effort slider is hidden while model switch is pending')
  await settle()
  releaseRoom()
  await settle()
  await settle()
  assert.equal(menu().withEfforts, true, 'effort slider returns once model switch settles')
})

test('re-clicking the already-active model mid-batch does not cancel a queued effort write', async () => {
  const calls = []
  let releaseFirstBot
  let firstBotBlocked = false
  const actions = {
    updateBot: async (id, patch) => {
      calls.push(['bot', id, patch])
      if (!firstBotBlocked && id === 'chief') {
        firstBotBlocked = true
        await new Promise(resolve => { releaseFirstBot = resolve })
      }
      return { revision: 2 }
    },
    sideCall: async (name, body) => {
      calls.push([name, body])
      return { ref: body.ref, effort: body.effort ?? null, revision: 2 }
    },
    reportError: () => {},
  }
  const props = {
    room: { ...room, id: 'room-same-click', model: 'official/flash', effort: 'low' },
    members: [
      { id: 'chief', name: 'Chief', model: 'official/other', effort: 'low' },
      { id: 'writer', name: 'Writer', model: 'official/flash', effort: 'low' },
    ],
    roster: { models: MODELS, byId: Object.fromEntries(members.map(b => [b.id, b])) },
    actions,
  }
  const render = mount(GroupModelPicker)
  const menu = () => walk(render(props)).find(node => typeof node.props?.onPick === 'function').props

  // 1. Start a batch on the already-active model ('official/flash') to move drifted member Chief.
  menu().onPick('official/flash')
  await settle()
  assert.equal(typeof releaseFirstBot, 'function', 'first member write is in flight')

  // 2. While that batch is running, queue Thinking level = high, then re-click already-selected 'official/flash'.
  const effortRun = menu().onPickEffort('high')
  menu().onPick('official/flash')

  // 3. Release the in-flight batch -> queued effort='high' run MUST execute and not be dropped.
  releaseFirstBot()
  const effortOutcome = await effortRun
  await settle()
  assert.notEqual(effortOutcome, false, 'queued effort write must not be cancelled by same-model re-click')
  assert.ok(
    calls.some(([kind, body]) => kind === 'room-model' && body.ref === 'official/flash' && body.effort === 'high'),
    `expected room-model effort=high write, got ${JSON.stringify(calls)}`,
  )
  assert.ok(
    calls.some(([kind, id, patch]) => kind === 'bot' && id === 'writer' && patch.effort === 'high'),
    `expected writer effort=high write, got ${JSON.stringify(calls)}`,
  )
})
