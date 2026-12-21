import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { createApiRoutes, sendError } from '../src/host/api/routes.js'
import {
  DEFAULT_WORK_STYLE,
  WORK_STYLES,
  defaultWorkStyleOf,
  effectiveWorkStyle,
  isWorkStyle,
  normalizeWorkStyle,
  workStyleLabel,
} from '../src/shared/work-style.js'
import { createPayload } from '../src/client/bot-draft.js'
import { createTeamStore, persistPrefs } from '../src/client/team-core/store.js'
import { fakeContext } from './fake-ctx.js'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  workspaceId: 'w1',
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
    dev: { id: 'dev', sessionId: 'dev', name: 'Dev', role: 'Engineer', instructions: 'Ship clean code.', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

function startHost(team = TEAM) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-work-style-'))
  const teamPath = join(home, 'workspace')
  mkdirSync(teamPath, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const agents = new Map()
  const sent = []
  let seq = 0
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const agent = {
        id: sessionId,
        session: { id: sessionId, header: { cwd: teamPath }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {}, restrict: () => {} }, on: () => () => {}, effect: () => {} },
        status: 'idle',
        inbox: {
          nextStep: [],
          nextTurn: [],
          prepend(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(message); sent.push({ sessionId, target, message }) },
          append(target, message) { (target === 'next-turn' ? this.nextTurn : this.nextStep).push(message); sent.push({ sessionId, target, message }) },
          remove() { return false },
        },
        followup(message) { sent.push({ sessionId, target: 'followup', message }) },
        steer(message) { sent.push({ sessionId, target: 'steer', message }) },
        inject(message) { sent.push({ sessionId, target: 'inject', message }) },
        send(message, target = 'next-turn') { agent.inbox.append(target, message) },
        cancel() {},
        async whenIdle() {},
      }
      agents.set(sessionId, agent)
    }
    return agents.get(sessionId)
  }
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'mock', name: 'Mock' }],
      listModels: async () => [{ provider: 'mock', id: 'm1', name: 'Mock 1' }],
      resolveModelInfo: async () => ({ provider: 'mock', id: 'm1', name: 'Mock 1' }),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id, path: teamPath, attachSession: async () => {} } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      attachSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `sess-${++seq}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const origDeliver = rt.deliver
  if (typeof origDeliver === 'function') {
    rt.deliver = (entry, ...rest) => {
      sent.push({ sessionId: entry?.toId, target: entry?.role, message: entry?.text })
      return origDeliver(entry, ...rest)
    }
  }
  const call = (endpoint, body = {}) => rt.channelCall(endpoint, body)
  const tool = (name, args, agentId = 'chief') => {
    const found = rt.teamTools.find(entry => entry.name === name)
    assert.ok(found, `missing tool ${name}`)
    return found.execute(args, { agent: agentOf(agentId) })
  }
  const cleanup = () => {
    ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  }
  return { rt, ctx, call, tool, sent, cleanup }
}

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

function makeReact() {
  const states = new Map()
  const refs = new Map()
  let path = ''
  let idx = 0
  const slot = () => `${path}#${idx++}`
  const React = {
    Fragment: Symbol('Fragment'),
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(patch) { Object.assign(this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    },
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = slot()
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      return [states.get(key), next => states.set(key, typeof next === 'function' ? next(states.get(key)) : next)]
    },
    useRef(init) {
      const key = slot()
      if (!refs.has(key)) refs.set(key, { current: init })
      return refs.get(key)
    },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useId() { return 'ws-id' },
    createContext(v) { return { Provider: ({ children }) => children, _v: v } },
    useContext(c) { return c?._v },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore(_sub, snap) { return snap() },
  }
  const render = (node, here = 'root') => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${here}.${i}`))
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type({ ...node.props, children: node.children })
        return render(inst.render(), `${here}/`)
      }
      const prev = path
      const prevIdx = idx
      path = here
      idx = 0
      const out = node.type({ ...node.props, children: node.children })
      path = prev
      idx = prevIdx
      return render(out, `${here}/`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => render(child, `${here}.${i}`)) }
  }
  return { React, render }
}

const findAll = (tree, pred, acc = []) => {
  if (!tree || typeof tree !== 'object') return acc
  if (Array.isArray(tree)) { for (const child of tree) findAll(child, pred, acc); return acc }
  if (pred(tree)) acc.push(tree)
  for (const child of tree.children ?? []) findAll(child, pred, acc)
  return acc
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

test('shared work-style helpers normalize, validate, and resolve inheritance', () => {
  assert.deepEqual(WORK_STYLES, ['confirm', 'action'])
  assert.equal(DEFAULT_WORK_STYLE, 'confirm')
  assert.equal(isWorkStyle('confirm'), true)
  assert.equal(isWorkStyle('action'), true)
  assert.equal(isWorkStyle('auto'), false)

  assert.equal(defaultWorkStyleOf(undefined), 'confirm')
  assert.equal(defaultWorkStyleOf({}), 'confirm')
  assert.equal(defaultWorkStyleOf({ defaultWorkStyle: 'action' }), 'action')
  assert.equal(defaultWorkStyleOf({ defaultWorkStyle: 'invalid' }), 'confirm')

  assert.equal(effectiveWorkStyle({}, {}), 'confirm')
  assert.equal(effectiveWorkStyle({}, { defaultWorkStyle: 'action' }), 'action')
  assert.equal(effectiveWorkStyle({ workStyle: 'confirm' }, { defaultWorkStyle: 'action' }), 'confirm')
  assert.equal(effectiveWorkStyle({ workStyle: 'action' }, { defaultWorkStyle: 'confirm' }), 'action')

  assert.equal(workStyleLabel('confirm'), 'Align first')
  assert.equal(workStyleLabel('action'), 'Act first')
  assert.equal(workStyleLabel('unknown'), 'Align first')

  assert.equal(normalizeWorkStyle('confirm'), 'confirm')
  assert.equal(normalizeWorkStyle(' ACTION '), 'action')
  assert.equal(normalizeWorkStyle(null), null)
  assert.equal(normalizeWorkStyle(''), null)
  assert.equal(normalizeWorkStyle('default'), null)
  assert.equal(normalizeWorkStyle('default', { allowDefault: false }), undefined)
  assert.equal(normalizeWorkStyle('yolo'), undefined)
  assert.equal(normalizeWorkStyle(123), undefined)
})

test('prompt injects effective work style inside bot-identity without changing shared prefix', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const state = { prefs: {} }
  const bots = new Map([
    ['chief', { id: 'chief', name: 'Chief', role: 'Lead' }],
    ['dev', { id: 'dev', name: 'Dev', role: 'Engineer', workStyle: 'action' }],
    ['ops', { id: 'ops', name: 'Ops', role: 'SRE', workStyle: 'confirm' }],
  ])
  installPrompt({
    ctx,
    state,
    selfOf: id => (id === 'group-dev' ? 'dev' : id),
    botOf: id => bots.get(id),
    roomOf: () => undefined,
    isMain: id => id === 'chief',
  })
  const rules = id => ctx.sections.get('bot-team-rules').text({ agent: { id } })
  const identity = id => ctx.sections.get('bot-identity').text({ agent: { id } })

  // Shared static prefix stays byte-identical across Bots with different work styles.
  assert.equal(rules('chief'), rules('dev'))
  assert.equal(rules('dev'), rules('ops'))

  // Default is Align first; Dev overrides to Act first; group session matches own chat.
  assert.match(identity('chief'), /## Work style: Align first/)
  assert.match(identity('dev'), /## Work style: Act first/)
  assert.equal(identity('group-dev'), identity('dev'))

  // Flipping team default updates inheriting Bots (chief), while explicit overrides (ops) stay pinned.
  state.prefs.defaultWorkStyle = 'action'
  assert.match(identity('chief'), /## Work style: Act first/)
  assert.match(identity('ops'), /## Work style: Align first/)
})

test('host set-prefs, create-bot, update-bot, duplicate-bot, tools, and external API handle workStyle cleanly', async (t) => {
  const host = startHost()
  t.after(() => host.cleanup())

  // 1. set-prefs validates defaultWorkStyle atomically and stores non-default only.
  const badPref = await host.call('set-prefs', { defaultWorkStyle: 'turbo', theme: 'paper' })
  assert.equal(badPref.ok, false)
  assert.equal(host.rt.state.prefs.defaultWorkStyle, undefined)
  assert.equal(host.rt.state.prefs.theme, undefined)

  const setAction = await host.call('set-prefs', { defaultWorkStyle: 'action' })
  assert.equal(setAction.ok, true)
  assert.equal(host.rt.state.prefs.defaultWorkStyle, 'action')
  // Inheriting Bots receive a silent profile update note when team default changes.
  assert.ok(host.sent.some(entry => entry.sessionId === 'chief' && entry.target === 'update' && /work style is now "Act first"/i.test(String(entry.message))))
  assert.ok(host.sent.some(entry => entry.sessionId === 'dev' && entry.target === 'update' && /work style is now "Act first"/i.test(String(entry.message))))

  // A Bot with an explicit override must NOT receive a team-default update note.
  host.rt.state.bots.dev.workStyle = 'confirm'
  host.sent.length = 0
  const resetConfirm = await host.call('set-prefs', { defaultWorkStyle: 'confirm' })
  assert.equal(resetConfirm.ok, true)
  assert.equal(host.rt.state.prefs.defaultWorkStyle, undefined)
  assert.ok(host.sent.some(entry => entry.sessionId === 'chief' && entry.target === 'update' && /work style is now "Align first"/i.test(String(entry.message))))
  assert.equal(host.sent.some(entry => entry.sessionId === 'dev'), false)
  delete host.rt.state.bots.dev.workStyle
  host.sent.length = 0

  // 2. create-bot accepts explicit workStyle and rejects invalid values.
  const badCreate = await host.call('create-bot', { name: 'BadBot', workStyle: 'fast' })
  assert.equal(badCreate.ok, false)

  const created = await host.call('create-bot', { name: 'Builder', role: 'Dev', workStyle: 'action' })
  assert.equal(created.ok, true)
  assert.equal(created.value.workStyle, 'action')

  // 3. duplicate-bot preserves explicit workStyle.
  const dup = await host.call('duplicate-bot', { id: created.value.id })
  assert.equal(dup.ok, true)
  assert.equal(dup.value.workStyle, 'action')

  // 4. update-bot switches style, notifies the Bot, clears back to inherit (null), and rejects invalid.
  const badUpdate = await host.call('update-bot', { id: 'dev', workStyle: 'bogus' })
  assert.equal(badUpdate.ok, false)
  assert.equal(host.rt.state.bots.dev.workStyle, undefined)

  const toAction = await host.call('update-bot', { id: 'dev', workStyle: 'action' })
  assert.equal(toAction.ok, true)
  assert.equal(host.rt.state.bots.dev.workStyle, 'action')
  assert.ok(host.sent.some(entry => entry.sessionId === 'dev' && entry.target === 'update' && /work style is now "Act first"/i.test(String(entry.message))))

  const backToDefault = await host.call('update-bot', { id: 'dev', workStyle: null })
  assert.equal(backToDefault.ok, true)
  assert.equal(host.rt.state.bots.dev.workStyle, undefined)

  // 5. Team tools create_bot / update_bot / list_bots support work_style.
  const toolCreate = await host.tool('create_bot', { name: 'Scout', role: 'Research', instructions: 'Investigate.', work_style: 'action' }, 'chief')
  assert.match(toolCreate, /Created Scout/)
  const scout = host.rt.findBot('Scout')
  assert.equal(scout.workStyle, 'action')

  const listed = await host.tool('list_bots', {}, 'chief')
  assert.match(listed, /Scout \([^)]*work style: act first/)

  const toolUpdate = await host.tool('update_bot', { bot: 'Scout', work_style: 'default' }, 'chief')
  assert.match(toolUpdate, /Updated Scout/)
  assert.equal(scout.workStyle, undefined)

  // 6. External API allows team:manage create/update, maps invalid workStyle to HTTP 400 (bot/invalid),
  //    and reports sanitized workStyle + effectiveWorkStyle.
  const { service } = createApiRoutes(host.rt)
  const principal = {
    hasScope: () => true,
    canAccessBot: () => true,
    canAccessGroup: () => true,
    assertBotAccess: () => ({ ok: true }),
  }
  const captureApiStatus = async (fn) => {
    try {
      await fn()
      assert.fail('expected validation error')
    } catch (err) {
      let status = 0
      let payload = null
      const res = {
        headersSent: false,
        writableEnded: false,
        writeHead(code) { status = code },
        end(body) { payload = JSON.parse(String(body)) },
      }
      sendError(res, err)
      return { status, payload }
    }
  }
  const badApiCreate = await captureApiStatus(() => service.createBot(principal, { name: 'BadApiBot', workStyle: 'bogus' }))
  assert.equal(badApiCreate.status, 400)
  assert.equal(badApiCreate.payload?.error?.code, 'bot/invalid')

  const apiCreated = await service.createBot(principal, { name: 'ApiBot', role: 'Ops', workStyle: 'action' })
  assert.equal(apiCreated.workStyle, 'action')
  assert.equal(apiCreated.effectiveWorkStyle, 'action')

  const badApiUpdate = await captureApiStatus(() => service.updateBot(principal, apiCreated.id, { workStyle: 123 }))
  assert.equal(badApiUpdate.status, 400)
  assert.equal(badApiUpdate.payload?.error?.code, 'bot/invalid')

  const apiUpdated = await service.updateBot(principal, apiCreated.id, { workStyle: null })
  assert.equal(apiUpdated.workStyle, null)
  assert.equal(apiUpdated.effectiveWorkStyle, 'confirm')

  // 7. Dirty runtime values (e.g. workStyle: null or bogus string) do not break duplicateBot,
  //    do not suppress team-default silent update notes, and are sanitized in botSummary.
  host.rt.state.bots.dev.workStyle = null
  host.rt.state.bots.chief.kickoff = { pending: true }
  host.sent.length = 0
  const setActionAgain = await host.call('set-prefs', { defaultWorkStyle: 'action' })
  assert.equal(setActionAgain.ok, true)
  assert.ok(host.sent.some(entry => entry.sessionId === 'dev' && entry.target === 'update' && /work style is now "Act first"/i.test(String(entry.message))))
  assert.equal(host.sent.some(entry => entry.sessionId === 'chief'), false, 'Bot with pending kickoff skips silent update note')
  delete host.rt.state.bots.chief.kickoff

  host.rt.state.bots.dev.workStyle = 'stale_invalid_value'
  const dupDirty = await host.call('duplicate-bot', { id: 'dev' })
  assert.equal(dupDirty.ok, true)
  assert.equal(dupDirty.value.workStyle, undefined)
  const listedBots = service.listBots(principal)
  const devSummary = listedBots.bots.find(b => b.id === 'dev')
  assert.equal(devSummary.workStyle, null)
  assert.equal(devSummary.effectiveWorkStyle, 'action')
})

test('store load sanitizes invalid persisted bot.workStyle and prefs.defaultWorkStyle', async (t) => {
  const host = startHost({
    ...TEAM,
    bots: {
      chief: { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', instructions: '', workStyle: 'bogus', createdAt: 1 },
      dev: { id: 'dev', sessionId: 'dev', name: 'Dev', role: 'Engineer', instructions: '', workStyle: 'action', createdAt: 2 },
    },
    prefs: { defaultWorkStyle: 'confirm' },
  })
  t.after(() => host.cleanup())
  await host.rt.load()
  assert.equal(host.rt.state.bots.chief.workStyle, undefined)
  assert.equal(host.rt.state.bots.dev.workStyle, 'action')
  assert.equal(host.rt.state.prefs.defaultWorkStyle, undefined)
})

test('client createPayload, team-core persistPrefs, and WorkStyleSelect work end to end', async () => {
  const base = { name: 'Runner', look: { shape: 'whale', color: 'blue' }, model: 'mock/m1' }
  const inherited = createPayload(base)
  assert.equal(Object.hasOwn(inherited, 'workStyle'), false)

  const explicit = createPayload({ ...base, workStyle: 'action' })
  assert.equal(explicit.workStyle, 'action')

  const invalid = createPayload({ ...base, workStyle: 'unknown' })
  assert.equal(Object.hasOwn(invalid, 'workStyle'), false)

  const map = new Map()
  const storage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)) },
    removeItem: key => { map.delete(key) },
  }
  persistPrefs({ defaultWorkStyle: 'action' }, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultWorkStyle, 'action')
  persistPrefs({}, storage)
  assert.equal(createTeamStore({ storage }).roster.getSnapshot().prefs.defaultWorkStyle, undefined)

  const code = await loadBundle("export { WorkStyleSelect } from './src/client/work-style-select.js'")
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.document = { body: {} }
  try {
    const harness = makeReact()
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { WorkStyleSelect } = mod.exports
    const picks = []
    let current = undefined
    const draw = (prefs = {}) => harness.render(harness.React.createElement(WorkStyleSelect, {
      value: current,
      prefs,
      wide: true,
      onPick: (next) => { picks.push(next); current = next },
    }))
    let tree = draw({ defaultWorkStyle: 'action' })
    const trigger = findAll(tree, n => n.type === 'button' && n.props['aria-haspopup'] === 'listbox')[0]
    assert.ok(trigger)
    assert.match(textOf(trigger), /Default \(Act first\)/)
    assert.match(trigger.props.className, /bt-sel-wide/)
    trigger.props.onClick()
    tree = draw({ defaultWorkStyle: 'action' })
    const opts = findAll(tree, n => n.type === 'button' && n.props.role === 'option')
    assert.deepEqual(opts.map(textOf), ['Default (Act first)', 'Align first', 'Act first'])
    opts[1].props.onClick()
    assert.deepEqual(picks, ['confirm'])
    tree = draw({ defaultWorkStyle: 'action' })
    const reopen = findAll(tree, n => n.type === 'button' && n.props['aria-haspopup'] === 'listbox')[0]
    assert.equal(textOf(reopen), 'Align first')
    reopen.props.onClick()
    tree = draw({ defaultWorkStyle: 'action' })
    findAll(tree, n => n.type === 'button' && n.props.role === 'option')[0].props.onClick()
    assert.deepEqual(picks, ['confirm', null])
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
  }
})

test('GeneralPage New Bots section saves team defaultWorkStyle and respects readOnly', async () => {
  const code = await loadBundle("export { GeneralPage } from './src/client/settings.js'")
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} }
  globalThis.document = { body: { dataset: {} }, querySelector: () => null, querySelectorAll: () => [] }
  try {
    const harness = makeReact()
    const primitivesStub = {
      IconAgentPresetOutlineMedium: () => null,
      IconArchiveOutlineMedium: () => null,
      IconSettingsOutlineMedium: () => null,
      IconUserOutlineMedium: () => null,
    }
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub
        : id === 'react-dom' ? { createPortal: el => el }
        : harness.React
    ))
    const { GeneralPage } = mod.exports
    const saved = []
    let prefs = {}
    const baseRoster = {
      bots: [{ id: 'chief', name: 'Chief', role: 'Lead', model: 'mock/m1' }],
      byId: { chief: { id: 'chief', name: 'Chief', role: 'Lead', model: 'mock/m1' } },
      mainBotId: 'chief',
      mainBotIds: ['chief'],
      rooms: [],
      roomsById: {},
      models: [{ ref: 'mock/m1', provider: 'mock', id: 'm1', name: 'Mock 1' }],
      defaultModel: 'mock/m1',
      prefs,
    }
    const actions = {
      presets: async () => ({ presets: [] }),
      folders: async () => ({ team: '/tmp/team', data: '/tmp/data' }),
      setPrefs: async (patch) => { saved.push(patch); prefs = { ...prefs, ...patch } },
    }
    const draw = (extra = {}) => harness.render(harness.React.createElement(GeneralPage, {
      roster: { ...baseRoster, prefs, ...extra }, actions, run: p => p,
    }))
    const tree = draw()
    const row = findAll(tree, n => n.props?.['data-setting'] === 'default-work-style')[0]
    assert.ok(row, 'New Bots section renders default-work-style row')
    const buttons = findAll(row, n => n.type === 'button')
    assert.deepEqual(buttons.map(textOf), ['Align first', 'Act first'])
    assert.equal(buttons[0].props['aria-pressed'], true)
    assert.equal(buttons[1].props['aria-pressed'], false)
    buttons[1].props.onClick()
    assert.deepEqual(saved, [{ defaultWorkStyle: 'action' }])

    const roTree = draw({ readOnly: true })
    const roRow = findAll(roTree, n => n.props?.['data-setting'] === 'default-work-style')[0]
    const roButtons = findAll(roRow, n => n.type === 'button')
    assert.equal(roButtons[0].props.disabled, true)
    assert.equal(roButtons[1].props.disabled, true)
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
  }
})

test('settings-intent exposes team default-work-style and per-Bot work-style controls', async () => {
  const code = await loadBundle(`
    export { intentCatalog, intentSpecs, saveChanges, valueText } from './src/client/settings-intent-model.js'
    export { cleanSpecs, acceptValue } from './src/shared/settings-intent.js'
  `)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => ({}))
  const { intentCatalog, intentSpecs, saveChanges, valueText, cleanSpecs, acceptValue } = mod.exports

  const prefSaves = []
  const botSaves = []
  const roster = {
    bots: [{ id: 'chief', name: 'Chief', role: 'Lead', model: 'mock/m1', workStyle: 'action' }],
    byId: { chief: { id: 'chief', name: 'Chief', role: 'Lead', model: 'mock/m1', workStyle: 'action' } },
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    rooms: [],
    roomsById: {},
    models: [{ ref: 'mock/m1', provider: 'mock', id: 'm1', name: 'Mock 1' }],
    defaultModel: 'mock/m1',
    prefs: { defaultWorkStyle: 'confirm' },
  }
  const actions = {
    setPrefs: async patch => { prefSaves.push(patch) },
    updateBot: async (id, patch) => { botSaves.push({ id, patch }) },
  }
  const catalog = intentCatalog({ roster, actions })
  const specs = cleanSpecs(intentSpecs(catalog))

  const teamSpec = specs.get('default-work-style')
  assert.ok(teamSpec, 'default-work-style survives cleanSpecs')
  assert.deepEqual(teamSpec.options.map(([id]) => id), ['confirm', 'action'])
  assert.deepEqual(acceptValue(teamSpec, 'action'), { value: 'action' })
  assert.equal(acceptValue(teamSpec, 'invalid'), undefined)

  const botSpec = specs.get('bot:chief:work-style')
  assert.ok(botSpec, 'bot:chief:work-style survives cleanSpecs')
  assert.deepEqual(botSpec.options.map(([id]) => id), ['default', 'confirm', 'action'])
  assert.deepEqual(acceptValue(botSpec, 'default'), { value: 'default' })
  assert.equal(valueText(catalog.controls.get('bot:chief:work-style'), 'default'), 'Default (Align first)')

  const res = await saveChanges([
    { control: catalog.controls.get('default-work-style'), value: 'action' },
    { control: catalog.controls.get('bot:chief:work-style'), value: 'default' },
  ])
  assert.equal(res.failed.length, 0)
  assert.deepEqual(prefSaves, [{ defaultWorkStyle: 'action' }])
  assert.deepEqual(botSaves, [{ id: 'chief', patch: { workStyle: null } }])
})
