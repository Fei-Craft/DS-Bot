import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { changeWorkerConfig, workerRoute } from '../src/host/worker-routing.js'
import { workerEffort } from '../src/shared/worker-effort.js'

const { outputFiles } = await build({
  stdin: { contents: "export { WorkerRoutingSection } from './src/client/worker-settings.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/*'],
})

const slots = []
let at = 0
const slot = init => (slots[at] ??= { value: typeof init === 'function' ? init() : init })
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: 'fragment',
  useState: (init) => {
    const own = slot(init)
    at += 1
    return [own.value, (next) => { own.value = typeof next === 'function' ? next(own.value) : next }]
  },
  useRef: (init) => {
    const own = slot(() => ({ current: init }))
    at += 1
    return own.value
  },
  useMemo: fn => fn(),
  useEffect() {},
}
const stub = new Proxy({}, { get: (_, name) => react[name] ?? (() => null) })
const mod = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(() => stub, mod, mod.exports)

const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (!node || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.props?.children, match)]
}
const render = (type, props) => {
  slots.length = 0
  return () => { at = 0; return type(props) }
}
/** The model menu a row or a form draws, with what it hands back on a pick. */
const menusIn = tree => find(tree, node => typeof node.props?.pick === 'function' && 'effort' in node.props).map(node => node.type(node.props).props)

const roster = workerConfig => ({ bots: [], models: [{ ref: 'p/m', name: 'M' }, { ref: 'p/n', name: 'N' }], prefs: { workerConfig } })
const profile = { id: 'coding', name: 'Coding', model: 'p/m', effort: 'max', agentPreset: 'code', description: '' }

const tick = () => new Promise(resolve => setImmediate(resolve))
/** The section on a host that applies each change only when told to; `false` refuses it. */
const slowSection = (config) => {
  const host = { config, sent: [] }
  const answers = []
  const props = {
    roster: roster(config), run: value => value,
    actions: {
      setPrefs: ({ workerChange }) => new Promise((resolve) => {
        host.sent.push(workerChange)
        answers.push((ok) => {
          if (ok !== false) host.config = changeWorkerConfig(host.config, JSON.parse(JSON.stringify(workerChange)))
          resolve(ok)
        })
      }),
    },
  }
  const section = render(mod.exports.WorkerRoutingSection, props)
  return { host, section, show: (next) => { props.roster = roster(next); section() }, answer: async (at, ok) => { answers[at](ok); await tick() } }
}

test('the default Worker keeps its thinking level until its model changes', () => {
  const start = { defaultModel: 'p/m', defaultEffort: 'high', profiles: [profile] }
  const after = change => changeWorkerConfig(start, change)
  assert.deepEqual(after({ model: 'p/m', effort: 'max' }), { ...start, defaultEffort: 'max' })
  assert.deepEqual(after({ model: 'p/m', effort: null }), { defaultModel: 'p/m', profiles: [profile] })
  assert.deepEqual(after({ model: 'p/m' }), start)
  assert.deepEqual(after({ model: 'p/n' }), { defaultModel: 'p/n', profiles: [profile] })
  assert.deepEqual(after({ model: null }), { profiles: [profile] })
  assert.deepEqual(after({ model: 'p/n', effort: 'low' }), start, 'a level for a model that is gone changes nothing')
})

test('a profile change leaves the rest of the config alone', () => {
  const start = { defaultModel: 'p/m', defaultEffort: 'high', profiles: [profile] }
  const other = { id: 'research', name: 'Research', model: 'p/n', description: '' }
  const both = changeWorkerConfig(start, { add: other })
  assert.deepEqual(both, { ...start, profiles: [profile, other] })
  assert.deepEqual(changeWorkerConfig(both, { edit: { ...profile, effort: 'low' } }), { ...start, profiles: [{ ...profile, effort: 'low' }, other] })
  assert.deepEqual(changeWorkerConfig(both, { edit: { ...profile, id: ' CODING ', effort: 'medium' } }), { ...start, profiles: [{ ...profile, effort: 'medium' }, other] }, 'edit normalizes profile id before matching')
  assert.deepEqual(changeWorkerConfig(both, { remove: ' CODING ' }), { ...start, profiles: [other] }, 'remove normalizes profile id before filtering')
  assert.deepEqual(changeWorkerConfig(both, { remove: 'coding' }), { ...start, profiles: [other] })
  assert.deepEqual(changeWorkerConfig({ profiles: [] }, { edit: profile }), { profiles: [profile] }, 'saving a profile another window removed keeps it')
  assert.deepEqual(changeWorkerConfig(undefined, { add: profile }), { profiles: [profile] })
  assert.throws(() => changeWorkerConfig(start, { add: profile }), /Duplicate/)
  for (const bad of [null, {}, { effort: 'max' }, 'x']) assert.throws(() => changeWorkerConfig(start, bad), /Invalid/)
})

test('picks go out one at a time and the last one stands', async () => {
  const { host, section, answer } = slowSection({ defaultModel: 'p/m' })
  const [menu] = menusIn(section())
  void menu.onPickEffort('max')
  void menu.onPick('p/n')
  // The slider of the model that is gone by then still has a level to send.
  void menu.onPickEffort('low')
  await tick()
  assert.equal(host.sent.length, 1)
  await answer(0)
  assert.equal(host.config.defaultEffort, 'max')
  await answer(1)
  await answer(2)
  assert.deepEqual(host.config, { defaultModel: 'p/n', profiles: [] })
})

test('an old roster or another window never makes a pick undo what the host has', async () => {
  const { host, section, show, answer } = slowSection({ defaultModel: 'p/m' })
  void menusIn(section())[0].onPick('p/n')
  await tick()
  await answer(0)
  host.config = changeWorkerConfig(host.config, { add: profile })
  show({ defaultModel: 'p/m' })
  void menusIn(section())[0].onStageEngineSwitch({ target: 'local-codex-cli/default' })
  await tick()
  await answer(1)
  assert.deepEqual(host.config, { defaultModel: 'local-codex-cli/default', profiles: [profile] })
})

test('a save that failed leaves nothing in the next one', async () => {
  const { host, section, answer } = slowSection({ defaultModel: 'p/m', defaultEffort: 'high' })
  const [menu] = menusIn(section())
  void menu.onPick('p/n')
  void menu.onPickEffort('max')
  await tick()
  await answer(0, false)
  await answer(1)
  assert.deepEqual(host.config, { defaultModel: 'p/m', defaultEffort: 'max', profiles: [] })
})

test('a rejected save does not brick subsequent Worker settings saves', async () => {
  const saved = []
  let failNext = true
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster({ defaultModel: 'p/m' }),
    run: value => value,
    actions: {
      setPrefs: async ({ workerChange }) => {
        if (failNext) {
          failNext = false
          throw new Error('network down')
        }
        saved.push(workerChange)
      },
    },
  })
  const [menu] = menusIn(section())
  await assert.rejects(() => menu.onPick('p/n'), /network down/)
  await menu.onPick('p/n')
  assert.deepEqual(saved, [{ model: 'p/n' }])
})

test('a profile saves the level picked in its form, clears level on model switch, and keeps it on same-model re-pick', async () => {
  const saved = []
  const section = render(mod.exports.WorkerRoutingSection, {
    roster: roster({ profiles: [profile] }), run: value => value,
    actions: { setPrefs: async ({ workerChange }) => { saved.push(workerChange) } },
  })
  find(section(), node => node.props?.['aria-label'] === 'Edit: Coding')[0].props.onClick()
  const [form] = find(section(), node => node.props?.current?.id === 'coding')
  const draw = render(form.type, form.props)
  assert.equal(menusIn(draw())[0].bot.effort, 'max')
  // Re-picking the same model preserves the current effort.
  menusIn(draw())[0].onPick('p/m')
  assert.equal(menusIn(draw())[0].bot.effort, 'max')
  // Picking a different model clears effort so the new model starts at its own default.
  menusIn(draw())[0].onPick('p/n')
  assert.equal(menusIn(draw())[0].bot.effort, undefined)
  // Picking an effort for the new model applies cleanly and saves.
  menusIn(draw())[0].onPickEffort('low')
  assert.equal(menusIn(draw())[0].bot.effort, 'low')
  find(draw(), node => node.props?.className === 'bt-send bt-soft-sm')[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(saved, [{ edit: { ...profile, model: 'p/n', effort: 'low' } }])
})

test('ModelMenu keys EffortBar on the selected model so switching models resets slider state', () => {
  const src = readFileSync(new URL('../src/client/model-menu.js', import.meta.url), 'utf8')
  const keyedMatches = src.match(/h\(EffortBar,\s*\{\s*key:\s*picker\.current\s*\?\?\s*''/g) ?? []
  assert.equal(keyedMatches.length, 2, 'both PopupModelMenu and InlineModelMenu must key EffortBar on picker.current')
})

test('a Worker runs at the level Settings shows for it', () => {
  const bot = { model: 'p/m', effort: 'max' }
  const level = (config, args) => workerRoute(bot, config, args).effort
  const plain = { id: 'plain', model: 'p/m' }
  assert.equal(level({}), 'max')
  assert.equal(workerEffort({ bot: {} }), undefined, 'a Bot without a model has no level yet')
  assert.equal(workerEffort({ bot: { effort: 'max' } }), undefined)
  assert.equal(workerEffort({ bot: {}, config: { defaultEffort: 'high' } }), undefined)
  assert.equal(level({ defaultModel: 'p/m' }), undefined)
  assert.equal(level({ defaultModel: 'p/m', defaultEffort: 'low' }), 'low')
  assert.equal(level({ defaultModel: 'p/m', defaultEffort: 'low', profiles: [plain] }, { profile: 'plain' }), undefined)
  assert.equal(level({ profiles: [{ ...plain, effort: 'high' }] }, { profile: 'plain' }), 'high')
})
