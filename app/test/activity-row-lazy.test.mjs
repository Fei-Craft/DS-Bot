// Regression tests for #4456 / PR #4641 R8 review finding:
// A transient chunk import failure in activity-row-lazy.js must not permanently cache
// the rejected promise or leave React.lazy stuck in its rejected payload; a later retry
// (via enclosing error boundary retry or chat-switch remount) must invoke the loader again.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

const require = createRequire(import.meta.url)
const appDir = fileURLToPath(new URL('..', import.meta.url))
const repoDir = appDir.replace(/app\/$/, '')

async function loadBundledLazyFresh() {
  const { outputFiles } = await build({
    entryPoints: ['ds-bot/src/client/activity-row-lazy.js'],
    absWorkingDir: repoDir,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    nodePaths: [`${appDir}node_modules`],
    plugins: [{
      name: 'defer-activity-row-chunk',
      setup(bundler) {
        bundler.onLoad({ filter: /activity-row-lazy\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8')
          const patched = src.replace("import('./activity-row.js')", 'globalThis.__TEST_LOAD_ACTIVITY_ROW__()')
          assert.notEqual(patched, src, 'expected dynamic import of activity-row.js in activity-row-lazy.js')
          return { contents: patched, loader: 'js' }
        })
      },
    }],
  })
  const React = require('react')
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(
    (id) => {
      if (id === 'react') return React
      throw new Error(`Unexpected require: ${id}`)
    },
    mod,
    mod.exports,
  )
  return mod.exports
}

class TestBoundary extends require('react').Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error) {
    return { error }
  }
  render() {
    if (this.state.error) return require('react').createElement('div', { className: 'test-error-fallback' }, 'Boundary fallback')
    return this.props.children
  }
}

function setupReactDom() {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const React = require('react')
  const { createRoot } = require('react-dom/client')
  return { React, createRoot }
}

test('#4456 R8: failed activity chunk re-imports and renders after enclosing error boundary retry', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator, reducedMotion } = await loadBundledLazyFresh()
  assert.equal(typeof ActivityIndicator, 'function')
  assert.equal(typeof reducedMotion, 'function', 'reducedMotion remains a synchronous export')

  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  let loadCalls = 0
  let shouldFail = true
  globalThis.__TEST_LOAD_ACTIVITY_ROW__ = () => {
    loadCalls += 1
    if (shouldFail) return Promise.reject(new Error(`transient chunk load failed #${loadCalls}`))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const boundaryRef = React.createRef()
  const origErr = console.error
  console.error = () => {}
  try {
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { ref: boundaryRef }, React.createElement(ActivityIndicator, { state: 'first' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(loadCalls, 1)
    assert.ok(container.querySelector('.test-error-fallback'), 'outer boundary caught initial chunk rejection')

    // Same boundary instance retries (like SlotErrorBoundary Retry clearing its error state).
    shouldFail = false
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(loadCalls, 2, 'boundary retry must re-invoke the chunk loader')
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'first')
  } finally {
    console.error = origErr
    delete globalThis.__TEST_LOAD_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('#4456 R8: failed activity chunk re-imports when chat switch remounts the boundary subtree', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator, reducedMotion } = await loadBundledLazyFresh()
  assert.equal(typeof reducedMotion, 'function')

  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  let loadCalls = 0
  let shouldFail = true
  globalThis.__TEST_LOAD_ACTIVITY_ROW__ = () => {
    loadCalls += 1
    if (shouldFail) return Promise.reject(new Error(`transient chunk load failed #${loadCalls}`))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const origErr = console.error
  console.error = () => {}
  try {
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { key: 'chat-a' }, React.createElement(ActivityIndicator, { state: 'chat-a' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(loadCalls, 1)
    assert.ok(container.querySelector('.test-error-fallback'))

    // User switches chats (remounts HeaderPill subtree with a new key) after the transient failure.
    shouldFail = false
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { key: 'chat-b' }, React.createElement(ActivityIndicator, { state: 'chat-b' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(loadCalls, 2, 'chat switch remount after failure must call import() again')
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'chat-b')
  } finally {
    console.error = origErr
    delete globalThis.__TEST_LOAD_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})
