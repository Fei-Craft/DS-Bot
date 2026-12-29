import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `export { ImPage } from './im-page.js'`,
    resolveDir: fileURLToPath(new URL('../src/client', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

function createHarness() {
  let current
  const listeners = new Map()
  const slot = (make) => {
    const index = current.index++
    return current.slots[index] ??= make()
  }
  const effect = (make, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
      current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
    }
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    createContext: v => ({ Provider: () => null, _currentValue: v }),
    useContext: ctx => ctx?._currentValue,
    useState: (initial) => {
      const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
    },
    useRef: initial => slot(() => ({ current: initial })),
    useEffect: effect,
    useLayoutEffect: effect,
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
    memo: c => c,
    forwardRef: c => c,
  }
  const fakeWindow = {
    innerWidth: 1200,
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      return {}
    },
    window: fakeWindow,
    document: { body: {}, querySelectorAll: () => [] },
    ResizeObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout,
    clearTimeout,
  })

  const capturedModelMenus = []
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.flatMap((child, idx) => expand(child, `${path}.${idx}`))
    if (node === null || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      if (node.type.name === 'ModelMenu') capturedModelMenus.push(node.props)
      const compPath = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      let compState = current.tree.get(compPath)
      if (!compState) {
        compState = { slots: [], index: 0, effects: current.effects, tree: current.tree }
        current.tree.set(compPath, compState)
      }
      compState.index = 0
      const prev = current
      current = compState
      const rendered = node.type(node.props)
      current = prev
      return expand(rendered, compPath)
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children, path) } }
  }

  const mount = (Component, props) => {
    const instance = {
      tree: new Map(),
      slots: [],
      effects: [],
      props,
      render(next = instance.props) {
        instance.props = next
        instance.index = 0
        current = instance
        const out = expand({ type: Component, props: next }, 'root')
        current = undefined
        for (const run of instance.effects.splice(0)) run()
        return out
      },
    }
    return instance
  }

  return { ImPage: mod.exports.ImPage, mount, capturedModelMenus }
}

const allNodes = (node, check) => {
  if (Array.isArray(node)) return node.flatMap(child => allNodes(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...allNodes(node.props?.children, check)]
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.props?.children)
  return ''
}

test('ImPage renders Reply filtering model picker and per-chat AI reply filter controls', async () => {
  const { ImPage, mount, capturedModelMenus } = createHarness()
  const calls = []
  const baseRoster = {
    bots: [{ id: 'a', name: 'Chief', color: 'deepseek' }],
    rooms: [{ id: 'r1', name: 'Ops' }],
    models: [
      { ref: 'mock/default', provider: 'mock', providerName: 'Mock', id: 'default', name: 'Mock Default' },
      { ref: 'mock/fast', provider: 'mock', providerName: 'Mock', id: 'fast', name: 'Mock Fast' },
      { ref: 'local-claude-code/default', provider: 'local-claude-code', providerName: 'Claude Code', id: 'default', name: 'Claude Code CLI' },
    ],
    defaultModel: 'mock/default',
    prefs: { imReplyModel: 'mock/fast' },
    imStatus: { im_1: { state: 'ready' } },
    im: {
      platforms: ['telegram'],
      connections: [{
        id: 'im_1',
        platform: 'telegram',
        account: { id: 'b1', name: '@opsbot' },
        botId: 'a',
        enabled: true,
        paired: [{ id: 'u1', name: 'Alice' }],
        requests: [],
        chats: {
          'dm-u1': { kind: 'direct', title: 'Alice' },
          g1: { kind: 'group', title: 'Prod Group', target: { roomId: 'r1' }, aiFilter: true, aiFilterPrompt: 'Only errors' },
        },
      }],
    },
  }
  const actions = {
    setPrefs: body => { calls.push(['setPrefs', JSON.parse(JSON.stringify(body))]); return Promise.resolve() },
    imChat: (id, body) => { calls.push(['imChat', id, JSON.parse(JSON.stringify(body))]); return Promise.resolve() },
  }

  const inst = mount(ImPage, { roster: baseRoster, actions })
  const rootTree = inst.render()
  assert.ok(textOf(rootTree).includes('Reply filtering'))
  assert.ok(textOf(rootTree).includes('Reply filter model'))

  // Reply filter ModelMenu receives only API models and filters out local CLI routes.
  assert.equal(capturedModelMenus.length, 1)
  assert.deepEqual(capturedModelMenus[0].roster.models.map(m => m.ref), ['mock/default', 'mock/fast'])

  // Reset button clears imReplyModel back to team default.
  const resetBtn = allNodes(rootTree, n => n.type === 'button' && textOf(n) === 'Follow team default')[0]
  assert.ok(resetBtn)
  resetBtn.props.onClick()
  assert.deepEqual(calls.at(-1), ['setPrefs', { imReplyModel: null }])

  // Open connection detail view.
  const botRow = allNodes(rootTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-im-bot'))[0]
  assert.ok(botRow)
  botRow.props.onClick()
  const detailTree = inst.render()

  // Both Direct and Group chats expose an AI reply filter switch.
  const switches = allNodes(detailTree, n => n.props?.role === 'switch' && n.props?.['aria-label'] === 'AI reply filter')
  assert.equal(switches.length, 2)
  assert.equal(switches[0].props['aria-checked'], false)
  assert.equal(switches[1].props['aria-checked'], true)

  // Toggle AI reply filter on for the direct chat (`useRun` sets busy until the action promise chain settles).
  switches[0].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.at(-1), ['imChat', 'im_1', { chatKey: 'dm-u1', aiFilter: true }])

  // Group chat with aiFilter: true renders the expanded prompt textarea and saves edited prompt on blur.
  const settledTree = inst.render()
  const textareas = allNodes(settledTree, n => n.type === 'textarea')
  assert.equal(textareas.length, 1)
  assert.equal(textareas[0].props.value, 'Only errors')
  textareas[0].props.onChange({ target: { value: '  Only final outcomes  ' } })
  const editedTree = inst.render()
  const editedTextarea = allNodes(editedTree, n => n.type === 'textarea')[0]
  editedTextarea.props.onBlur()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.at(-1), ['imChat', 'im_1', { chatKey: 'g1', aiFilterPrompt: 'Only final outcomes' }])
})
