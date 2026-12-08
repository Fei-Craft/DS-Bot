import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(repoRoot, 'ds-bot', 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

const { outputFiles } = await build({
  entryPoints: [join(repoRoot, 'ds-bot', 'src', 'client', 'header.js')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/*'],
})

const primitives = new Proxy({}, { get: (_target, name) => (name === '__esModule' ? false : () => null) })
const mod = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, (id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  if (id.startsWith('@deepseek-ai/')) return primitives
  return req(id)
})
const { HeaderPill } = mod.exports

function store(initial) {
  let value = initial
  const listeners = new Set()
  const use = select => React.useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, () => select(value))
  use.set = (next) => {
    value = next
    for (const listener of listeners) listener()
  }
  return use
}

// The desktop keeps one HeaderPill mounted per Bot and only moves `sessionId` to each new part.
test('a header kept mounted across clean parts shows one Earlier messages button', async () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'http://localhost/', pretendToBeVisual: true })
  const names = ['window', 'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'HTMLElement', 'Element', 'Node']
  const saved = Object.fromEntries([...names, 'IS_REACT_ACT_ENVIRONMENT'].map(name => [name, globalThis[name]]))
  Object.assign(globalThis, Object.fromEntries(names.map(name => [name, name === 'window' ? dom.window : dom.window[name]])), { IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const roster = (parts) => {
    const bot = { id: 'chief', name: 'Chief', sessionId: parts.at(-1), parts: parts.slice(0, -1), cleanParts: parts.slice(0, -1) }
    return { byId: Object.fromEntries([['chief', bot], ...parts.map(part => [part, bot])]), roomsById: {}, bots: [bot], exchangeTurns: {} }
  }
  const useRoster = store(roster(['p1']))
  const empty = store({})
  const props = sessionId => ({
    sessionId,
    useRoster,
    useSessions: store({ byId: {} }),
    useSessionStatus: store(new Map()),
    useSession: empty,
    useActivity: empty,
    useMemoryNews: empty,
    useTurnClock: empty,
    useUi: empty,
    useLive: empty,
    actions: new Proxy({}, { get: (_target, name) => (name === 'then' ? undefined : () => undefined) }),
    showCleanHistory: true,
  })
  const earlierButtons = () => [...dom.window.document.querySelectorAll('button')].filter(button => button.textContent === 'Earlier messages').length
  const root = createRoot(dom.window.document.getElementById('root'))
  try {
    act(() => root.render(React.createElement(HeaderPill, props('p1'))))
    assert.equal(earlierButtons(), 0)
    const parts = ['p1']
    for (const next of ['p2', 'p3', 'p4']) {
      parts.push(next)
      act(() => {
        useRoster.set(roster(parts))
        root.render(React.createElement(HeaderPill, props(next)))
      })
      assert.equal(earlierButtons(), 1, `after moving to ${next}`)
    }
  } finally {
    act(() => root.unmount())
    Object.assign(globalThis, saved)
    dom.window.close()
  }
})
