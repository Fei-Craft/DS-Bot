import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function loadBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: ROOT, loader: 'js' },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    write: false,
  })
  return outputFiles[0].text
}

function findAll(node, pred, out = []) {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (typeof node === 'object' && 'type' in node) {
    if (pred(node)) out.push(node)
    if (node.props?.children) findAll(node.props.children, pred, out)
    if (node.children) findAll(node.children, pred, out)
  }
  return out
}

function makeReactWithClone() {
  const harness = makeStatefulReact()
  let idSeq = 0
  harness.React.useId = () => `a11y-id-${++idSeq}`
  harness.React.isValidElement = node => Boolean(node && typeof node === 'object' && 'type' in node && 'props' in node)
  harness.React.cloneElement = (el, extra) => ({ ...el, props: { ...el.props, ...extra } })
  return harness
}

test('SettingRow auto-wires label IDs via useId without overwriting explicit aria-label', async () => {
  const code = await loadBundle(`
    export { SettingRow, Switch, Choice, InlineText } from './src/client/ui/controls.js'
    export { SelectMenu } from './src/client/select-menu.js'
  `)
  const harness = makeReactWithClone()
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    setTimeout,
    clearTimeout,
    document: { body: {} },
    window: { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} },
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const { SettingRow, Switch, Choice, SelectMenu } = mod.exports
  const h = harness.React.createElement

  // 1. Single native input without aria-label gets aria-labelledby pointing to the label span id.
  let tree = harness.render(h(SettingRow, { label: 'Proxy address' }, h('input', { type: 'text' })))
  const inputLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const inputEl = findAll(tree, n => n.type === 'input')[0]
  assert.ok(inputLabel?.props.id, 'label span gets a stable id')
  assert.equal(inputEl.props['aria-labelledby'], inputLabel.props.id)

  // 2. Single native button with visible text preserves Label in Name via "labelId ctrlId".
  tree = harness.render(h(SettingRow, { label: 'Bot mode' }, h('button', { type: 'button' }, 'Switch')))
  const btnLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const btnEl = findAll(tree, n => n.type === 'button')[0]
  assert.ok(btnEl.props.id, 'button gets an id for compound aria-labelledby')
  assert.equal(btnEl.props['aria-labelledby'], `${btnLabel.props.id} ${btnEl.props.id}`)

  // 3. Explicit aria-label on a child is preserved and not overwritten.
  tree = harness.render(h(SettingRow, { label: 'Bypass' }, h('input', { type: 'text', 'aria-label': 'Custom bypass' })))
  const explicitInput = findAll(tree, n => n.type === 'input')[0]
  assert.equal(explicitInput.props['aria-label'], 'Custom bypass')
  assert.equal(explicitInput.props['aria-labelledby'], undefined)

  // 4. Composite multi-child controls get role="group" + aria-labelledby on .bt-set-control.
  tree = harness.render(h(SettingRow, { label: 'Default model' },
    h('button', { type: 'button', 'aria-label': 'Model picker' }, 'DeepSeek'),
    h('button', { type: 'button' }, 'Reset')))
  const groupLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const ctrlWrap = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-set-control'))[0]
  assert.equal(ctrlWrap.props.role, 'group')
  assert.equal(ctrlWrap.props['aria-labelledby'], groupLabel.props.id)

  // 5. Switch and Choice without explicit label prop inherit aria-labelledby from SettingRow.
  tree = harness.render(h(SettingRow, { label: 'Enter sends' }, h(Switch, { on: true, onChange: () => {} })))
  const swLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const swBtn = findAll(tree, n => n.props?.role === 'switch')[0]
  assert.equal(swBtn.props['aria-labelledby'], swLabel.props.id)

  tree = harness.render(h(SettingRow, { label: 'Enter while running' },
    h(Choice, { value: 'queue', options: [['queue', 'Queue'], ['steer', 'Steer']], pick: () => {} })))
  const chLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const segEl = findAll(tree, n => n.props?.role === 'group' && typeof n.props?.className === 'string' && n.props.className.includes('bt-seg'))[0]
  assert.equal(segEl.props['aria-labelledby'], chLabel.props.id)

  // 6. Uncooperative custom components fall back to role="group" + aria-labelledby on .bt-set-control.
  function CustomPicker() { return h('div', { className: 'custom-picker' }, 'Pick') }
  tree = harness.render(h(SettingRow, { label: 'Workspace folder' }, h(CustomPicker, null)))
  const customLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const customWrap = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-set-control'))[0]
  assert.equal(customWrap.props.role, 'group')
  assert.equal(customWrap.props['aria-labelledby'], customLabel.props.id)

  // 7. asLabel: true renders a native <label> element.
  tree = harness.render(h(SettingRow, { label: 'Name', asLabel: true }, h('input', { type: 'text' })))
  assert.equal(tree.type, 'label')

  // 8. SelectMenu inside SettingRow preserves selected value text in trigger accessible name via compound aria-labelledby.
  tree = harness.render(h(SettingRow, { label: 'Theme' },
    h(SelectMenu, {
      value: 'dark',
      options: [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }],
      onChange: () => {},
    })))
  const selLabel = findAll(tree, n => n.type === 'span' && n.props?.id && n.props.className !== 'bt-sel-label')[0]
  const selTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'listbox')[0]
  const selValueSpan = findAll(tree, n => n.type === 'span' && n.props?.className === 'bt-sel-label')[0]
  assert.ok(selValueSpan?.props.id, 'SelectMenu value span has a stable id')
  assert.equal(selTrigger.props['aria-labelledby'], `${selLabel.props.id} ${selValueSpan.props.id}`)

  // 8b. SelectMenu clears aria-labelledby on both trigger and listbox portal when explicit label or aria-label is provided.
  tree = harness.render(h(SelectMenu, {
    label: 'Theme',
    'aria-labelledby': 'heading-id',
    value: 'dark',
    options: [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }],
    onChange: () => {},
  }))
  const explicitSelTrigger = findAll(tree, n => n.type === 'button' && n.props?.['aria-haspopup'] === 'listbox')[0]
  assert.equal(explicitSelTrigger.props['aria-label'], 'Theme')
  assert.equal(explicitSelTrigger.props['aria-labelledby'], undefined)
  // Open the menu so the listbox portal renders and verify its aria-labelledby is also cleared.
  explicitSelTrigger.props.onClick({ detail: 0 })
  const openTree = harness.render(h(SelectMenu, {
    label: 'Theme',
    'aria-labelledby': 'heading-id',
    value: 'dark',
    options: [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }],
    onChange: () => {},
  }))
  const listbox = findAll(openTree, n => n.props?.role === 'listbox')[0]
  assert.ok(listbox, 'listbox portal renders when opened')
  assert.equal(listbox.props['aria-label'], 'Theme')
  assert.equal(listbox.props['aria-labelledby'], undefined)

  // 8c. Native role controls and button-like inputs with visible text/value preserve Label in Name via compound aria-labelledby.
  tree = harness.render(h(SettingRow, { label: 'Documentation' },
    h('a', { role: 'button', href: 'https://example.com' }, 'Learn more')))
  const linkRoleLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const linkRoleEl = findAll(tree, n => n.type === 'a')[0]
  assert.ok(linkRoleEl.props.id, 'role="button" anchor gets an id for compound aria-labelledby')
  assert.equal(linkRoleEl.props['aria-labelledby'], `${linkRoleLabel.props.id} ${linkRoleEl.props.id}`)

  tree = harness.render(h(SettingRow, { label: 'Key' },
    h('input', { type: 'button', value: 'Reset' })))
  const btnInputLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const btnInputEl = findAll(tree, n => n.type === 'input')[0]
  assert.ok(btnInputEl.props.id, 'input[type=button] with value gets an id for compound aria-labelledby')
  assert.equal(btnInputEl.props['aria-labelledby'], `${btnInputLabel.props.id} ${btnInputEl.props.id}`)

  tree = harness.render(h(SettingRow, { label: 'Proxy' },
    h('input', { type: 'text', value: 'http://127.0.0.1:7890' })))
  const textInputLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const textInputEl = findAll(tree, n => n.type === 'input')[0]
  assert.equal(textInputEl.props['aria-labelledby'], textInputLabel.props.id)
  assert.equal(textInputEl.props.id, undefined)

  // 8d. Container and live-region roles (group, radiogroup, status) get only labelId, never self-referencing descendant text.
  tree = harness.render(h(SettingRow, { label: 'Mode' },
    h('div', { role: 'group' },
      h('button', { type: 'button' }, 'Reset'),
      h('button', { type: 'button' }, 'Export'))))
  const groupRoleLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const groupRoleEl = findAll(tree, n => n.type === 'div' && n.props?.role === 'group')[0]
  assert.equal(groupRoleEl.props['aria-labelledby'], groupRoleLabel.props.id)
  assert.equal(groupRoleEl.props.id, undefined)

  tree = harness.render(h(SettingRow, { label: 'Connection' },
    h('span', { role: 'status' }, 'Connected')))
  const statusRoleLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const statusRoleEl = findAll(tree, n => n.type === 'span' && n.props?.role === 'status')[0]
  assert.equal(statusRoleEl.props['aria-labelledby'], statusRoleLabel.props.id)
  assert.equal(statusRoleEl.props.id, undefined)

  // 9. Native button whose only text is inside aria-hidden does not get compound aria-labelledby.
  tree = harness.render(h(SettingRow, { label: 'Dismiss' },
    h('button', { type: 'button' }, h('span', { 'aria-hidden': 'true' }, '×'))))
  const iconBtnLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const iconBtn = findAll(tree, n => n.type === 'button')[0]
  assert.equal(iconBtn.props['aria-labelledby'], iconBtnLabel.props.id)
  assert.equal(iconBtn.props.id, undefined)

  // 9b. Native button rendering visible text via a custom child component preserves Label in Name.
  function ButtonLabel({ text }) { return h('span', null, text) }
  tree = harness.render(h(SettingRow, { label: 'Export data' },
    h('button', { type: 'button' }, h(ButtonLabel, { text: 'Export' }))))
  const compBtnLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const compBtn = findAll(tree, n => n.type === 'button')[0]
  assert.ok(compBtn.props.id, 'button with custom child component gets an id for compound aria-labelledby')
  assert.equal(compBtn.props['aria-labelledby'], `${compBtnLabel.props.id} ${compBtn.props.id}`)

  // 9b2. Unlabeled icon-only button relying on title preserves its title-derived accessible name
  // via group fallback instead of overriding title with aria-labelledby.
  function TrashIcon() { return h('svg', { 'aria-hidden': 'true' }) }
  tree = harness.render(h(SettingRow, { label: 'API key' },
    h('button', { type: 'button', title: 'Delete' }, h(TrashIcon))))
  const titledIconLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const titledIconWrap = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-set-control'))[0]
  const titledIconBtn = findAll(tree, n => n.type === 'button')[0]
  assert.equal(titledIconBtn.props['aria-labelledby'], undefined)
  assert.equal(titledIconBtn.props.id, undefined)
  assert.equal(titledIconBtn.props.title, 'Delete')
  assert.equal(titledIconWrap.props.role, 'group')
  assert.equal(titledIconWrap.props['aria-labelledby'], titledIconLabel.props.id)

  // Button with both title and plain visible text still receives compound aria-labelledby.
  tree = harness.render(h(SettingRow, { label: 'Export data' },
    h('button', { type: 'button', title: 'Download JSON' }, 'Export')))
  const titledTextLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const titledTextBtn = findAll(tree, n => n.type === 'button')[0]
  assert.equal(titledTextBtn.props['aria-labelledby'], `${titledTextLabel.props.id} ${titledTextBtn.props.id}`)

  // 9c. Single control alongside a decorative badge span still gets aria-labelledby directly.
  tree = harness.render(h(SettingRow, { label: 'Experimental mode' },
    h('span', { className: 'bt-badge' }, 'Beta'),
    h(Switch, { on: false, onChange: () => {} })))
  const badgeRowLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const badgeRowSwitch = findAll(tree, n => n.props?.role === 'switch')[0]
  assert.equal(badgeRowSwitch.props['aria-labelledby'], badgeRowLabel.props.id)

  // 10. Nested array children (e.g. [items.map(...)]) preserve their original array structure
  // for both single-control cloning and group fallback.
  const nestedChildren = [[h('input', { type: 'text' })]]
  const origCreateElement = harness.React.createElement
  let controlContentArg = null
  harness.React.createElement = (type, props, ...args) => {
    if (type === 'div' && typeof props?.className === 'string' && props.className.includes('bt-set-control')) {
      controlContentArg = args[0]
    }
    return origCreateElement(type, props, ...args)
  }
  try {
    SettingRow({ label: 'Mapped input', children: nestedChildren })
  } finally {
    harness.React.createElement = origCreateElement
  }
  assert.ok(Array.isArray(controlContentArg) && Array.isArray(controlContentArg[0]), 'nested array structure is preserved without flattening')
  assert.equal(controlContentArg[0][0].type, 'input')
  assert.ok(controlContentArg[0][0].props['aria-labelledby'], 'cloned control inside nested array receives aria-labelledby')

  tree = harness.render(h(SettingRow, { label: 'Mapped input' }, [[h('input', { type: 'text' })]]))
  const mappedSingleLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const mappedSingleInput = findAll(tree, n => n.type === 'input')[0]
  assert.equal(mappedSingleInput.props['aria-labelledby'], mappedSingleLabel.props.id)

  tree = harness.render(h(SettingRow, { label: 'Mapped actions' }, [
    [h('button', { type: 'button' }, 'One'), h('button', { type: 'button' }, 'Two')],
  ]))
  const mappedGroupLabel = findAll(tree, n => n.type === 'span' && n.props?.id)[0]
  const mappedGroupWrap = findAll(tree, n => typeof n.props?.className === 'string' && n.props.className.includes('bt-set-control'))[0]
  assert.equal(mappedGroupWrap.props.role, 'group')
  assert.equal(mappedGroupWrap.props['aria-labelledby'], mappedGroupLabel.props.id)
  harness.unmount()
})

test('QuotaHoverRow avoids role="button" on outer wrapper so nested action buttons remain accessible', async () => {
  const code = await loadBundle(`
    export { QuotaHoverRow } from './src/client/quota-strip.js'
  `)
  const harness = makeReactWithClone()
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const { QuotaHoverRow } = mod.exports
  const h = harness.React.createElement

  const openable = harness.render(h(QuotaHoverRow, {
    supportsQuota: false,
    paths: ['/usr/local/bin/codex'],
  }, h('div', { className: 'bt-la-row' },
    h('span', null, 'Codex CLI'),
    h('button', { type: 'button' }, 'Edit'))))
  assert.equal(openable.props.role, undefined, 'outer wrapper must not set role="button" around interactive descendants')
  assert.equal(openable.props['aria-label'], undefined)

  const disabled = harness.render(h(QuotaHoverRow, {
    supportsQuota: false,
    paths: ['/usr/local/bin/codex'],
    disabled: true,
  }, h('div', { className: 'bt-la-row' }, 'Codex CLI')))
  assert.equal(disabled.props.role, undefined)
  assert.equal(disabled.props['aria-label'], undefined)
  harness.unmount()
})

test('Cookie import PasteCard and PreviewCard inputs have explicit aria-label attributes', async () => {
  const code = await loadBundle(`
    export { ImportCard, PreviewCard } from './src/client/cookie-import-ui.js'
  `)
  const harness = makeReactWithClone()
  const mod = { exports: {} }
  runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react' ? harness.React : name === 'react-dom' ? { createPortal: n => n } : {}),
  })
  const { ImportCard, PreviewCard } = mod.exports
  const h = harness.React.createElement

  const pasteTree = harness.render(h(ImportCard, {
    flow: { stage: 'paste', siteUrl: 'https://example.com' },
    page: { url: 'https://example.com' },
    busy: false,
    onCancel: () => {},
    onSubmitPaste: () => {},
  }))
  const textarea = findAll(pasteTree, n => n.type === 'textarea')[0]
  const urlInput = findAll(pasteTree, n => n.type === 'input' && n.props?.className === 'bt-import-input')[0]
  assert.ok(textarea?.props['aria-label'], 'cookie textarea has aria-label')
  assert.ok(urlInput?.props['aria-label'], 'site URL input has aria-label')

  const sites = Array.from({ length: 8 }, (_, i) => ({ site: `site${i}.example.com`, cookies: 2 }))
  const previewTree = harness.render(h(PreviewCard, {
    flow: { preview: { sites, notes: [], skipped: [], warnings: [] } },
    page: { url: 'https://site0.example.com' },
    busy: false,
    onApply: () => {},
    onCancel: () => {},
  }))
  const filterInput = findAll(previewTree, n => n.type === 'input' && n.props?.className === 'bt-import-search-in')[0]
  assert.ok(filterInput?.props['aria-label'], 'site filter input has aria-label')
  harness.unmount()
})
