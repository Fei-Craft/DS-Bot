import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const appDir = dirname(dirname(fileURLToPath(import.meta.url)))

function clickEl(el) {
  el.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() {},
  })
}

test('LazyMarkdown shared reset recovers all failed Markdown blocks when one block retries', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'md-lazy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'package.json'), '{"type":"module"}')
  // First evaluation fails like a transient chunk fetch failure and reports its URL;
  // createChunkLoader busts the cache with ?retry=<attempt> on retry.
  const chunkPath = join(home, 'markdown-renderer-chunk.js')
  await writeFile(chunkPath, [
    'globalThis.__mdChunkEvals = (globalThis.__mdChunkEvals ?? 0) + 1',
    'if (globalThis.__mdChunkEvals === 1) throw new Error("chunk failed " + import.meta.url)',
    'export function FastMarkdown(props) { return props.children }',
  ].join('\n'))
  globalThis.__mdChunkEvals = 0
  t.after(() => { delete globalThis.__mdChunkEvals })

  const bundlePath = join(appDir, 'test', `.markdown-lazy-bundle-${process.pid}-${Date.now()}.mjs`)
  t.after(() => rm(bundlePath, { force: true }))
  await build({
    entryPoints: [join(appDir, 'ui/src/lazy-client/markdown-renderer-lazy.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundlePath,
    logLevel: 'silent',
    packages: 'external',
    plugins: [{
      name: 'stub-markdown-chunk',
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/markdown-renderer\.js$/ }, () => ({
          path: pathToFileURL(chunkPath).href, external: true,
        }))
      },
    }],
  })
  const { FastMarkdown } = await import(pathToFileURL(bundlePath).href)

  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    function renderBlocks() {
      return React.createElement(React.Fragment, null,
        ...[0, 1, 2].map(i => React.createElement(FastMarkdown, { key: i }, `block ${i}`)))
    }
    await React.act(async () => {
      root.render(renderBlocks())
      await new Promise(r => setTimeout(r, 30))
    })

    assert.equal(container.querySelectorAll('.dsb-slot-error').length, 3, 'all blocks enter error state on first chunk failure')
    await React.act(async () => {
      clickEl(container.querySelectorAll('.dsb-slot-error')[0].querySelector('button'))
      await new Promise(r => setTimeout(r, 30))
    })

    assert.equal(container.querySelectorAll('.dsb-slot-error').length, 0, 'clicking Retry on one block clears every sibling error boundary')
    assert.equal(container.textContent, 'block 0block 1block 2')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('LazyMarkdown preserves shared retry budget so a persistent chunk failure offers Reload window', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'md-lazy-fail-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'package.json'), '{"type":"module"}')
  const chunkPath = join(home, 'markdown-renderer-broken.js')
  await writeFile(chunkPath, 'throw new Error("persistent chunk failure " + import.meta.url)\n')

  const bundlePath = join(appDir, 'test', `.markdown-lazy-fail-bundle-${process.pid}-${Date.now()}.mjs`)
  t.after(() => rm(bundlePath, { force: true }))
  await build({
    entryPoints: [join(appDir, 'ui/src/lazy-client/markdown-renderer-lazy.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundlePath,
    logLevel: 'silent',
    packages: 'external',
    plugins: [{
      name: 'stub-broken-markdown-chunk',
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/markdown-renderer\.js$/ }, () => ({
          path: pathToFileURL(chunkPath).href, external: true,
        }))
      },
    }],
  })
  const { FastMarkdown } = await import(pathToFileURL(bundlePath).href)

  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { installMiniDom } = await import('./mini-dom.mjs')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    function renderBlocks() {
      return React.createElement(React.Fragment, null,
        ...[0, 1].map(i => React.createElement(FastMarkdown, { key: i }, `block ${i}`)))
    }
    await React.act(async () => {
      root.render(renderBlocks())
      await new Promise(r => setTimeout(r, 30))
    })

    const initialButtons = [...container.querySelectorAll('.dsb-slot-error')].map(el => el.querySelector('button')?.textContent)
    assert.deepEqual(initialButtons, ['Retry', 'Retry'], 'first failure offers Retry')

    await React.act(async () => {
      clickEl(container.querySelectorAll('.dsb-slot-error')[0].querySelector('button'))
      await new Promise(r => setTimeout(r, 30))
    })

    const afterRetryButtons = [...container.querySelectorAll('.dsb-slot-error')].map(el => el.querySelector('button')?.textContent)
    assert.deepEqual(afterRetryButtons, ['Reload window', 'Reload window'], 'second failure after shared retry offers Reload window')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})
