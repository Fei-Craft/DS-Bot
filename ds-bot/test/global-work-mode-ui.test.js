import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { WorkerRoutingSection } from './src/client/worker-settings.js'",
      "export { settingControls } from './src/client/settings-intent-model.js'",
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

const slots = []
let idx = 0
let concrete = null
let props = {}
let pendingEffects = []
let rendering = false
let needsRerender = false

const depsChanged = (prev, next) => {
  if (!prev || !next || prev.length !== next.length) return true
  return prev.some((value, i) => !Object.is(value, next[i]))
}

const expand = (node) => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

const flushEffects = () => {
  const queue = pendingEffects
  pendingEffects = []
  for (const run of queue) run()
}

const rerender = () => {
  if (rendering) {
    needsRerender = true
    return
  }
  let passes = 0
  do {
    needsRerender = false
    rendering = true
    idx = 0
    try {
      concrete = expand(mod.exports.WorkerRoutingSection(props))
    } finally {
      rendering = false
    }
    flushEffects()
    passes += 1
  } while (needsRerender && passes < 20)
}

const resetSlots = () => {
  for (const slot of slots) {
    if (slot && typeof slot.cleanup === 'function') slot.cleanup()
  }
  slots.length = 0
  pendingEffects = []
}

const scheduleEffect = (fn, deps) => {
  const i = idx++
  const prev = slots[i]
  if (!prev || depsChanged(prev.deps, deps)) {
    const entry = { deps, cleanup: prev?.cleanup }
    slots[i] = entry
    pendingEffects.push(() => {
      if (typeof entry.cleanup === 'function') entry.cleanup()
      const cleanup = fn()
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    })
  }
}

const react = {
  createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
  Fragment: 'fragment',
  useCallback: fn => fn,
  useMemo: make => make(),
  useEffect: scheduleEffect,
  useLayoutEffect: scheduleEffect,
  useId: () => ':r0:',
  useState: (init) => {
    const i = idx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (value) => {
      const next = typeof value === 'function' ? value(slots[i]) : value
      if (Object.is(next, slots[i])) return
      slots[i] = next
      rerender()
    }]
  },
  useRef: (current) => {
    const i = idx++
    if (!(i in slots)) slots[i] = { current }
    return slots[i]
  },
}

const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  setTimeout,
  clearTimeout,
  window: { matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {} },
  document: { documentElement: { style: {} } },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: n => n } : {}),
})

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}

const collect = (match, root = concrete) => {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(root)
  return out
}

const render = (nextProps) => {
  resetSlots()
  props = {
    roster: { models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }], bots: [], prefs: {} },
    actions: { setPrefs: async () => ({}) },
    run: task => Promise.resolve(task).then(() => true, () => false),
    readOnly: false,
    ...nextProps,
  }
  rerender()
}

test('WorkerRoutingSection omits Work mode toggle and exposes Worker model + Profiles cleanly', () => {
  render({
    roster: {
      models: [{ ref: 'ds/flash', name: 'Flash', providerName: 'DS' }],
      bots: [{ id: 'chief', name: 'Chief', model: 'ds/flash' }],
      prefs: {
        workerConfig: {
          defaultModel: 'ds/flash',
          profiles: [{ id: 'coding', name: 'Coding', model: 'ds/flash', description: 'Code changes' }],
        },
      },
    },
  })

  const text = flatten(concrete).join(' ')
  assert.equal(collect(n => n.props?.['data-setting'] === 'default-work-mode').length, 0)
  assert.equal(collect(n => n.props?.['data-default-work-mode'] !== undefined).length, 0)
  assert.doesNotMatch(text, /Work mode|Work directly/)
  assert.equal(collect(n => n.props?.['data-setting'] === 'worker-default-executor').length, 1)
  assert.match(text, /Worker model/)
  assert.match(text, /Coding/)
  assert.match(text, /Add profile/)
})

test('settingControls omits default-work-mode under unified Router architecture', () => {
  const controls = mod.exports.settingControls({
    roster: { bots: [], rooms: [], models: [], prefs: {} },
    actions: { setPrefs: async () => ({}) },
  })
  assert.equal(controls.has('default-work-mode'), false)
})
