// Regression tests for #4456 / PR #4641 R8 review findings:
// 1. A transient chunk import failure must clear the rejected promise and React.lazy cache.
// 2. Retry must also cache-bust the chunk URL (?retry=N) to bypass Chromium's module map
//    failed-fetch cache (matching the repo's ChatErrorBoundary retry contract).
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
          // Literal initial import must always be present and captured into the test URL hook.
          let patched = src.replace("import('./activity-row.js')", "globalThis.__TEST_IMPORT_ACTIVITY_ROW__('./activity-row.js')")
          assert.notEqual(patched, src, 'expected literal dynamic import of activity-row.js in activity-row-lazy.js')
          // Cache-busted retry branch (optional so the unfixed revision still bundles and fails on behavior).
          patched = patched.replace(
            /import\(\s*\/\*\s*@vite-ignore\s*\*\/\s*([^()]+(?:\([^()]*\))?[^()]*)\s*\)/g,
            'globalThis.__TEST_IMPORT_ACTIVITY_ROW__($1)',
          )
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
    if (this.state.error) return require('react').createElement('div', { className: 'test-error-fallback' }, 'ChatErrorBoundary fallback')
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

function mockResourceEntries(names) {
  const orig = globalThis.performance.getEntriesByType
  globalThis.performance.getEntriesByType = (type) => (type === 'resource' ? names.map(name => ({ name })) : orig.call(globalThis.performance, type))
  return () => { globalThis.performance.getEntriesByType = orig }
}

test('#4456 R8b: fallback to literal import when no chunk URL is discoverable (ChatErrorBoundary retry + reducedMotion export)', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator, reducedMotion } = await loadBundledLazyFresh()
  assert.equal(typeof ActivityIndicator, 'function')
  assert.equal(typeof reducedMotion, 'function', 'reducedMotion remains a synchronous export')

  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  const importedUrls = []
  let shouldFail = true
  globalThis.__TEST_IMPORT_ACTIVITY_ROW__ = (url) => {
    importedUrls.push(url)
    if (shouldFail) return Promise.reject(new Error('chunk load failed without url'))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }
  const restorePerf = mockResourceEntries([])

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
    assert.deepEqual(importedUrls, ['./activity-row.js'])
    assert.ok(container.querySelector('.test-error-fallback'))

    shouldFail = false
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.deepEqual(importedUrls, ['./activity-row.js', './activity-row.js'], 'without a chunk URL retry falls back to literal import')
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'first')
  } finally {
    console.error = origErr
    restorePerf()
    delete globalThis.__TEST_IMPORT_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('#4456 R8b: retries cache-bust chunk URL from error message with incrementing ?retry=1 then ?retry=2 without duplicates', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator } = await loadBundledLazyFresh()

  const chunkUrl = 'https://dsh-app/assets/activity-row-Ab12.js'
  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  const importedUrls = []
  globalThis.__TEST_IMPORT_ACTIVITY_ROW__ = (url) => {
    importedUrls.push(url)
    // First two attempts fail (poisoned module map simulating persistent failure until cache-busted reachability), third succeeds.
    if (importedUrls.length <= 2) {
      return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${chunkUrl}`))
    }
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
      root.render(React.createElement(TestBoundary, { ref: boundaryRef }, React.createElement(ActivityIndicator, { state: 'live' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(importedUrls[0], './activity-row.js')

    // 1st ChatErrorBoundary retry -> attempt 1 -> ?retry=1 (even if it fails again, loader sees it).
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(importedUrls.length, 2)
    assert.notEqual(importedUrls[1], importedUrls[0], 'retry URL must differ from initial literal import')
    assert.equal(importedUrls[1], `${chunkUrl}?retry=1`)
    assert.ok(container.querySelector('.test-error-fallback'))

    // 2nd ChatErrorBoundary retry after second failure -> attempt 2 -> ?retry=2 (single retry= param), and recovers.
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(importedUrls.length, 3)
    assert.equal(importedUrls[2], `${chunkUrl}?retry=2`)
    assert.equal((importedUrls[2].match(/retry=/g) || []).length, 1)
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'live')
  } finally {
    console.error = origErr
    delete globalThis.__TEST_IMPORT_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('#4456 R8b: chat switch remount busts URL discovered from performance resources keeping query and hash', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator, reducedMotion } = await loadBundledLazyFresh()
  assert.equal(typeof reducedMotion, 'function')

  const resourceUrl = 'dsh-app://app/assets/activity-row-Xy98.js?v=3&retry=99#frag'
  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  const importedUrls = []
  let shouldFail = true
  globalThis.__TEST_IMPORT_ACTIVITY_ROW__ = (url) => {
    importedUrls.push(url)
    if (shouldFail) return Promise.reject(new Error('Module script fetch failed (no url in message)'))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }
  const restorePerf = mockResourceEntries(['dsh-app://app/assets/main-index.js', resourceUrl])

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
    assert.deepEqual(importedUrls, ['./activity-row.js'])
    assert.ok(container.querySelector('.test-error-fallback'))

    // Switch chat -> remount boundary subtree -> retry count = 1, URL from resource timeline with retry replaced (not duplicated), query/hash kept.
    shouldFail = false
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { key: 'chat-b' }, React.createElement(ActivityIndicator, { state: 'chat-b' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(importedUrls.length, 2, 'chat switch remount after failure must call import() again')
    assert.equal(importedUrls[1], 'dsh-app://app/assets/activity-row-Xy98.js?v=3&retry=1#frag')
    assert.equal((importedUrls[1].match(/retry=/g) || []).length, 1)
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'chat-b')
  } finally {
    console.error = origErr
    restorePerf()
    delete globalThis.__TEST_IMPORT_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('#4456 R9 P1: CHUNK_RE skips wrapper URLs in resource timeline and busts the real activity chunk URL', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator, reducedMotion } = await loadBundledLazyFresh()
  assert.equal(typeof reducedMotion, 'function')

  const lazySelf = 'dsh-app://app/assets/activity-row-lazy.js'
  const lazyHash = 'dsh-app://app/assets/activity-row-lazy-AbCd12.js'
  const chunkUrl = 'dsh-app://app/assets/activity-row-Xy98.js'
  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  const importedUrls = []
  let shouldFail = true
  globalThis.__TEST_IMPORT_ACTIVITY_ROW__ = (url) => {
    importedUrls.push(url)
    if (shouldFail) return Promise.reject(new Error('Module script fetch failed (no url in message)'))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }
  const restorePerf = mockResourceEntries(['dsh-app://app/assets/main-index.js', chunkUrl, lazySelf, lazyHash])

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const boundaryRef = React.createRef()
  const origErr = console.error
  console.error = () => {}
  try {
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { ref: boundaryRef }, React.createElement(ActivityIndicator, { state: 'r9-a' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.deepEqual(importedUrls, ['./activity-row.js'])

    shouldFail = false
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.equal(importedUrls.length, 2, 'retry must invoke import exactly once more')
    assert.equal(importedUrls[1], `${chunkUrl}?retry=1`, 'retry must pick the real activity-row chunk URL rather than a newer activity-row-lazy wrapper URL')
    assert.ok(!importedUrls[1].includes('activity-row-lazy'), 'retry must never import activity-row-lazy wrapper itself')
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'r9-a')
  } finally {
    console.error = origErr
    restorePerf()
    delete globalThis.__TEST_IMPORT_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('#4456 R9 P1: CHUNK_RE ignores wrapper URLs in error text and wrapper-only timelines so retry falls back to literal import', async () => {
  const { React, createRoot } = setupReactDom()
  const { ActivityIndicator } = await loadBundledLazyFresh()

  const lazySelf = 'dsh-app://app/assets/activity-row-lazy.js'
  const lazyHash = 'dsh-app://app/assets/activity-row-lazy-AbCd12.js'
  const RealIndicator = props => React.createElement('span', { className: 'activity-indicator', 'data-state': props.state ?? 'live' }, 'activity')
  const importedUrls = []
  let shouldFail = true
  globalThis.__TEST_IMPORT_ACTIVITY_ROW__ = (url) => {
    importedUrls.push(url)
    if (shouldFail) return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${lazySelf}`))
    return Promise.resolve({ ActivityIndicator: RealIndicator })
  }
  const restorePerf = mockResourceEntries([lazyHash, lazySelf])

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const boundaryRef = React.createRef()
  const origErr = console.error
  console.error = () => {}
  try {
    await React.act(async () => {
      root.render(React.createElement(TestBoundary, { ref: boundaryRef }, React.createElement(ActivityIndicator, { state: 'r9-b' })))
      await new Promise(r => setTimeout(r, 30))
    })
    assert.deepEqual(importedUrls, ['./activity-row.js'])

    shouldFail = false
    await React.act(async () => {
      boundaryRef.current.setState({ error: null })
      await new Promise(r => setTimeout(r, 30))
    })
    assert.deepEqual(importedUrls, ['./activity-row.js', './activity-row.js'], 'when only wrapper URLs exist retry must fall back to literal import instead of self-importing activity-row-lazy')
    assert.ok(!importedUrls.some(u => u.includes('activity-row-lazy')), 'never import activity-row-lazy wrapper during recovery')
    assert.equal(container.querySelector('.activity-indicator')?.getAttribute('data-state'), 'r9-b')
  } finally {
    console.error = origErr
    restorePerf()
    delete globalThis.__TEST_IMPORT_ACTIVITY_ROW__
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})
