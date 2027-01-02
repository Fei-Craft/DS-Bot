import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './src/client/bot-settings.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect() {}, useLayoutEffect() {}, useMemo: make => make(), useCallback: fn => fn,
  useRef: current => ({ current }), useId: () => 'id', Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, setTimeout, clearTimeout,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { BotSettingsForm, ClearHistoryDialog } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  walk(node.props?.footer, found)
  return found
}
const textOf = (node, depth = 0) => {
  if (depth > 20) return ''
  if (Array.isArray(node)) return node.map(child => textOf(child, depth + 1)).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node === 'function') return ''
  return textOf(node?.props?.children, depth + 1)
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const plain = value => JSON.parse(JSON.stringify(value))
const bot = { id: 'b1', name: 'Chief', role: 'Lead', instructions: '', capabilities: [] }

function statefulHooks() {
  const real = react.useState
  const states = []
  let index = 0
  react.useState = (initial) => {
    const at = index++
    if (!(at in states)) states[at] = typeof initial === 'function' ? initial() : initial
    return [states[at], (value) => { states[at] = typeof value === 'function' ? value(states[at]) : value }]
  }
  return {
    reset() { index = 0 },
    restore() { react.useState = real },
  }
}

function setupDialog() {
  const hooks = statefulHooks()
  const calls = []
  const actions = {
    sideCall: (endpoint, payload) => { calls.push(['clear', endpoint, payload]); return Promise.resolve({ sessionId: 'fresh-9' }) },
    closeSettings: () => calls.push(['closeSettings']),
    openSession: (id) => calls.push(['openSession', id]),
  }
  let closed = 0
  const render = (props = {}) => {
    hooks.reset()
    return walk(ClearHistoryDialog({ open: true, bot, actions, onClose: () => { closed += 1 }, ...props }))
  }
  return { hooks, calls, actions, render, closed: () => closed }
}

const buttonWith = (nodes, label) => nodes.find(node => node.type === 'button' && textOf(node) === label)
const switchRowOf = nodes => nodes.find(node => node.props?.label === 'Also clear long-term memory')

test('the clear dialog explains what is deleted, offers the memory switch off by default, and closes cleanly', async () => {
  const { hooks, calls, render, closed } = setupDialog()
  try {
    const nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /permanently deletes all messages in this chat, including earlier parts, tool calls, and attachments/)
    assert.match(textOf(paragraph), /It cannot be undone\./)
    const toggle = switchRowOf(nodes)
    assert.ok(toggle, 'memory switch is shown')
    assert.equal(toggle.props.on, false)
    assert.equal(toggle.props.disabled, false)
    assert.match(toggle.props.hint, /Also delete this Bot's saved notes and long-term memory\./)
    assert.equal(nodes.some(node => node.props?.role === 'alert'), false)
    buttonWith(nodes, 'Cancel').props.onClick()
    assert.equal(closed(), 1)
    assert.deepEqual(calls, [])
    assert.equal(buttonWith(nodes, 'Clear chat history').props.disabled, false)
  } finally {
    hooks.restore()
  }
})

test('confirming clears without memory, locks the dialog while busy, then closes settings and opens the fresh session', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  let release
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return new Promise(resolve => { release = resolve })
  }
  try {
    let nodes = render()
    const confirm = buttonWith(nodes, 'Clear chat history')
    confirm.props.onClick()
    nodes = render()
    assert.equal(calls.length, 1)
    assert.deepEqual(plain(calls[0]), ['clear', 'clear-bot-history', { botId: 'b1' }])
    const busyConfirm = buttonWith(nodes, 'Clearing…')
    assert.ok(busyConfirm)
    assert.equal(busyConfirm.props.disabled, true)
    assert.equal(buttonWith(nodes, 'Cancel').props.disabled, true)
    assert.equal(switchRowOf(nodes).props.disabled, true)
    busyConfirm.props.onClick()
    assert.equal(calls.length, 1, 'a second confirm while busy does not call the host again')
    release({ sessionId: 'fresh-9' })
    await tick()
    assert.deepEqual(plain(calls), [
      ['clear', 'clear-bot-history', { botId: 'b1' }],
      ['closeSettings'],
      ['openSession', 'fresh-9'],
    ])
    assert.equal(closed(), 1)
    nodes = render()
    assert.equal(buttonWith(nodes, 'Clear chat history').props.disabled, false)
  } finally {
    hooks.restore()
  }
})

test('turning on the memory switch sends clearMemory and nothing else', async () => {
  const { hooks, calls, render } = setupDialog()
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    assert.equal(switchRowOf(nodes).props.on, true)
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls[0]), ['clear', 'clear-bot-history', { botId: 'b1', clearMemory: true }])
    assert.deepEqual(plain(calls[1]), ['closeSettings'])
    assert.deepEqual(plain(calls[2]), ['openSession', 'fresh-9'])
  } finally {
    hooks.restore()
  }
})

test('a failed clear shows the host error, keeps the dialog open, and lets the user try again', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  let fail = true
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return fail ? Promise.reject(new Error('disk full')) : Promise.resolve({ sessionId: 'fresh-10' })
  }
  try {
    let nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    nodes = render()
    const alert = nodes.find(node => node.props?.role === 'alert')
    assert.ok(alert)
    assert.equal(textOf(alert), 'disk full')
    assert.equal(closed(), 0)
    assert.equal(buttonWith(nodes, 'Clear chat history').props.disabled, false)
    assert.equal(calls.some(([name]) => name === 'closeSettings' || name === 'openSession'), false)
    fail = false
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.equal(closed(), 1)
    assert.deepEqual(plain(calls.at(-1)), ['openSession', 'fresh-10'])
  } finally {
    hooks.restore()
  }
})

test('a clear that returns no session id opens the Bot itself', async () => {
  const { hooks, calls, actions, render } = setupDialog()
  actions.sideCall = () => Promise.resolve(undefined)
  try {
    buttonWith(render(), 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls.at(-1)), ['openSession', 'b1'])
  } finally {
    hooks.restore()
  }
})

test('a host without memory hides the memory switch and never sends clearMemory', async () => {
  const { hooks, calls, render } = setupDialog()
  try {
    const roster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false }
    const nodes = render({ roster })
    assert.equal(switchRowOf(nodes), undefined, 'the memory switch is hidden when the host disables memory')
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls[0]), ['clear', 'clear-bot-history', { botId: 'b1' }])
  } finally {
    hooks.restore()
  }
})

test('Bot settings shows a Clear chat history row in Manage, disabled on a read-only roster, with a closed dialog attached', () => {
  const roster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false }
  const nodes = walk(BotSettingsForm({ bot, roster, actions: {}, run: fn => fn }))
  const row = nodes.find(node => node.type === 'button' && String(node.props?.className).includes('bt-bs-danger') && textOf(node).includes('Clear chat history'))
  assert.ok(row, 'Clear row is present')
  assert.equal(row.props.disabled, false)
  const dialog = nodes.find(node => node.type === ClearHistoryDialog)
  assert.ok(dialog, 'dialog is attached to the form')
  assert.equal(dialog.props.open, false)
  assert.equal(dialog.props.bot, bot)
  assert.equal(dialog.props.roster, roster, 'the dialog sees the roster memory setting')

  const locked = walk(BotSettingsForm({ bot, roster: { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false, readOnly: true }, actions: {}, run: fn => fn }))
  const lockedRow = locked.find(node => node.type === 'button' && String(node.props?.className).includes('bt-bs-danger') && textOf(node).includes('Clear chat history'))
  assert.equal(lockedRow.props.disabled, true)
  assert.equal(locked.find(node => node.type === ClearHistoryDialog).props.open, false)
})

test('the Clear row sits between Duplicate and Delete Bot and opens the dialog when clicked', () => {
  const hooks = statefulHooks()
  try {
    const roster = { mainBotIds: [], mainBotId: null, rooms: [], models: [], memory: false }
    const renderForm = () => {
      hooks.reset()
      return walk(BotSettingsForm({ bot, roster, actions: {}, run: fn => fn }))
    }
    let nodes = renderForm()
    const rows = nodes.filter(node => node.type === 'button' && String(node.props?.className).includes('bt-bs-row'))
    const labels = rows.map(node => textOf(node))
    const clearAt = labels.findIndex(label => label.includes('Clear chat history'))
    assert.ok(clearAt > 0)
    assert.match(labels[clearAt - 1], /Duplicate/)
    assert.match(labels[clearAt + 1], /Delete Bot/)
    assert.equal(nodes.find(node => node.type === ClearHistoryDialog).props.open, false)
    rows[clearAt].props.onClick()
    nodes = renderForm()
    assert.equal(nodes.find(node => node.type === ClearHistoryDialog).props.open, true)
    nodes.find(node => node.type === ClearHistoryDialog).props.onClose()
    nodes = renderForm()
    assert.equal(nodes.find(node => node.type === ClearHistoryDialog).props.open, false)
  } finally {
    hooks.restore()
  }
})

test('a cleared chat with a failed memory archive opens the fresh session and closes without a destructive retry', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return Promise.resolve({ sessionId: 'fresh-11', memoryCleared: false })
  }
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls), [
      ['clear', 'clear-bot-history', { botId: 'b1', clearMemory: true }],
      ['openSession', 'fresh-11'],
    ], 'the user lands in the fresh session even when the memory archive failed')
    assert.equal(closed(), 0, 'the dialog stays up to explain the partial result')
    nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /chat was cleared/)
    assert.match(textOf(paragraph), /memory could not be deleted/)
    assert.match(textOf(paragraph), /memory stays in place/)
    assert.equal(switchRowOf(nodes), undefined, 'the memory switch is gone once the clear is done')
    assert.equal(buttonWith(nodes, 'Clear chat history'), undefined, 'the destructive confirm is replaced')
    assert.equal(nodes.some(node => node.props?.role === 'alert'), false)
    buttonWith(nodes, 'Close').props.onClick()
    assert.deepEqual(plain(calls), [
      ['clear', 'clear-bot-history', { botId: 'b1', clearMemory: true }],
      ['openSession', 'fresh-11'],
      ['closeSettings'],
    ], 'Close leaves the settings while the fresh session stays open')
    assert.equal(closed(), 1)
  } finally {
    hooks.restore()
  }
})

test('a cleared chat whose memory moved but lost its cutoff explains the archive result', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return Promise.resolve({ sessionId: 'fresh-12', memoryCleared: false, memoryArchived: true })
  }
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls), [
      ['clear', 'clear-bot-history', { botId: 'b1', clearMemory: true }],
      ['openSession', 'fresh-12'],
    ])
    assert.equal(closed(), 0)
    nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /moved to the archive/)
    assert.match(textOf(paragraph), /history cutoff could not be saved/)
    assert.doesNotMatch(textOf(paragraph), /stays in place/)
    buttonWith(nodes, 'Close').props.onClick()
    assert.equal(closed(), 1)
  } finally {
    hooks.restore()
  }
})

test('a cleared chat whose archive registration was lost explains the registration failure', async () => {
  const { hooks, actions, render, closed } = setupDialog()
  actions.sideCall = () => Promise.resolve({ sessionId: 'fresh-13', memoryCleared: false, memoryArchived: true, memoryClearFailure: 'registration' })
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.equal(closed(), 0)
    nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /could not be registered/)
    assert.doesNotMatch(textOf(paragraph), /memory page/)
    assert.doesNotMatch(textOf(paragraph), /history cutoff/)
    buttonWith(nodes, 'Close').props.onClick()
    assert.equal(closed(), 1)
  } finally {
    hooks.restore()
  }
})

test('a cleared chat with a pending memory rollback says it will return on recovery', async () => {
  const { hooks, actions, render, closed } = setupDialog()
  actions.sideCall = () => Promise.resolve({ sessionId: 'fresh-14', memoryCleared: false, memoryArchived: true, memoryClearFailure: 'rollback' })
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.equal(closed(), 0)
    nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /rollback is still pending/)
    assert.match(textOf(paragraph), /return to the Bot on recovery/)
    buttonWith(nodes, 'Close').props.onClick()
    assert.equal(closed(), 1)
  } finally {
    hooks.restore()
  }
})

test('the partial clear dialog dismisses consistently for Escape/backdrop and Close, and resets when the Bot changes', async () => {
  const source = readFileSync(new URL('../src/client/bot-settings.js', import.meta.url), 'utf8')
  assert.match(source, /\}, \[open, bot\.id\]\)/, 'the reset effect depends on the Bot id')
  const { hooks, calls, actions, render, closed } = setupDialog()
  actions.sideCall = () => Promise.resolve({ sessionId: 'fresh-15', memoryCleared: false, memoryArchived: true, memoryClearFailure: 'cutoff' })
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    nodes = render()
    const dialog = nodes.find(node => node.type !== ClearHistoryDialog && typeof node.props?.onClose === 'function')
    assert.ok(dialog, 'the dialog exposes its dismiss handler')
    dialog.props.onClose()
    assert.equal(closed(), 1, 'Escape/backdrop closes the dialog')
    assert.ok(plain(calls).some(([name]) => name === 'closeSettings'), 'Escape/backdrop also closes settings in the partial state')
  } finally {
    hooks.restore()
  }
})

test('a clear with pending artifact cleanup shows a partial prompt instead of closing as full success', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return Promise.resolve({ sessionId: 'fresh-16', memoryCleared: false, cleanupPending: true })
  }
  try {
    let nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.equal(closed(), 0, 'the dialog stays up for the pending cleanup')
    nodes = render()
    const paragraph = nodes.find(node => node.type === 'p')
    assert.match(textOf(paragraph), /side chats, aside cards, or chat tail files could not be removed yet/)
    buttonWith(nodes, 'Close').props.onClick()
    assert.equal(closed(), 1)
    assert.ok(plain(calls).some(([name]) => name === 'closeSettings'))
  } finally {
    hooks.restore()
  }
})

test('a clear that is both memory-partial and cleanup-pending shows both warnings', async () => {
  const { hooks, calls, actions, render, closed } = setupDialog()
  actions.sideCall = (endpoint, payload) => {
    calls.push(['clear', endpoint, payload])
    return Promise.resolve({ sessionId: 'fresh-17', memoryCleared: false, cleanupPending: true })
  }
  try {
    let nodes = render()
    switchRowOf(nodes).props.onChange(true)
    nodes = render()
    buttonWith(nodes, 'Clear chat history').props.onClick()
    await tick()
    assert.deepEqual(plain(calls), [
      ['clear', 'clear-bot-history', { botId: 'b1', clearMemory: true }],
      ['openSession', 'fresh-17'],
    ])
    assert.equal(closed(), 0, 'the dialog stays up to explain both partial results')
    nodes = render()
    const text = nodes.filter(node => node.type === 'p').map(node => textOf(node)).join('\n')
    assert.match(text, /memory could not be deleted/, 'the memory failure is explained')
    assert.match(text, /side chats, aside cards, or chat tail files could not be removed yet/, 'the pending cleanup is not hidden behind the memory warning')
    buttonWith(nodes, 'Close').props.onClick()
    assert.equal(closed(), 1)
    assert.ok(plain(calls).some(([name]) => name === 'closeSettings'))
  } finally {
    hooks.restore()
  }
})
