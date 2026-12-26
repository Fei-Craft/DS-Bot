import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeepViewFileRows, DeepViewRow } from '../src/client/ui/deep-view.js'
import { makeStatefulReact } from './stateful-react.js'

const row = props => renderToStaticMarkup(h(DeepViewRow, { label: 'Write', ...props }))

test('a row says Running, Error or how long it took', () => {
  assert.match(row({ phase: 'start' }), /dsb-tool-state">Running</)
  assert.match(row({ phase: 'result', isError: true }), /dsb-tool-state">Error</)
  assert.match(row({ phase: 'result', duration: '2s' }), /dsb-tool-time">2s</)
})

test('file rows name each file', () => {
  const files = [{ id: 'a', path: 'notes/a.md', name: 'a.md' }, { id: 'b', path: 'b.txt', name: 'b.txt' }]
  const html = renderToStaticMarkup(h(DeepViewFileRows, { files }))
  assert.match(html, /a\.md/)
  assert.match(html, /b\.txt/)
})

test('file rows wire onContextMenu and skip when text is selected inside the card', async () => {
  const { loadClientBundle } = await import('./stateful-react.js')
  const { runInNewContext } = await import('node:vm')
  const code = await loadClientBundle("export { DeepViewFileRows } from './src/client/ui/file-rows.js'")
  const fake = makeStatefulReact()
  const mod = { exports: {} }
  let selection = { isCollapsed: true, toString: () => '', anchorNode: null, focusNode: null }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    window: { getSelection: () => selection },
    require: name => (name === 'react' ? fake.React : {}),
  })
  const calls = []
  const files = [{ id: 'a', path: '/work/a.md', name: 'a.md', description: 'Report' }]
  const tree = fake.render(fake.React.createElement(mod.exports.DeepViewFileRows, {
    files,
    onContextMenu: (file, index, event) => calls.push({ path: file.path, index, x: event.clientX, y: event.clientY }),
  }))
  const card = tree.children.find(child => child?.props?.className === 'dsb-deliverable')
  assert.ok(card, 'deliverable card renders')
  assert.equal(typeof card.props.onContextMenu, 'function', 'card binds onContextMenu')

  // Right-click with no text selection prevents default and invokes callback.
  let prevented = false
  const cardNode = { contains: node => node === 'inside' }
  card.props.onContextMenu({ preventDefault: () => { prevented = true }, clientX: 12, clientY: 34, currentTarget: cardNode })
  assert.equal(prevented, true)
  assert.deepEqual(calls, [{ path: '/work/a.md', index: 0, x: 12, y: 34 }])

  // Right-click while text inside the card is selected leaves the native copy menu alone.
  selection = { isCollapsed: false, toString: () => 'Report', anchorNode: 'inside', focusNode: 'inside' }
  let preventedSelected = false
  card.props.onContextMenu({ preventDefault: () => { preventedSelected = true }, clientX: 20, clientY: 40, currentTarget: cardNode })
  assert.equal(preventedSelected, false)
  assert.equal(calls.length, 1)
})
