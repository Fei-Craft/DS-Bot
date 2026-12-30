import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const documentFixture = { body: { nodeName: 'BODY' }, hidden: false }

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { BotSettingsForm } from './src/client/bot-settings.js'",
      "export { ToolCell, isBotTool } from './src/client/cells.js'",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let menusOpen = false
const portals = []
const Fragment = Symbol('Fragment')
const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } })
const react = {
  createElement: h,
  Fragment,
  createContext: (initial) => {
    const ctx = { value: initial }
    ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
    return ctx
  },
  useContext: ctx => ctx.value,
  useState: (initial) => {
    const value = menusOpen && initial === null ? { left: 8, top: 40, width: 240 } : (typeof initial === 'function' ? initial() : initial)
    return [value, () => {}]
  },
  useEffect() {},
  useLayoutEffect() {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useRef: current => ({ current }),
  useId: () => 'id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module,
  exports: module.exports,
  document: documentFixture,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (node, container) => { portals.push({ node, container }); return node } }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: ({ text }) => text }
    return {}
  },
})

const { BotSettingsForm, ToolCell, isBotTool } = module.exports

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  found.push(node)
  walk(node.props?.children, found)
  return found
}

function expand(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  return typeof node === 'object' ? textOf(node.props?.children) : String(node)
}

const bot = { id: 'coder', name: 'Coder', role: 'Engineer', instructions: '' }
const roster = { bots: [bot], byId: { coder: bot }, mainBotIds: [], mainBotId: null, rooms: [], roomsById: {}, exchangeTurns: {}, models: [], memory: false }

test('BotSettingsForm omits any Code mode switch or picker for both model Bots and local-agent Bots', () => {
  const actions = { updateBot: () => Promise.resolve() }
  for (const [label, botPatch, rosterPatch] of [
    ['default model Bot', {}, {}],
    ['explicitly off Bot', { codeMode: 'off' }, {}],
    ['legacy hybrid Bot', { codeMode: 'hybrid' }, { codeModeDefault: false }],
    ['profile default off', {}, { codeModeDefault: false }],
    ['local-agent Bot', { engine: 'codex' }, {}],
  ]) {
    const tree = walk(BotSettingsForm({ bot: { ...bot, ...botPatch }, roster: { ...roster, ...rosterPatch }, actions, run: value => value }))
    assert.equal(
      tree.some(node => node.props?.label === 'Code mode' || node.props?.title === 'Code mode'),
      false,
      `${label} must not expose a Code mode UI switch`,
    )
  }
})

test('cells.js marks wait_for_script and tool_search as Bot tools, leaves run_code native, and renders their states', () => {
  assert.equal(isBotTool('wait_for_script'), true)
  assert.equal(isBotTool('tool_search'), true)
  assert.equal(isBotTool('run_code'), false)

  const render = (name, args, { running = false, isError = false } = {}) => {
    const root = running
      ? { phase: 'start', name, callId: 'c1', argsRaw: JSON.stringify(args), subCalls: [], turn: 0 }
      : { kind: 'tool-result', name, callId: 'c1', call: { name, argsRaw: JSON.stringify(args) }, content: [{ type: 'text', text: '' }], isError, subCalls: [] }
    const out = expand(ToolCell({
      node: { key: 'n1', data: { root }, location: { turn: { turn: 0 } } },
      sessionId: 'coder',
      useRoster: select => select(roster),
      actions: {},
    }))
    return textOf(out)
  }
  const renderWait = (args, state) => render('wait_for_script', args, state)

  // Default / wait
  assert.equal(renderWait({}, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }, { running: true }), 'Waiting for script…')
  assert.equal(renderWait({ action: 'wait' }), 'Script finished')
  assert.equal(renderWait({ action: 'wait' }, { isError: true }), 'Script failed')

  // Status
  assert.equal(renderWait({ action: 'status' }, { running: true }), 'Checking script status…')
  assert.equal(renderWait({ action: 'status' }), 'Checked script status')
  assert.equal(renderWait({ action: 'status' }, { isError: true }), "Couldn't check script")

  // Kill
  assert.equal(renderWait({ action: 'kill' }, { running: true }), 'Stopping script…')
  assert.equal(renderWait({ action: 'kill' }), 'Stopped script')
  assert.equal(renderWait({ action: 'kill' }, { isError: true }), "Couldn't stop script")

  assert.equal(render('tool_search', { query: 'issues' }, { running: true }), 'Preparing tools')
  assert.equal(render('tool_search', { query: 'issues' }), 'Searched tools: issues')
  assert.equal(render('tool_search', { query: '', namespace: 'browser' }), 'Searched tools')
  assert.equal(render('tool_search', { query: 'issues' }, { isError: true }), "Couldn't search tools")
})

test('ToolCell draws a deleted Bot from the structured outcome even when the sentence is redacted or the name has a line separator', () => {
  const render = (block) => {
    const root = { kind: 'tool-result', name: 'delete_bot', callId: 'c1', call: { name: 'delete_bot', argsRaw: '{"bot":"Writer"}' }, isError: false, subCalls: [], ...block }
    const out = expand(ToolCell({
      node: { key: 'n1', data: { root }, location: { turn: { turn: 0 } } },
      sessionId: 'coder',
      useRoster: select => select(roster),
      actions: {},
    }))
    return textOf(out)
  }
  // A saved secret named WORK_PIN with value "work" rewrites the model-facing sentence.
  const redacted = render({
    content: [{ type: 'text', text: 'Deleted Writer. Its open [secret:WORK_PIN] was stopped and its memory and history are archived.' }],
    meta: { deleted: true, name: 'Writer' },
  })
  assert.equal(redacted, 'DeletedWriter')
  // The Bot name itself contains U+2028, which the old strict sentence regex could not match.
  const separator = render({
    content: [{ type: 'text', text: 'Deleted Temp\u2028Bot. Its open work was stopped and its memory and history are archived.' }],
    meta: { deleted: true, name: 'Temp\u2028Bot' },
  })
  assert.equal(separator, 'DeletedTemp\u2028Bot')
  // A structured failure is drawn as a failure even if the sentence looks successful.
  assert.equal(render({
    content: [{ type: 'text', text: 'Deleted Writer. Its open work was stopped and its memory and history are archived.' }],
    meta: { deleted: false },
  }), "Couldn't delete the Bot")
  // Legacy events without meta still fall back to the exact sentence, and near-misses stay failures.
  assert.equal(render({ content: [{ type: 'text', text: 'Deleted Writer. Its open work was stopped and its memory and history are archived.' }] }), 'DeletedWriter')
  assert.equal(render({ content: [{ type: 'text', text: 'Deleted memory and history are archived became a private Bot while the approval was open, and other Bots cannot delete it.' }] }), "Couldn't delete the Bot")
})
