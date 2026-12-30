import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(ROOT, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const { outputFiles } = await build({
  stdin: { contents: "export { HeaderPill } from './src/client/header.js'; export { ApprovalCard } from './src/client/member-status.js'", resolveDir: ROOT },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle,
  requestAnimationFrame: dom.window.requestAnimationFrame, cancelAnimationFrame: dom.window.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} disconnect() {} },
})
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const load = createRequire(import.meta.url)
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
const client = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), client, client.exports)
const { ApprovalCard, HeaderPill } = client.exports

const hook = value => select => select(value)
const mount = (t) => {
  const box = document.body.appendChild(document.createElement('div'))
  const root = createRoot(box)
  t.after(async () => { await act(async () => root.unmount()); box.remove() })
  return { box, show: node => act(async () => root.render(node)) }
}
const press = node => act(async () => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })))

test('the pill with Workers under way is one button that opens the panel', async (t) => {
  const calls = []
  const actions = new Proxy({}, { get: (_, name) => (...args) => { if (!String(name).endsWith('Visit')) calls.push([name, ...args]) } })
  const header = (...titles) => {
    const bot = { id: 'a', name: 'Chief', sessionId: 'a', workers: titles.map(id => ({ id, botId: 'a', title: id, status: 'running', revision: 1, updatedAt: 1, pending: 0 })) }
    return h(HeaderPill, {
      sessionId: 'a', actions, useRoster: hook({ byId: { a: bot }, roomsById: {}, bots: [bot], exchangeTurns: {}, questions: {}, models: [], prefs: {} }),
      useSessions: hook({ byId: {} }), useSessionStatus: hook(new Map()), useSession: hook({}), useActivity: hook({}), useMemoryNews: hook({}),
      useTurnClock: hook({}), useUi: hook({}), useLive: hook({}), useWork: hook({}), useComputer: hook({ asks: {} }),
    })
  }
  const { box, show } = mount(t)
  for (const titles of [['one'], ['one', 'two']]) {
    await show(header(...titles))
    assert.equal(box.querySelector('.bt-island'), null)
    const [pill, ...others] = box.querySelectorAll('button')
    assert.deepEqual([pill.className, others.length], ['bt-pill', 0])
    assert.match(document.getElementById(pill.getAttribute('aria-describedby')).textContent, /^one · /)
    calls.length = 0
    await press(box.querySelector('.bt-pill-work-dot').parentElement)
    assert.deepEqual(calls, [['toggleDetails', 'a', false, 'workers']])
  }
  await show(header())
  assert.equal(box.querySelector('.bt-pill').hasAttribute('aria-describedby'), false)
})

test('a group Worker\'s approval opens the Worker in its group, a Bot\'s in its chat', async (t) => {
  for (const [roomId, subject] of [['r1', 'r1'], [undefined, 'member-session']]) {
    const opened = []
    const { box, show } = mount(t)
    await show(h(ApprovalCard, {
      approval: { id: 'ap', botId: 'a', sessionId: 'worker-session', ownerSessionId: 'member-session', roomId, workerId: 'w', workerTitle: 'Draft', tool: 'bash', answerable: true },
      bot: { id: 'a', name: 'Chief' }, actions: { openWorker: (...args) => opened.push(args) },
    }))
    await press([...box.querySelectorAll('button')].find(button => button.textContent.includes('Draft')))
    assert.deepEqual(opened, [[subject, { id: 'w', title: 'Draft' }]])
  }
})
